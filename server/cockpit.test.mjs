import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildCockpitSnapshotView,
  CockpitSnapshotReader,
  findOmniKitRoot,
  getOmniKitCockpit,
  isContractAtLeast21,
  launchOmniKitWorktree,
  readPatchesSummary,
  retireLegacyCockpitServer,
  searchOmniKitMem,
} from "./cockpit.mjs";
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
    const full = await getOmniKitCockpit({ reader, omnikitRoot: repo, probeLegacy: async () => false });
    assert.equal(full.patches.length, 1);
    assert.deepEqual(full.legacy_server, { port: 3780, listening: false });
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

test("searchOmniKitMem and retireLegacyCockpitServer validate inputs and invoke allowlisted scripts", async () => {
  const dir = makeTmpDir();
  try {
    mkdirSync(join(dir, "engine", "scripts"), { recursive: true });
    mkdirSync(join(dir, "scripts"), { recursive: true });
    writeFileSync(join(dir, "engine", "scripts", "mem.py"), "# mem\n", "utf8");
    writeFileSync(join(dir, "scripts", "cockpit.py"), "# legacy\n", "utf8");

    const bad = await searchOmniKitMem({ projectId: "bad/id", query: "fts" }, { omnikitRoot: dir });
    assert.equal(bad.ok, false);

    const calls = [];
    const fakeRun = async (bin, args) => {
      calls.push(args);
      if (args.includes("hot")) return { ok: true, data: "⟦omnikit-mem hv1⟧", error: null };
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
    const retired = await retireLegacyCockpitServer({
      omnikitRoot: dir,
      run: fakeRun,
      probeLegacy: async () => {
        const cur = portOpen;
        portOpen = false;
        return cur;
      },
    });
    assert.equal(retired.ok, true);
    assert.equal(retired.stopped, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
