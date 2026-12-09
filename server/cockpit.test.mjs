import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  ageCockpitCliCachesForTest,
  buildCockpitSnapshotView,
  CockpitSnapshotReader,
  findOmniKitRoot,
  getOmniKitCockpit,
  getOmniKitDispatchStats,
  getOmniKitDoctor,
  getOmniKitWorkbench,
  isContractAtLeast21,
  launchOmniKitWorktree,
  maybeCollectCockpitSnapshot,
  noteCockpitActivity,
  openOmniKitPreviewWindows,
  readPatchesSummary,
  resetCockpitCliCachesForTest,
  retireLegacyCockpitServer,
  runProcessJson,
  saveOmniKitPreviewDecision,
  searchOmniKitMem,
  setOmniKitThreadDeferred,
} from "./cockpit.mjs";
import { previewCapability } from "./cockpit-previews.mjs";
import { buildView as buildWarRoomView } from "./warroom.mjs";

function makeTmpDir() {
  return mkdtempSync(join(tmpdir(), "deskcat-cockpit-"));
}

const SNAPSHOT_V21 = {
  schema_version: 2,
  contract_version: "2.1",
  writer: { name: "collector", code_rev: "1df0e48", contract_version: "2.1" },
  generated_at: "2026-12-02T12:00:00Z",
  projects: [
    {
      id: "OmniKit",
      name: "OmniKit",
      path: "",
      lane: "active",
      local_available: true,
      primary_t3_url: "t3://thread/main-1",
    },
    {
      id: "RemoteOnly",
      name: "RemoteOnly",
      path: "",
      lane: "parked",
      local_available: false,
    },
  ],
  attention_queue: [
    {
      kind: "needs_me",
      project_id: "OmniKit",
      project_name: "OmniKit",
      thread_id: "th-1",
      title: "Architecture review",
      is_mainline: true,
      status_tag: "【等你決定】",
      reason: "待拍板",
      provider_instance_id: "cl_a",
      model: "claude-opus-5-5",
      updated_at: "2026-12-02T11:58:00Z",
      open_url: "t3://thread/th-1",
    },
  ],
  running_threads: [],
  sick_threads: [],
  b2: {
    generated_at: "2026-12-02T12:00:00Z",
    projects: {
      omnikit: {
        specs: {
          status: "ok",
          total_specs: 2,
          items_total: 10,
          items_passed: 7,
          overall_pct: 70,
          specs: [
            { id: "S-2026-12-02-done", status: "ok", total: 5, passed: 5, pct: 100, next_ac: null },
            { id: "S-2026-12-02-wave3", status: "ok", total: 5, passed: 2, pct: 40, next_ac: "AC-3" },
          ],
        },
        now: { status: "ok", bytes: 4200, limit: 6144, over: false, managed_block: "ok", archive_count: 1 },
        mem: { status: "ok", decisions_active: 5, lint_errors: 0, hot_bytes: 620, index_present: true, index_stale: false },
        rules_bridge: { status: "ok", state: "synced", agents_bytes: 3800, claude_bytes: 12 },
        considered: { status: "ok", open: 1, items: [{ id: "C-1", title: "Defer vector DB" }] },
      },
    },
    omnikeep_inbox: {
      status: "ok",
      live_total: 12,
      kept_total: 3,
      must_total: 1,
      ledger_total: 240,
      items: [{ item_id: "item-1", title: "Example tool", url: "https://example.com/tool", kept: true, lenses: ["must"], decision: "approve_l2" }],
    },
    accounts_summary: {
      status: "ok",
      accounts: [
        { instance: "cl_a", provider: "claude", used_pct: 28, resets_at: "2026-12-05T00:00:00Z" },
        { instance: "ag_main", provider: "agy", used_pct: null, resets_at: null },
      ],
    },
  },
};

test("§5 W4 contract version guard rejects missing or < 2.1 without fabricating empty B2 zeros", () => {
  assert.equal(isContractAtLeast21(null), false);
  assert.equal(isContractAtLeast21(""), false);
  assert.equal(isContractAtLeast21("1.9"), false);
  assert.equal(isContractAtLeast21("2.0"), false);
  assert.equal(isContractAtLeast21("2.1"), true);
  assert.equal(isContractAtLeast21("2.10"), true);
  assert.equal(isContractAtLeast21("3.0"), true);

  const downgraded = buildCockpitSnapshotView({
    schema_version: 2,
    contract_version: "2.0",
    projects: [{ id: "OmniKit", name: "OmniKit" }],
  });
  assert.equal(downgraded.exists, true);
  assert.equal(downgraded.b2_ready, false);
  assert.equal(downgraded.b2, null, "must never synthesize empty b2 object or 0 counts");

  const missingB2Obj = buildCockpitSnapshotView({
    schema_version: 2,
    contract_version: "2.1",
  });
  assert.equal(missingB2Obj.b2_ready, false);
  assert.equal(missingB2Obj.b2, null);

  const okView = buildCockpitSnapshotView(SNAPSHOT_V21);
  assert.equal(okView.b2_ready, true);
  assert.equal(okView.b2.omnikeep_inbox.live_total, 12);
});

test("WarRoom buildView extracts pending_specs (<100%) only when contract >= 2.1", () => {
  const wrOk = buildWarRoomView(SNAPSHOT_V21);
  assert.equal(wrOk.b2_ready, true);
  assert.equal(wrOk.pending_specs.length, 1);
  assert.equal(wrOk.pending_specs[0].spec_id, "S-2026-12-02-wave3");
  assert.equal(wrOk.pending_specs[0].pct, 40);
  assert.equal(wrOk.pending_specs[0].next_ac, "AC-3");

  const wrOld = buildWarRoomView({ ...SNAPSHOT_V21, contract_version: "2.0" });
  assert.equal(wrOld.b2_ready, false);
  assert.deepEqual(wrOld.pending_specs, []);
});

test("CockpitSnapshotReader retries transient lock, serves stale once, and drops cache after 3 consecutive failures", async () => {
  const dir = makeTmpDir();
  const snapFile = join(dir, "snapshot.json");
  try {
    writeFileSync(snapFile, JSON.stringify(SNAPSHOT_V21), "utf8");
    let fail = false;
    const reader = new CockpitSnapshotReader({
      path: snapFile,
      delayMs: 1,
      readFile: () => {
        if (fail) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        return JSON.stringify(SNAPSHOT_V21);
      },
    });
    const first = await reader.read();
    assert.equal(first.b2_ready, true);
    assert.equal(first.stale, false);

    fail = true;
    const second = await reader.read();
    assert.equal(second.stale, true);
    assert.equal(second.b2_ready, true);
    assert.match(second.error, /EBUSY/);

    await reader.read();
    const fourth = await reader.read();
    assert.equal(fourth.corrupted, true);
    assert.equal(fourth.b2_ready, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("findOmniKitRoot honors dev_link config and readPatchesSummary parses patches.yaml", async () => {
  const dir = makeTmpDir();
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, "engine", "cockpit"), { recursive: true });
    mkdirSync(join(repo, "data", "rules"), { recursive: true });
    writeFileSync(join(repo, "engine", "cockpit", "collector.py"), "# collector\n", "utf8");
    writeFileSync(
      join(repo, "data", "rules", "patches.yaml"),
      `- id: P-001\n  target: baseline.md\n  review_after: "2026-12-11"\n  reason: "Trial impeccable"\n`,
      "utf8",
    );
    mkdirSync(join(dir, ".omnikit"), { recursive: true });
    writeFileSync(join(dir, ".omnikit", "config.json"), JSON.stringify({ dev_link: true, repo }), "utf8");

    assert.equal(findOmniKitRoot(dir), repo);
    const patches = readPatchesSummary(repo);
    assert.equal(patches.length, 1);
    assert.equal(patches[0].id, "P-001");
    assert.equal(patches[0].review_after, "2026-12-11");

    const snapPath = join(dir, "snapshot.json");
    writeFileSync(snapPath, JSON.stringify(SNAPSHOT_V21), "utf8");
    const reader = new CockpitSnapshotReader({ path: snapPath });
    const full = await getOmniKitCockpit({
      reader,
      omnikitRoot: repo,
      probeLegacy: async () => false,
      watchdogMarkerPath: join(dir, "no-watchdog.json"),
    });
    assert.equal(full.patches.length, 1);
    assert.deepEqual(full.legacy_server, {
      port: 3780,
      listening: false,
      watchdog_installed: false,
      periodic_collector_active: true,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchOmniKitWorktree enforces snapshot allowlist, local directory existence, and branch sanitization", async () => {
  const dir = makeTmpDir();
  try {
    const projDir = join(dir, "OmniKit");
    mkdirSync(projDir, { recursive: true });
    const snap = structuredClone(SNAPSHOT_V21);
    snap.projects[0].path = projDir;
    const snapPath = join(dir, "snapshot.json");
    writeFileSync(snapPath, JSON.stringify(snap), "utf8");
    const reader = new CockpitSnapshotReader({ path: snapPath });

    await assert.rejects(
      () => launchOmniKitWorktree({ projectId: "../evil" }, { reader }),
      /無效的專案代號/,
    );
    await assert.rejects(
      () => launchOmniKitWorktree({ projectId: "UnknownProj" }, { reader }),
      /找不到已登記專案/,
    );
    await assert.rejects(
      () => launchOmniKitWorktree({ projectId: "RemoteOnly" }, { reader }),
      /無可用本地目錄/,
    );

    let captured = null;
    const fakeRun = async (exe, args, opts) => {
      captured = { exe, args, opts };
      return { ok: true, code: 0, data: { threadId: "th-new-99", link: "t3://thread/th-new-99" }, error: null };
    };
    const res = await launchOmniKitWorktree(
      {
        projectId: "OmniKit",
        specId: "S-2026-12-02-wave3",
        nextAc: "AC-3",
        branch: "../../bad..branch",
        baseRef: "origin/main",
      },
      {
        reader,
        run: fakeRun,
        launcher: { exe: "t3.cmd", prefixArgs: [], env: {} },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(res.branch, "feat/s-2026-12-02-wave3");
    assert.equal(res.threadId, "th-new-99");
    assert.equal(res.openUrl, "t3://thread/th-new-99");
    assert.ok(captured.args.includes("--worktree"));
    assert.ok(captured.opts.stdinText.includes("AC-3"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("launchOmniKitWorktree requires a usable thread receipt before reporting success", async () => {
  const reader = { read: async () => ({ projects: [{ id: "Example", path: process.cwd(), local_available: true }] }) };
  const launch = (data) => launchOmniKitWorktree({ projectId: "Example" }, {
    reader,
    launcher: { exe: "example", prefixArgs: [] },
    run: async () => ({ ok: true, code: 0, data }),
  });
  for (const data of [null, {}, [], "queued successfully", { threadId: 23 }, { threadId: " " },
    { ok: false, id: "th-old" }, { thread: {} }, { link: "t3://thread/th-old" }]) {
    const res = await launch(data);
    assert.equal(res.ok, false, JSON.stringify(data));
    assert.equal(res.threadId, null);
    assert.equal(res.openUrl, null);
    assert.match(res.error, /T3/);
  }
  const id = "2543a152-ef6e-4a6a-8914-736b72dd699e";
  assert.equal((await launch(`mcp:${id}`)).threadId, `mcp:${id}`);
  for (const data of [id, { id }, { thread: { id } }, { thread: { threadId: id } }]) {
    assert.equal((await launch(data)).threadId, id);
  }
});

test("searchOmniKitMem and retireLegacyCockpitServer validate inputs, uninstall watchdog, and hand off collector", async () => {
  const dir = makeTmpDir();
  resetCockpitCliCachesForTest();
  try {
    mkdirSync(join(dir, "engine", "scripts"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "engine", "scripts", "mem.py"), "# mem\n", "utf8");
    writeFileSync(join(dir, "scripts", "cockpit.py"), "# legacy\n", "utf8");
    const markerPath = join(dir, "watchdog-task.json");
    writeFileSync(markerPath, "{}", "utf8");

    const bad = await searchOmniKitMem({ projectId: "bad/id", query: "fts" }, { omnikitRoot: dir });
    assert.equal(bad.ok, false);

    const calls = [];
    const fakeRun = async (bin, args) => {
      calls.push(args);
      if (args.includes("hot")) return { ok: true, data: "⟦omnikit-mem hv1⟧", error: null };
      if (args.includes("autostart") && args.includes("--uninstall")) {
        rmSync(markerPath, { force: true });
        return { ok: true, data: { action: "uninstall", installed: false, watchdog: { managed: true, installed: false } }, error: null };
      }
      if (args.includes("stop")) return { ok: true, data: "stopped", error: null };
      return { ok: true, data: { results: [{ doc_id: "D-1", title: "FTS5 Bigram" }] }, error: null };
    };

    const hot = await searchOmniKitMem({ projectId: "OmniKit", query: "" }, { omnikitRoot: dir, run: fakeRun });
    assert.equal(hot.ok, true);
    assert.match(hot.hot, /omnikit-mem/);

    const found = await searchOmniKitMem({ projectId: "", query: "bigram" }, { omnikitRoot: dir, run: fakeRun });
    assert.equal(found.ok, true);
    assert.equal(found.items.length, 1);
    assert.ok(calls[1].includes("--cross-project"));

    let portOpen = true;
    let collectorRuns = 0;
    const retired = await retireLegacyCockpitServer({
      omnikitRoot: dir,
      run: fakeRun,
      watchdogMarkerPath: markerPath,
      collect: async () => {
        collectorRuns += 1;
        return { ok: true, message: "collected" };
      },
      probeLegacy: async () => {
        const cur = portOpen;
        if (calls.some((a) => a.includes("stop"))) portOpen = false;
        return portOpen ? cur : false;
      },
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.stopped, true);
    assert.equal(retired.watchdog_removed, true);
    assert.equal(retired.collector_ok, true);
    assert.equal(collectorRuns, 1, "must immediately collect fresh snapshot on handoff");
    assert.ok(calls.some((a) => a.includes("autostart") && a.includes("--uninstall")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("single-flight coalescing, 5s negative caching, mem concurrency cap, and periodic collector handoff", async () => {
  const dir = makeTmpDir();
  resetCockpitCliCachesForTest();
  try {
    mkdirSync(join(dir, "engine", "scripts"), { recursive: true });
    writeFileSync(join(dir, "engine", "scripts", "doctor.py"), "# doc\n", "utf8");
    writeFileSync(join(dir, "engine", "scripts", "kit.py"), "# kit\n", "utf8");
    writeFileSync(join(dir, "engine", "scripts", "mem.py"), "# mem\n", "utf8");

    // A) 10 concurrent getOmniKitDoctor at cold cache -> spawns === 1
    let docSpawns = 0;
    const slowDocRun = async () => {
      docSpawns += 1;
      await new Promise((r) => setTimeout(r, 25));
      return { ok: true, data: [{ area: "規則", status: "ok", item: "v2026", detail: "ok" }], error: null };
    };
    const tenDocs = await Promise.all(
      Array.from({ length: 10 }, () => getOmniKitDoctor({ force: false, omnikitRoot: dir, run: slowDocRun })),
    );
    assert.equal(docSpawns, 1, "single-flight must coalesce 10 concurrent cold requests into 1 spawn");
    assert.ok(tenDocs.every((d) => d.ok === true));

    // B) 10 sequential getOmniKitWorkbench while kit.py fails -> spawns === 1 (negative cache)
    let wbSpawns = 0;
    const failWbRun = async () => {
      wbSpawns += 1;
      return { ok: false, data: null, error: "simulated timeout" };
    };
    for (let i = 0; i < 10; i++) {
      const r = await getOmniKitWorkbench({ force: false, omnikitRoot: dir, run: failWbRun });
      assert.equal(r.ok, false);
    }
    assert.equal(wbSpawns, 1, "5s negative cache must prevent repeated spawns on failure");

    // C) 10 concurrent distinct searchOmniKitMem -> max concurrent spawns <= 2; identical query -> 1 spawn
    let activeMem = 0;
    let peakMem = 0;
    let sameQuerySpawns = 0;
    const memRun = async (_bin, args) => {
      if (args.includes("same-term")) sameQuerySpawns += 1;
      activeMem += 1;
      peakMem = Math.max(peakMem, activeMem);
      await new Promise((r) => setTimeout(r, 30));
      activeMem -= 1;
      return { ok: true, data: { results: [{ doc_id: "D-1", title: "hit" }] }, error: null };
    };
    await Promise.all(
      Array.from({ length: 10 }, () => searchOmniKitMem({ projectId: "OmniKit", query: "same-term" }, { omnikitRoot: dir, run: memRun })),
    );
    assert.equal(sameQuerySpawns, 1, "identical concurrent mem search must single-flight");

    const distinctResults = await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        searchOmniKitMem({ projectId: "OmniKit", query: `term-${idx}` }, { omnikitRoot: dir, run: memRun }),
      ),
    );
    assert.ok(peakMem <= 2, `expected peak concurrency <= 2, got ${peakMem}`);
    assert.equal(distinctResults.filter((r) => r.ok).length, 2);
    assert.equal(distinctResults.filter((r) => !r.ok && /忙碌中/.test(r.error)).length, 8);

    // D) Periodic collector handoff runs when legacy :3780 is down and snapshot is stale/missing
    const snapPath = join(dir, "snapshot.json");
    let periodicCount = 0;
    const skippedWhileLegacyUp = await maybeCollectCockpitSnapshot({
      snapPath,
      probeLegacy: async () => true,
      collect: async () => ({ ok: true, message: "ok" }),
    });
    assert.equal(skippedWhileLegacyUp.ran, false);

    const ranWhenMissing = await maybeCollectCockpitSnapshot({
      snapPath,
      probeLegacy: async () => false,
      collect: async () => {
        periodicCount += 1;
        writeFileSync(snapPath, "{}", "utf8");
        return { ok: true, message: "collected" };
      },
    });
    assert.equal(ranWhenMissing.ran, true);
    assert.equal(periodicCount, 1);

    const skippedWhenFresh = await maybeCollectCockpitSnapshot({
      snapPath,
      maxAgeMs: 90_000,
      probeLegacy: async () => false,
      collect: async () => {
        periodicCount += 1;
        return { ok: true, message: "collected" };
      },
    });
    assert.equal(skippedWhenFresh.ran, false);
    assert.equal(periodicCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("setOmniKitThreadDeferred validates inputs, writes via OmniKit stdin bridge, and refreshes cockpit snapshot", async () => {
  const dir = makeTmpDir();
  try {
    const snapPath = join(dir, "snapshot.json");
    writeFileSync(snapPath, JSON.stringify(SNAPSHOT_V21), "utf8");
    const reader = new CockpitSnapshotReader({ path: snapPath });

    await assert.rejects(() => setOmniKitThreadDeferred({ threadId: "bad id\n", deferred: true }, { omnikitRoot: dir, reader }), /無效的 T3 thread_id/);
    await assert.rejects(() => setOmniKitThreadDeferred({ threadId: "th-1", deferred: "yes" }, { omnikitRoot: dir, reader }), /布林值/);

    let capturedStdin = null;
    const fakeRun = async (_exe, _args, opts) => {
      capturedStdin = JSON.parse(opts.stdinText);
      return { ok: true, code: 0, data: { ok: true, thread_id: "th-1", deferred: true, entry: { thread_id: "th-1" } }, error: null };
    };
    const res = await setOmniKitThreadDeferred(
      { threadId: "th-1", deferred: true, projectId: "OmniKit", title: "Demo Thread" },
      { omnikitRoot: dir, run: fakeRun, reader, collectorOpts: { run: async () => ({ ok: true, message: "ok" }) } },
    );
    assert.equal(res.ok, true);
    assert.equal(capturedStdin.thread_id, "th-1");
    assert.equal(capturedStdin.deferred, true);
    assert.equal(capturedStdin.project_id, "OmniKit");
    assert.equal(res.cockpit.exists, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveOmniKitPreviewDecision and openOmniKitPreviewWindows enforce snapshot allowlist and pass :8765 capability", async () => {
  const dir = makeTmpDir();
  try {
    const projDir = join(dir, "CatOS");
    mkdirSync(join(projDir, "outputs", "redesign-comps"), { recursive: true });
    const snap = {
      ...structuredClone(SNAPSHOT_V21),
      projects: [
        {
          id: "CatOS",
          name: "CatOS",
          path: projDir,
          local_available: true,
          previews: {
            pending_count: 1,
            total_count: 1,
            packs: [
              {
                id: "redesign-comps",
                project_id: "CatOS",
                status: "pending",
                rel_dir: "outputs/redesign-comps",
                index_url: "/previews/CatOS/redesign-comps/index.html",
                items: [{ id: "v1", url: "/previews/CatOS/redesign-comps/v1/index.html" }],
              },
            ],
          },
        },
      ],
    };
    const snapPath = join(dir, "snapshot.json");
    writeFileSync(snapPath, JSON.stringify(snap), "utf8");
    const reader = new CockpitSnapshotReader({ path: snapPath });
    const secret = Buffer.alloc(32, 9);

    await assert.rejects(
      () => saveOmniKitPreviewDecision({ projectId: "CatOS", packId: "../evil" }, { omnikitRoot: dir, reader, previewSecret: secret }),
      /無效的預覽包代號/,
    );
    await assert.rejects(
      () => openOmniKitPreviewWindows({ projectId: "CatOS", packId: "redesign-comps", layout: "bad" }, { omnikitRoot: dir, reader, previewSecret: secret }),
      /不支援的並排模式/,
    );

    let decPayload = null;
    const decRes = await saveOmniKitPreviewDecision(
      { projectId: "CatOS", packId: "redesign-comps", action: "mix", picked_ids: ["v1"], note: "混搭測試" },
      {
        omnikitRoot: dir,
        reader,
        previewSecret: secret,
        collectorOpts: { run: async () => ({ ok: true, message: "ok" }) },
        run: async (_exe, _args, opts) => {
          decPayload = JSON.parse(opts.stdinText);
          return { ok: true, code: 0, data: { ok: true, decision: { status: "decided", action: "mix" }, copy_prompt: "PROMPT" }, error: null };
        },
      },
    );
    assert.equal(decRes.ok, true);
    assert.equal(decRes.copy_prompt, "PROMPT");
    assert.equal(decPayload.project_id, "CatOS");
    assert.equal(decPayload.decision.action, "mix");

    let winPayload = null;
    const winRes = await openOmniKitPreviewWindows(
      { projectId: "CatOS", packId: "redesign-comps", item_ids: ["v1"], layout: "phone_row" },
      {
        serverPort: 8765,
        omnikitRoot: dir,
        reader,
        previewSecret: secret,
        run: async (_exe, _args, opts) => {
          winPayload = JSON.parse(opts.stdinText);
          return { ok: true, code: 0, data: { ok: true, opened: 1 }, error: null };
        },
      },
    );
    assert.equal(winRes.opened, 1);
    assert.equal(winPayload.server_port, 8765);
    assert.equal(winPayload.capability, previewCapability(secret, "CatOS", "redesign-comps"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("real Python UTF-8 round-trip for Traditional Chinese thread defer and preview decision (isolated temp dirs)", async (t) => {
  const omnikitRoot = findOmniKitRoot();
  if (!omnikitRoot) {
    t.skip("找不到 OmniKit 倉庫目錄，略過真實 Python UTF-8 往返測試");
    return;
  }
  const dir = makeTmpDir();
  try {
    const stateDir = join(dir, "state");
    const projDir = join(dir, "CatOS");
    const packDir = join(projDir, "outputs", "redesign-comps");
    mkdirSync(join(packDir, "v1"), { recursive: true });
    writeFileSync(join(packDir, "v1", "index.html"), "<h1>樣品一</h1>", "utf8");
    writeFileSync(
      join(packDir, "omnikit.preview.json"),
      JSON.stringify({
        schema: 1,
        kind: "variants",
        title: "CatOS 改版樣品（中文測試）",
        summary: "繁中 UTF-8 往返回歸驗證",
        status: "pending",
        default_viewport: "phone",
        items: [{ id: "v1", label: "版本一", entry: "v1/index.html" }],
      }),
      "utf8",
    );

    const snapPath = join(dir, "snapshot.json");
    writeFileSync(
      snapPath,
      JSON.stringify({
        ...structuredClone(SNAPSHOT_V21),
        projects: [
          {
            id: "CatOS",
            name: "CatOS 專案",
            path: projDir,
            local_available: true,
            previews: {
              pending_count: 1,
              total_count: 1,
              packs: [
                {
                  id: "redesign-comps",
                  project_id: "CatOS",
                  status: "pending",
                  rel_dir: "outputs/redesign-comps",
                  index_url: "/previews/CatOS/redesign-comps/index.html",
                  items: [{ id: "v1", label: "版本一", url: "/previews/CatOS/redesign-comps/v1/index.html" }],
                },
              ],
            },
          },
        ],
      }),
      "utf8",
    );
    const reader = new CockpitSnapshotReader({ path: snapPath });
    const isoEnv = { ...process.env, OMNIKIT_STATE_DIR: stateDir };
    const noopCollector = { run: async () => ({ ok: true, message: "noop" }) };

    // 1. Traditional Chinese title & note in real Python set_thread_deferred (no cp950 surrogate error)
    const defRes = await setOmniKitThreadDeferred(
      {
        threadId: "th-zh-01",
        deferred: true,
        projectId: "CatOS",
        title: "CatOS 手機真機底欄漂移與捲動修復",
        note: "先等明天盤中實測再處理",
      },
      { omnikitRoot, reader, collectorOpts: noopCollector, env: isoEnv },
    );
    assert.equal(defRes.ok, true);
    assert.equal(defRes.entry.title, "CatOS 手機真機底欄漂移與捲動修復");
    assert.equal(defRes.entry.note, "先等明天盤中實測再處理");

    // 2. Traditional Chinese note & copy_prompt in real Python save_preview_decision (no mojibake)
    const decRes = await saveOmniKitPreviewDecision(
      {
        projectId: "CatOS",
        packId: "redesign-comps",
        action: "mix",
        picked_ids: ["v1"],
        item_notes: { v1: "喜歡底部導覽列" },
        note: "選 A，配色較好",
      },
      { omnikitRoot, reader, collectorOpts: noopCollector, env: isoEnv },
    );
    assert.equal(decRes.ok, true);
    assert.equal(decRes.decision.note, "選 A，配色較好");
    assert.equal(decRes.decision.item_notes.v1, "喜歡底部導覽列");
    assert.match(decRes.copy_prompt, /【OmniKit 預覽拍板】/);
    assert.match(decRes.copy_prompt, /選 A，配色較好/);
    assert.ok(!decRes.copy_prompt.includes("\uFFFD"), "copy_prompt must never contain UTF-8 replacement mojibake");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runProcessJson preserves multibyte UTF-8 characters split across >64KB stdout chunks", async () => {
  // Build a >70KB UTF-8 JSON payload containing 3-byte Traditional Chinese and 4-byte emoji,
  // then intentionally split the raw UTF-8 bytes mid-character around the 64KB boundary.
  const expectedText = `${"繁中測試🚀".repeat(4500)}收尾`;
  const script = [
    'const text = `${"繁中測試🚀".repeat(4500)}收尾`;',
    "const buf = Buffer.from(JSON.stringify({ ok: true, text }), 'utf8');",
    "const split = 65536;",
    "process.stdout.write(buf.subarray(0, split));",
    "setTimeout(() => { process.stdout.write(buf.subarray(split)); }, 20);",
  ].join(" ");
  const res = await runProcessJson(process.execPath, ["-e", script], { timeoutMs: 10_000 });
  assert.equal(res.ok, true);
  assert.equal(typeof res.data, "object");
  assert.equal(res.data.ok, true);
  assert.ok(!res.data.text.includes("\uFFFD"), "split UTF-8 chunk must not produce replacement character");
  assert.equal(res.data.text, expectedText);
});

test("setOmniKitThreadDeferred truncates title/note by Unicode code points without splitting emoji surrogate pairs", async () => {
  const dir = makeTmpDir();
  try {
    const snapPath = join(dir, "snapshot.json");
    writeFileSync(snapPath, JSON.stringify(SNAPSHOT_V21), "utf8");
    const reader = new CockpitSnapshotReader({ path: snapPath });
    let captured = null;
    const rawTitle = `${"a".repeat(139)}🚀尾字`;
    const rawNote = `${"b".repeat(199)}🔥尾字`;
    const res = await setOmniKitThreadDeferred(
      { threadId: "th-emoji-01", deferred: true, projectId: "OmniKit", title: rawTitle, note: rawNote },
      {
        omnikitRoot: dir,
        reader,
        collectorOpts: { run: async () => ({ ok: true, message: "noop" }) },
        run: async (_exe, _args, opts) => {
          captured = JSON.parse(opts.stdinText);
          return { ok: true, code: 0, data: { ok: true, entry: captured }, error: null };
        },
      },
    );
    assert.equal(res.ok, true);
    assert.equal(captured.title, `${"a".repeat(139)}🚀`);
    assert.equal(captured.note, `${"b".repeat(199)}🔥`);
    assert.equal(Array.from(captured.title).length, 140);
    assert.equal(Array.from(captured.note).length, 200);
    assert.equal(captured.title.isWellFormed(), true, "title must not contain lone UTF-16 surrogates");
    assert.equal(captured.note.isWellFormed(), true, "note must not contain lone UTF-16 surrogates");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 2026-12-09：Doctor 結束碼與 stale-while-revalidate

test("runProcessJson：非 0 結束碼一律 data=null；stdout 的 JSON 另放 failedData，只有明確要它的呼叫端會看", async () => {
  const withJson = await runProcessJson(process.execPath, ["-e", 'console.log(JSON.stringify([{status:"fail",item:"x"}]));process.exit(1)']);
  assert.equal(withJson.ok, false);
  assert.equal(withJson.code, 1);
  assert.equal(withJson.data, null, "失敗行程的輸出不能出現在 data（其他呼叫端只看 data）");
  assert.deepEqual(withJson.failedData, [{ status: "fail", item: "x" }]);
  const noJson = await runProcessJson(process.execPath, ["-e", 'console.error("boom");process.exit(2)']);
  assert.equal(noJson.ok, false);
  assert.equal(noJson.data, null);
  assert.equal(noJson.failedData, null);
  assert.equal(noJson.error, "boom");
});

test("Doctor：有 FAIL 時 doctor.py exit 1，仍要顯示完整檢查列，且不可每 5 秒重跑", async () => {
  resetCockpitCliCachesForTest();
  let spawns = 0;
  const rows = [
    { area: "規則", status: "ok", item: "全域規則", detail: "ok" },
    { area: "T3 健康", status: "fail", item: "備援模型", detail: "漏設思考程度" },
    { area: "自我迭代", status: "warn", item: "到期巡檢", detail: "即將到期" },
  ];
  // 真實 runProcessJson 對 exit 1 的回傳形狀：ok=false、data=null、failedData=完整列、error=stdout 最後一行
  const run = async () => {
    spawns += 1;
    return { ok: false, code: 1, data: null, failedData: rows, error: "]" };
  };
  const first = await getOmniKitDoctor({ omnikitRoot: "X:/fake-omnikit", run });
  assert.equal(first.error, null, "檢查有 FAIL 不是執行失敗，不能把 stdout 最後一行當錯誤訊息");
  assert.deepEqual(first.counts, { ok: 1, warn: 1, fail: 1, unknown: 0 });
  assert.equal(first.rows.length, 3);
  assert.equal(first.ok, false, "有 FAIL 時 ok 維持 false（前端用 counts 與 rows 顯示）");
  assert.equal(first.self_evolution.length, 1);
  ageCockpitCliCachesForTest(10_000); // 過了舊版的 5 秒負向快取
  const second = await getOmniKitDoctor({ omnikitRoot: "X:/fake-omnikit", run });
  assert.equal(spawns, 1, "成功拿到檢查列就照新鮮期快取，不因為 ok=false 每 5 秒重跑");
  assert.equal(second.stale, false);
  assert.equal(second.rows.length, 3);
});

test("SWR：過了新鮮期先回上一份（stale），背景只重跑一次，跑完下一次讀到新資料", async () => {
  resetCockpitCliCachesForTest();
  let spawns = 0;
  let release;
  const run = async () => {
    spawns += 1;
    const n = spawns;
    if (n > 1) await new Promise((r) => (release = r));
    return { ok: true, code: 0, data: { active_profile: `p${n}`, items: [] }, error: null };
  };
  const opts = { omnikitRoot: "X:/fake-omnikit", run };
  const cold = await getOmniKitWorkbench(opts);
  assert.equal(cold.active_profile, "p1");
  assert.equal(cold.stale, false);
  assert.ok(!Number.isNaN(Date.parse(cold.cached_at)), "回應要帶取得時間");

  const fresh = await getOmniKitWorkbench(opts);
  assert.equal(spawns, 1, "新鮮期內不重跑");
  assert.equal(fresh.stale, false);

  ageCockpitCliCachesForTest(61_000);
  const t0 = Date.now();
  const stale = await getOmniKitWorkbench(opts);
  assert.ok(Date.now() - t0 < 50, "有舊資料就不等背景重跑");
  assert.equal(stale.active_profile, "p1");
  assert.equal(stale.stale, true);
  assert.equal(stale.refreshing, true);
  await getOmniKitWorkbench(opts);
  await getOmniKitWorkbench(opts);
  assert.equal(spawns, 2, "背景重跑中再讀幾次都只有一支行程");

  release();
  await new Promise((r) => setTimeout(r, 10));
  const updated = await getOmniKitWorkbench(opts);
  assert.equal(updated.active_profile, "p2");
  assert.equal(updated.stale, false);
  assert.equal(spawns, 2);
});

test("SWR：背景重跑失敗不蓋掉上一份成功結果，並回報 refresh_error；force 失敗則直接回錯誤", async () => {
  resetCockpitCliCachesForTest();
  let fail = false;
  let spawns = 0;
  const run = async () => {
    spawns += 1;
    return fail ? { ok: false, code: 1, data: null, error: "simulated crash" } : { ok: true, code: 0, data: { active_profile: "good", items: [] }, error: null };
  };
  const opts = { omnikitRoot: "X:/fake-omnikit", run };
  await getOmniKitWorkbench(opts);
  fail = true;
  ageCockpitCliCachesForTest(61_000);
  await getOmniKitWorkbench(opts); // 觸發背景重跑（失敗）
  await new Promise((r) => setTimeout(r, 10));
  const afterFail = await getOmniKitWorkbench(opts);
  assert.equal(afterFail.ok, true);
  assert.equal(afterFail.active_profile, "good");
  assert.equal(afterFail.stale, true);
  assert.equal(afterFail.refresh_error, "simulated crash");
  assert.equal(afterFail.refreshing, false, "失敗 5 秒內不再重跑");
  assert.equal(spawns, 2);

  const forced = await getOmniKitWorkbench({ ...opts, force: true });
  assert.equal(forced.ok, false);
  assert.equal(forced.error, "simulated crash");
  assert.equal(spawns, 3);
});

test("開指揮台預熱：閒置超過 1 分鐘後第一次活動暖三個慢分頁，持續輪詢不重複觸發", async () => {
  resetCockpitCliCachesForTest();
  const scripts = [];
  const run = async (_bin, args) => {
    scripts.push(args.find((a) => /\.py$/.test(String(a))).split(/[\\/]/).pop());
    return { ok: true, code: 0, data: args.some((a) => String(a).endsWith("doctor.py")) ? [] : {}, error: null };
  };
  const deps = { omnikitRoot: "X:/fake-omnikit", run };
  assert.equal(noteCockpitActivity(deps), true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual([...new Set(scripts)].sort(), ["dispatch.py", "dispositions.py", "doctor.py", "kit.py"]);
  const count = scripts.length;
  assert.equal(noteCockpitActivity(deps), false, "30 秒輪詢不算重新開啟");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(scripts.length, count);
});

// ------------------------------------------------------------------ 2026-12-09：PR #18 跨家審查 R1 的回歸

test("Doctor：只有「exit 1 而且有 FAIL 列」算檢查結果；其他非 0 一律是執行失敗，不能顯示成健檢通過", async () => {
  const okRow = { area: "規則", status: "ok", item: "a", detail: "ok" };
  const failRow = { area: "規則", status: "fail", item: "b", detail: "壞了" };
  const cases = [
    // [結束碼, stdout 的列, 預期是否當成檢查結果]
    [2, [], false], // 當掉但剛好印出空陣列
    [2, [okRow], false], // 當掉、沒有 FAIL 列
    [2, [okRow, failRow], false], // 結束碼不是 doctor.py 的「有 FAIL」
    [1, [], false], // exit 1 卻沒有任何列
    [1, [okRow], false], // exit 1 卻沒有 FAIL 列
    [1, [okRow, failRow], true],
    [-1, [failRow], false], // 被訊號中斷
  ];
  for (const [code, rows, shown] of cases) {
    resetCockpitCliCachesForTest();
    let spawns = 0;
    const run = async () => {
      spawns += 1;
      return { ok: false, code, data: null, failedData: rows, error: "fatal crash" };
    };
    const res = await getOmniKitDoctor({ omnikitRoot: "X:/fake-omnikit", run });
    const label = `exit ${code}、${rows.length} 列`;
    assert.equal(res.ok, false, label);
    assert.equal(res.rows.length, shown ? rows.length : 0, label);
    assert.equal(res.error, shown ? null : "fatal crash", label);
    // 執行失敗走 5 秒退避後要能重跑；檢查結果則照新鮮期快取
    ageCockpitCliCachesForTest(10_000);
    await getOmniKitDoctor({ omnikitRoot: "X:/fake-omnikit", run });
    assert.equal(spawns, shown ? 1 : 2, label);
  }
  // 結束碼 0：照常，沒有 FAIL 就是 ok
  resetCockpitCliCachesForTest();
  const clean = await getOmniKitDoctor({ omnikitRoot: "X:/fake-omnikit", run: async () => ({ ok: true, code: 0, data: [okRow], error: null }) });
  assert.equal(clean.ok, true);
  assert.equal(clean.error, null);
});

test("分派統計：due／pending 指令非 0 結束時不算數，就算 stdout 剛好是 JSON 也不能變成卡片", async () => {
  resetCockpitCliCachesForTest();
  const res = await getOmniKitDispatchStats({
    omnikitRoot: "X:/fake-omnikit",
    run: async (_bin, args) =>
      args.includes("stats")
        ? runProcessJson(process.execPath, ["-e", "console.log(JSON.stringify({ total: 1 }))"])
        : runProcessJson(process.execPath, ["-e", 'console.log(JSON.stringify([{ id: "BOGUS" }])); console.error("failed"); process.exit(1)']),
  });
  assert.equal(res.ok, true);
  assert.deepEqual(res.stats, { total: 1 });
  assert.deepEqual(res.due_cards, []);
  assert.deepEqual(res.pending_cards, []);
});

test("SWR：退避中有人強制重跑時算更新中；已經在重跑就不再提舊錯誤", async () => {
  resetCockpitCliCachesForTest();
  let mode = "ok";
  let release;
  const run = async () => {
    if (mode === "ok") return { ok: true, code: 0, data: { active_profile: "v1", items: [] }, error: null };
    if (mode === "fail") return { ok: false, code: 1, data: null, error: "transient fail" };
    await new Promise((r) => (release = r));
    return { ok: true, code: 0, data: { active_profile: "v2", items: [] }, error: null };
  };
  const opts = { omnikitRoot: "X:/fake-omnikit", run };
  await getOmniKitWorkbench(opts);
  mode = "fail";
  ageCockpitCliCachesForTest(61_000);
  await getOmniKitWorkbench(opts); // 觸發背景重跑（會失敗）
  await new Promise((r) => setTimeout(r, 15));
  const backingOff = await getOmniKitWorkbench(opts);
  assert.deepEqual([backingOff.stale, backingOff.refreshing, backingOff.refresh_error], [true, false, "transient fail"]);

  // (A) 退避期內有人強制重跑：並行的一般讀取要看到「更新中」，而且不再帶舊錯誤
  mode = "slow";
  const forced = getOmniKitWorkbench({ ...opts, force: true });
  await new Promise((r) => setTimeout(r, 15));
  const during = await getOmniKitWorkbench(opts);
  assert.deepEqual([during.stale, during.refreshing, during.refresh_error], [true, true, undefined]);
  release();
  assert.equal((await forced).active_profile, "v2");

  // (B) 很久以前的失敗：過了退避、下一輪背景重跑開始時不能還掛著舊錯誤
  resetCockpitCliCachesForTest();
  mode = "ok";
  await getOmniKitWorkbench(opts);
  mode = "fail";
  const forcedFail = await getOmniKitWorkbench({ ...opts, force: true });
  assert.equal(forcedFail.error, "transient fail");
  ageCockpitCliCachesForTest(65_000);
  mode = "slow";
  const nextRound = await getOmniKitWorkbench(opts);
  assert.deepEqual([nextRound.stale, nextRound.refreshing, nextRound.refresh_error], [true, true, undefined]);
  release();
  await new Promise((r) => setTimeout(r, 15));
});

test("SWR：回出去的是副本，呼叫端改它不會污染快取（成功值與失敗值都一樣）", async () => {
  resetCockpitCliCachesForTest();
  const never = async () => {
    throw new Error("不該重跑");
  };
  const first = await getOmniKitWorkbench({
    omnikitRoot: "X:/fake-omnikit",
    run: async () => ({ ok: true, code: 0, data: { active_profile: "v1", items: [{ id: "orig" }] }, error: null }),
  });
  first.items.push({ id: "MUTATED" });
  first.items[0].id = "MUTATED-TOO";
  const second = await getOmniKitWorkbench({ omnikitRoot: "X:/fake-omnikit", run: never });
  assert.deepEqual(second.items, [{ id: "orig" }]);

  resetCockpitCliCachesForTest();
  const err1 = await getOmniKitWorkbench({ omnikitRoot: "X:/fake-omnikit", run: async () => ({ ok: false, code: 1, data: null, error: "orig-err" }) });
  err1.error = "MUTATED-ERR";
  const err2 = await getOmniKitWorkbench({ omnikitRoot: "X:/fake-omnikit", run: never });
  assert.notEqual(err1, err2);
  assert.equal(err2.error, "orig-err");
});

test("記憶搜尋：因併發上限被擋下的查詢不佔快取位置，也不擠掉別人的有效結果", async () => {
  resetCockpitCliCachesForTest();
  const calls = [];
  const okRun = async (_bin, args) => {
    calls.push(args[3]);
    return { ok: true, code: 0, data: { results: [{ doc_id: args[3] }] }, error: null };
  };
  const deps = { omnikitRoot: "X:/fake-omnikit" };
  for (let i = 0; i < 32; i++) await searchOmniKitMem({ projectId: "OmniKit", query: `q-${i}` }, { ...deps, run: okRun });
  const resolvers = [];
  const slowRun = async (_bin, args) => {
    calls.push(args[3]);
    await new Promise((r) => resolvers.push(r));
    return { ok: true, code: 0, data: { results: [] }, error: null };
  };
  // 兩支慢查詢佔滿併發：它們各擠掉一筆最舊的（q-0、q-1），這是正常的 LRU
  const p1 = searchOmniKitMem({ projectId: "OmniKit", query: "slow-1" }, { ...deps, run: slowRun });
  const p2 = searchOmniKitMem({ projectId: "OmniKit", query: "slow-2" }, { ...deps, run: slowRun });
  await new Promise((r) => setTimeout(r, 15));
  const busy = await searchOmniKitMem({ projectId: "OmniKit", query: "overflow" }, { ...deps, run: slowRun });
  assert.equal(busy.ok, false);
  resolvers.forEach((r) => r());
  await Promise.all([p1, p2]);
  const before = calls.length;
  // 被擋下的 overflow 不該再擠掉下一筆（q-2）
  const q2 = await searchOmniKitMem({ projectId: "OmniKit", query: "q-2" }, { ...deps, run: okRun });
  assert.equal(q2.ok, true);
  assert.equal(calls.length, before, "q-2 還在快取裡，不用重跑");
});
