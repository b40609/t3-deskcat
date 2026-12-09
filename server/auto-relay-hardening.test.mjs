// Regression tests for the cross-vendor review of the executor chain (secret leaks, duplicate
// doorbells, ownership hand-off, target reservations, stuck verification, queue healing,
// stale threads, deadline timing and the manual switch).
import test from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  classifyRelayOutcome,
  createAutoRelayMonitor,
  redactSecrets,
  RELAY_QUEUE_FILE,
} from "./auto-relay.mjs";

const T0 = Date.parse("2026-12-02T06:10:00Z");
const HOOK = (name) => `https://relay.t3.codes/v1/hooks/env/${name}/secret-${name}`;

function mkAccount(iid, f5, wk) {
  return {
    accountId: `ag:${iid}`,
    provider: "antigravity",
    sourceKind: "t3",
    bindings: { t3InstanceId: iid },
    status: "ok",
    usable: true,
    stale: false,
    ageSeconds: 30,
    windows: [
      { id: "gemini-5h", family: "gemini", span: "5h", remainingPercent: f5 },
      { id: "gemini-weekly", family: "gemini", span: "weekly", remainingPercent: wk },
    ],
  };
}

function setup({ executors = ["codex", "agy"], cfg = {}, threadless = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-hard-"));
  writeFileSync(join(dir, "auto-relay.json"), JSON.stringify({
    enabled: true,
    maxFailureAgeMs: 900000,
    verifyAfterMs: 180000,
    executors: executors.map((id) => ({ id, label: id, webhookUrl: HOOK(id), ...(threadless ? {} : { threadId: `exec-${id}` }) })),
    allowedInstances: ["ag_a", "ag_b", "ag_c", "ag_d"],
    projects: ["C:\\dev\\ProjA"],
    ...cfg,
  }), "utf8");
  writeFileSync(join(dir, "quota_v1.json"), JSON.stringify({
    schemaVersion: 1,
    accounts: [mkAccount("ag_a", 0, 40), mkAccount("ag_b", 100, 80), mkAccount("ag_c", 90, 70), mkAccount("ag_d", 0, 10)],
  }), "utf8");
  return dir;
}

const failed = (run, iid = "ag_a", updatedAt = "2026-12-02T06:09:00Z") => ({ status: "failed", latestRunId: run, providerInstanceId: iid, updatedAt });

/** A fake `t3` over a mutable thread table; hooks can delay the list or replace a show. */
function runner(threads, hooks = {}) {
  return async (args) => {
    if (args[0] === "thread" && args[1] === "list") {
      if (hooks.onList) await hooks.onList();
      return Object.entries(threads).map(([threadId, s]) => ({
        threadId,
        projectId: "proj-a",
        title: "一般開發任務",
        model: "gemini-4-neon",
        parentThreadId: null,
        archived: false,
        settled: false,
        snoozed: false,
        pendingRequestCount: 0,
        pendingBackgroundTasks: [],
        ...(s.listOverride || s),
      }));
    }
    if (args[0] === "thread" && args[1] === "show") {
      const id = args[args.length - 1];
      if (id.startsWith("exec-")) {
        // An executor's own thread: idle unless the test says it is still working.
        const busy = hooks.executorBusy?.(id.slice(5));
        return { thread: { threadId: id, status: busy ? "running" : "completed", activeRunId: busy ? `run:${id}:9` : null }, messages: [], error: null };
      }
      if (hooks.onShow) {
        const r = await hooks.onShow(id, args);
        if (r !== undefined) return r;
      }
      const s = threads[id];
      if (!s) throw new Error(`thread not found: ${id}`);
      const { listOverride, ...rest } = s;
      return {
        thread: { threadId: id, model: "gemini-4-neon", archived: false, settled: false, snoozed: false, parentThreadId: null, pendingRequestCount: 0, pendingBackgroundTasks: [], ...rest },
        messages: [{ role: "user", text: "請實作功能" }],
        error: rest.status === "failed" ? "Individual quota reached. Resets in 2h." : null,
      };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

function okFetch(posted, onPost) {
  return async (url, opts) => {
    const body = JSON.parse(opts.body);
    posted.push({ url, body });
    if (onPost) await onPost(url, body);
    return { ok: true, status: 202, text: async () => "ok" };
  };
}

const readJson = (dir, name) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const readQueue = (dir) => readJson(dir, RELAY_QUEUE_FILE);
const readState = (dir) => readJson(dir, "auto-relay-state.json");

test("redactSecrets blanks URLs and hook paths", () => {
  const out = redactSecrets(`HTTP 503 ${HOOK("x")} and /v1/hooks/env/y/secret-y and http://127.0.0.1:9/v1/hooks/z`);
  assert.equal(/secret-|\/v1\/hooks\/env/.test(out), false);
  assert.match(out, /HTTP 503/);
  assert.equal(redactSecrets(null), "");
});

test("an executor echoing its hook URL never leaks it, and refusing executors are rung once, then a person takes over", async () => {
  const dir = setup();
  try {
    const now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const logs = [];
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: false, status: 503, text: async () => `upstream rejected ${url}` };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now, log: (l) => logs.push(l) });
    const r1 = await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.match(r1.error, /webhook_post_failed: HTTP 503/);
    const st = mon.getStatus();
    assert.equal(st.needsManual, 1);
    assert.equal(st.inFlight, 0);
    assert.equal(st.recentEvents[0].reason, "doorbell_failed");
    const everything = [JSON.stringify(st), logs.join("\n"), readFileSync(join(dir, "auto-relay-state.json"), "utf8"), readFileSync(join(dir, RELAY_QUEUE_FILE), "utf8")].join("\n");
    assert.equal(/secret-(codex|agy)/.test(everything), false);

    // The same failed run is never rung again.
    await mon.scanOnce();
    assert.equal(posted.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the event is recorded, with its owner, before the doorbell rings, so a restart never rings again", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const seenAtPost = [];
    // The first DeskCat process dies while its doorbell POST is in flight.
    const hang = async (url, opts) => {
      const body = JSON.parse(opts.body);
      posted.push({ url, body });
      const st = readState(dir);
      const q = readQueue(dir);
      seenAtPost.push({ dispatched: Boolean(st.dispatched[body.eventId]), owner: q.pending[0]?.executorId, attempt: q.pending[0]?.attempt, bodyAttempt: body.attempt });
      return new Promise(() => {});
    };
    const first = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: hang, nowFn: () => now });
    void first.scanOnce();
    for (let i = 0; i < 50 && posted.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.equal(posted.length, 1);
    assert.deepEqual(seenAtPost[0], { dispatched: true, owner: "codex", attempt: 1, bodyAttempt: 1 });

    now = T0 + 20_000;
    const second = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await second.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(readQueue(dir).pending.length, 1);
    assert.equal(second.getStatus().inFlight, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on hand-off the queue already names the next executor when its doorbell rings", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const queueAtPost = [];
    const fetchImpl = okFetch(posted, (url, body) => {
      queueAtPost.push({ body, q: readQueue(dir).pending.map((e) => ({ executorId: e.executorId, attempt: e.attempt, to: e.to })) });
    });
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.match(posted[1].url, /secret-agy/);
    assert.deepEqual(queueAtPost[1].q, [{ executorId: "agy", attempt: 2, to: "ag_b" }]);
    assert.equal(queueAtPost[1].body.attempt, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an account a relay in flight is headed to is not handed out again, also after a restart", async () => {
  for (const restart of [false, true]) {
    const dir = setup();
    try {
      let now = T0;
      const threads = { "th-1": failed("run:th-1:5") };
      const posted = [];
      let mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
      const r1 = await mon.scanOnce();
      assert.equal(r1.dispatched[0].to, "ag_b");

      // A second thread runs out while the first relay is still in its verification window
      // (past the in-memory reservation), or right after DeskCat restarted.
      now = restart ? T0 + 20_000 : T0 + 100_000;
      threads["th-2"] = failed("run:th-2:2", "ag_a", new Date(now - 30_000).toISOString());
      if (restart) mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
      const r2 = await mon.scanOnce();
      assert.equal(r2.dispatched.length, 1, `restart=${restart}`);
      assert.equal(r2.dispatched[0].threadId, "th-2");
      assert.equal(r2.dispatched[0].to, "ag_c", `restart=${restart}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("a thread DeskCat can no longer read is never handed on, and ends with a person instead of hanging", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    let detected = false;
    const onShow = (id, args) => {
      if (!detected && args.includes("6")) {
        detected = true;
        return undefined;
      }
      throw new Error("thread not found");
    };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { onShow }), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().inFlight, 1);
    now = T0 + 3_600_000;
    await mon.scanOnce();
    const st = mon.getStatus();
    assert.equal(st.inFlight, 0);
    assert.equal(st.recentEvents[0].status, "needs_manual");
    assert.equal(st.recentEvents[0].reason, "verify_failed");
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("trimming the event list never drops a relay still in flight", async () => {
  const dir = setup();
  try {
    const now = T0;
    const old = {
      at: new Date(now - 10_000).toISOString(),
      lastAttemptAt: new Date(now - 10_000).toISOString(),
      eventId: "th-old::run:th-old:1",
      threadId: "th-old",
      failedRunId: "run:th-old:1",
      from: "ag_a",
      to: "ag_d",
      status: "dispatched",
      executorId: "codex",
      attempts: [{ executorId: "codex", at: new Date(now - 10_000).toISOString() }],
    };
    const finished = Array.from({ length: 24 }, (_, i) => ({ at: new Date(now - 1000 * (i + 1)).toISOString(), eventId: `done-${i}`, threadId: `done-${i}`, status: "relayed" }));
    writeFileSync(join(dir, "auto-relay-state.json"), JSON.stringify({
      dispatched: { [old.eventId]: now - 10_000 },
      recentEvents: [...finished, old],
      executorHealth: {},
    }), "utf8");
    const threads = { "th-1": failed("run:th-1:5"), "th-old": failed("run:th-old:1") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    const st = readState(dir);
    assert.equal(st.recentEvents.length, 25);
    assert.ok(st.recentEvents.some((e) => e.eventId === old.eventId && e.status === "dispatched"));
    assert.deepEqual(readQueue(dir).pending.map((e) => e.threadId).sort(), ["th-1", "th-old"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a queue left behind by an interrupted save heals on the next scan, and is empty in manual mode", async () => {
  const dir = setup();
  try {
    const now = T0;
    const ev = { at: new Date(now - 60_000).toISOString(), eventId: "th-1::run:th-1:5", threadId: "th-1", failedRunId: "run:th-1:5", from: "ag_a", to: "ag_b", status: "relayed" };
    writeFileSync(join(dir, "auto-relay-state.json"), JSON.stringify({ dispatched: { [ev.eventId]: now - 60_000 }, recentEvents: [ev], executorHealth: {} }), "utf8");
    writeFileSync(join(dir, RELAY_QUEUE_FILE), JSON.stringify({ updatedAt: ev.at, pending: [{ ...ev, executorId: "codex", attempt: 1 }] }), "utf8");
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner({}), fetchImpl: okFetch([]), nowFn: () => now });
    await mon.scanOnce();
    assert.deepEqual(readQueue(dir).pending, []);

    // Manual mode: even a relay in flight is withheld from executors.
    writeFileSync(join(dir, "auto-relay-state.json"), JSON.stringify({ dispatched: {}, recentEvents: [{ ...ev, status: "dispatched" }], executorHealth: {} }), "utf8");
    mon.setEnabled(false);
    assert.deepEqual(readQueue(dir).pending, []);
    await mon.scanOnce();
    assert.deepEqual(readQueue(dir).pending, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifyRelayOutcome tells a half-done switch from a person taking over", () => {
  const ev = { failedRunId: "run:x:3", from: "ag_a", to: "ag_b", triedTargets: ["ag_c"] };
  assert.equal(classifyRelayOutcome({ status: "failed", latestRunId: "run:x:3", providerInstanceId: "ag_a" }, ev), "pending");
  assert.equal(classifyRelayOutcome({ status: "failed", latestRunId: "run:x:3", providerInstanceId: "ag_b" }, ev), "switching");
  assert.equal(classifyRelayOutcome({ status: "failed", latestRunId: "run:x:3", providerInstanceId: "ag_d" }, ev), "resolved");
  // A slower executor finished on the earlier target: still a relay.
  assert.equal(classifyRelayOutcome({ status: "running", latestRunId: "run:x:4", providerInstanceId: "ag_c" }, ev), "relayed");
});

test("a thread a person moved to another account is not handed to the next executor", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    threads["th-1"] = failed("run:th-1:5", "ag_c");
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    const st = mon.getStatus();
    assert.equal(st.inFlight, 0);
    assert.equal(st.recentEvents[0].status, "resolved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a thread already moved to the target but not resumed is never moved again, and ends with a person", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    threads["th-1"] = failed("run:th-1:5", "ag_b");
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().inFlight, 1);
    now = T0 + 2_000_000;
    await mon.scanOnce();
    const st = mon.getStatus();
    assert.equal(st.recentEvents[0].status, "needs_manual");
    assert.equal(st.recentEvents[0].reason, "switched_not_resumed");
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a thread the list still shows as failed but the fresh read shows archived is left alone", async () => {
  const dir = setup();
  try {
    const threads = { "th-1": { ...failed("run:th-1:5"), archived: true, listOverride: failed("run:th-1:5") } };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => T0 });
    const r = await mon.scanOnce();
    assert.equal(r.failedFound, 1);
    assert.equal(posted.length, 0);
    assert.equal(mon.getStatus().recentEvents.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an executor's time starts when its doorbell rings, not when the scan started", async () => {
  const dir = setup({ cfg: { verifyAfterMs: 30_000 } });
  try {
    let now = T0;
    let slowList = true;
    const threads = { "th-1": failed("run:th-1:5") };
    const onList = async () => {
      if (slowList) {
        slowList = false;
        now += 25_000;
      }
    };
    const posted = [];
    const fetchImpl = okFetch(posted, () => posted[posted.length - 1].at = now);
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { onList }), fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    assert.equal(posted[0].at, T0 + 25_000);
    now = T0 + 40_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    now = T0 + 56_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("once the switch to manual has returned, no doorbell rings, even from a scan already running", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    let release;
    const gate = new Promise((r) => { release = r; });
    let listCalls = 0;
    const onList = async () => {
      listCalls += 1;
      if (listCalls === 1) await gate;
    };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { onList }), fetchImpl: okFetch(posted), nowFn: () => now });
    const scan = mon.scanOnce();
    await new Promise((r) => setTimeout(r, 5));
    assert.equal(mon.setEnabled(false).enabled, false);
    release();
    await scan;
    assert.equal(posted.length, 0);
    assert.deepEqual(readQueue(dir).pending, []);

    // A relay in flight when the switch flips: no hand-off while manual, and no late doorbell once back on.
    mon.setEnabled(true);
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    mon.setEnabled(false);
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    mon.setEnabled(true);
    now = T0 + 1_000_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().recentEvents[0].reason, "too_old");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("every switch bumps rev, so the panel can drop a poll answer older than the switch", () => {
  const dir = setup();
  try {
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner({}), fetchImpl: okFetch([]), nowFn: () => T0 });
    assert.equal(mon.getStatus().rev, 0);
    assert.equal(mon.setEnabled(false).rev, 1);
    assert.equal(mon.setEnabled(true).rev, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- second review round

test("an executor still at work on its own thread is never overtaken; once idle, the next one takes over", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    let codexBusy = true;
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { executorBusy: (id) => id === "codex" && codexBusy }), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(readQueue(dir).pending[0].executorId, "codex");
    codexBusy = false;
    now = T0 + 220_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.equal(readQueue(dir).pending[0].executorId, "agy");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an executor without a known thread keeps its events until they time out", async () => {
  const dir = setup({ threadless: true });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 400_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().executors[0].threadKnown, false);
    now = T0 + 1_300_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().recentEvents[0].reason, "too_old");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a doorbell whose answer was lost keeps its executor; one that never connected falls through", async () => {
  for (const [code, expectOwners] of [[undefined, ["codex"]], ["ECONNREFUSED", ["codex", "agy"]]]) {
    const dir = setup();
    try {
      const threads = { "th-1": failed("run:th-1:5") };
      const posted = [];
      const fetchImpl = async (url, opts) => {
        posted.push({ url, body: JSON.parse(opts.body) });
        if (/secret-codex/.test(url)) {
          throw Object.assign(new TypeError("fetch failed"), code ? { cause: { code } } : { name: "TimeoutError" });
        }
        return { ok: true, status: 202, text: async () => "ok" };
      };
      const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => T0 });
      await mon.scanOnce();
      assert.deepEqual(posted.map((p) => (/secret-codex/.test(p.url) ? "codex" : "agy")), expectOwners, `code=${code}`);
      assert.equal(mon.getStatus().inFlight, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("an account a relay just landed on stays taken after a restart, even while the list lags", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now }).scanOnce();
    // The relay went through on ag_b, but the list still shows the failed run.
    threads["th-1"] = { status: "running", latestRunId: "run:th-1:6", providerInstanceId: "ag_b", updatedAt: "2026-12-02T06:10:20Z", listOverride: failed("run:th-1:5") };
    threads["th-2"] = failed("run:th-2:2", "ag_a", "2026-12-02T06:10:20Z");
    now = T0 + 31_000;
    const r = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now }).scanOnce();
    assert.equal(r.dispatched.length, 1);
    assert.equal(r.dispatched[0].to, "ag_c");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("on hand-off an event may keep its own target, even when that is the only account left", async () => {
  const dir = setup({ cfg: { verifyAfterMs: 30_000 } });
  try {
    let now = T0;
    writeFileSync(join(dir, "quota_v1.json"), JSON.stringify({ schemaVersion: 1, accounts: [mkAccount("ag_a", 0, 40), mkAccount("ag_b", 90, 80), mkAccount("ag_c", 0, 10)] }), "utf8");
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 31_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.deepEqual(readQueue(dir).pending.map((e) => [e.executorId, e.to]), [["agy", "ag_b"]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a switch to manual before any doorbell rang leaves the failed run for auto mode to pick up later", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    let release;
    const gate = new Promise((r) => { release = r; });
    let entered = false;
    const onShow = async (id, args) => {
      if (!entered && args.includes("6")) {
        entered = true;
        await gate;
      }
      return undefined;
    };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { onShow }), fetchImpl: okFetch(posted), nowFn: () => now });
    const scan = mon.scanOnce();
    for (let i = 0; i < 50 && !entered; i += 1) await new Promise((r) => setTimeout(r, 5));
    mon.setEnabled(false);
    release();
    await scan;
    assert.equal(posted.length, 0);
    assert.equal(Object.keys(readState(dir).dispatched).length, 0);
    mon.setEnabled(true);
    now = T0 + 20_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a queue write that fails stops the scan before the doorbell, and the next scan rings it", async () => {
  const dir = setup({ executors: ["codex"] });
  const queuePath = join(dir, RELAY_QUEUE_FILE);
  const rename = fs.renameSync;
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    // Let the scan's opening queue heal through, then fail the queue write that precedes the doorbell.
    let renames = 0;
    fs.renameSync = (from, to) => {
      if (to === queuePath && ++renames === 2) throw new Error("simulated queue rename failure");
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const r1 = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now }).scanOnce();
    fs.renameSync = rename;
    syncBuiltinESMExports();
    assert.match(String(r1.error), /simulated queue rename failure/);
    assert.equal(posted.length, 0);
    now = T0 + 20_000;
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now }).scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(readQueue(dir).pending[0].executorId, "codex");
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the queue sheds events of executors no longer configured, even when the scan stops early", async () => {
  const dir = setup({ executors: ["codex"] });
  try {
    const threads = { "th-1": failed("run:th-1:5") };
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch([]), nowFn: () => T0 }).scanOnce();
    assert.equal(readQueue(dir).pending.length, 1);
    const cfg = readJson(dir, "auto-relay.json");
    cfg.executors = [];
    writeFileSync(join(dir, "auto-relay.json"), JSON.stringify(cfg), "utf8");
    const r = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch([]), nowFn: () => T0 + 20_000 }).scanOnce();
    assert.equal(r.reason, "invalid_or_missing_webhook_url");
    assert.deepEqual(readQueue(dir).pending, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hundreds of refused failed runs are each rung once, never again", async () => {
  const dir = setup({ executors: ["codex"] });
  try {
    let now = T0;
    const threads = Object.fromEntries(Array.from({ length: 260 }, (_, i) => [`th-${i}`, failed(`run:th-${i}:1`)]));
    let posts = 0;
    const fetchImpl = async () => {
      posts += 1;
      now += 1;
      return { ok: false, status: 503, text: async () => "" };
    };
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now }).scanOnce();
    assert.equal(posts, 260);
    now += 20_000;
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now }).scanOnce();
    assert.equal(posts, 260);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// 這台機器的防毒會在狀態檔剛寫完時短暫鎖住它，rename 回 EPERM；以前一次就讓整輪掃描中斷（上面那項測試偶發只送出 99～236 筆）。
test("a state file briefly locked by antivirus (EPERM on rename) does not abort the scan", async () => {
  const dir = setup({ executors: ["codex"] });
  const rename = fs.renameSync;
  try {
    let now = T0;
    const threads = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`th-${i}`, failed(`run:th-${i}:1`)]));
    let posts = 0;
    const fetchImpl = async () => {
      posts += 1;
      now += 1;
      return { ok: false, status: 503, text: async () => "" };
    };
    let calls = 0;
    let locked = 0;
    const lockedPaths = new Set();
    fs.renameSync = (from, to) => {
      calls += 1;
      // 每 3 次改名就有一次先被鎖住；同一個暫存檔重試時放行
      if (calls % 3 === 0 && !lockedPaths.has(from)) {
        lockedPaths.add(from);
        locked += 1;
        throw Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const r = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now }).scanOnce();
    fs.renameSync = rename;
    syncBuiltinESMExports();
    assert.ok(locked >= 10, `模擬的鎖定要真的發生（${locked} 次）`);
    assert.doesNotMatch(String(r.error), /EPERM/);
    assert.equal(posts, 40);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a fresh read that renames the thread to a review, or a snooze before hand-off, stops the relay", async () => {
  const dir = setup();
  try {
    const threads = { "th-1": { ...failed("run:th-1:5"), title: "審查改動", listOverride: failed("run:th-1:5") } };
    const posted = [];
    await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => T0 }).scanOnce();
    assert.equal(posted.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const dir2 = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir2, home: dir2, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    threads["th-1"] = { ...failed("run:th-1:5"), snoozed: true };
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(mon.getStatus().recentEvents[0].status, "resolved");
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("the in-flight limit ends a relay that still reads as failed, before any further hand-off", async () => {
  const dir = setup({ cfg: { maxInFlightMs: 45_000, verifyAfterMs: 60_000 } });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 46_000;
    await mon.scanOnce();
    assert.equal(mon.getStatus().inFlight, 0);
    now = T0 + 61_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an executor's time runs from the request, and limits are read after the thread read", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    // The first doorbell's answer takes 14 s: the hand-off still comes 180 s after the request.
    const fetchImpl = okFetch(posted, (url) => { if (/secret-codex/.test(url)) now += 14_000; });
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 180_001;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const dir2 = setup({ cfg: { maxFailureAgeMs: 180_100 } });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5", "ag_a", "2026-12-02T06:10:00Z") };
    const posted = [];
    let slowVerify = false;
    const onShow = (id, args) => {
      if (slowVerify && args.includes("0")) now += 5_000;
      return undefined;
    };
    const mon = createAutoRelayMonitor({ configDir: dir2, home: dir2, t3Runner: runner(threads, { onShow }), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 180_001;
    slowVerify = true;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir2, { recursive: true, force: true });
  }
});

test("adding an executor from the command line never undoes a switch made meanwhile", async () => {
  const dir = setup();
  try {
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner({}), fetchImpl: okFetch([]), nowFn: () => T0 });
    const child = spawn(process.execPath, [resolve("scripts/relay-executors.mjs"), "add", "extra", "Extra"], {
      env: { ...process.env, DESKCAT_CONFIG_DIR: dir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    // The command is waiting for its URL on stdin while the panel switches to manual.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(mon.setEnabled(false).rev, 1);
    child.stdin.end(HOOK("extra"));
    assert.equal((await exited)[0], 0);
    // The switch lives in its own file, which only the server writes: read it the way the server does.
    const st = mon.getStatus();
    assert.equal(st.enabled, false);
    assert.equal(st.rev, 1);
    assert.equal(readJson(dir, "auto-relay-switch.json").enabled, false);
    const cfg = readJson(dir, "auto-relay.json");
    assert.deepEqual(cfg.executors.map((e) => e.id), ["codex", "agy", "extra"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- third review round

test("an owner that finished while DeskCat checked on it is confirmed, not overtaken", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    // The owner's run ends just as DeskCat asks about it; the thread already runs on ag_b.
    const executorBusy = (id) => {
      if (id === "codex" && now >= T0 + 200_000) {
        threads["th-1"] = { status: "running", latestRunId: "run:th-1:6", providerInstanceId: "ag_b", updatedAt: "2026-12-02T06:13:20Z" };
      }
      return false;
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { executorBusy }), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(readQueue(dir).pending[0]?.executorId ?? "codex", "codex");
    now = T0 + 220_000;
    await mon.scanOnce();
    assert.equal(mon.getStatus().recentEvents[0].status, "relayed");
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a switch to manual during the last refusal leaves the failed run for auto mode", async () => {
  const dir = setup({ executors: ["codex"] });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    let posts = 0;
    let mon;
    const fetchImpl = async () => {
      posts += 1;
      if (posts === 1) {
        mon.setEnabled(false);
        return { ok: false, status: 503, text: async () => "" };
      }
      return { ok: true, status: 202, text: async () => "ok" };
    };
    mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    assert.equal(posts, 1);
    assert.equal(Object.keys(readState(dir).dispatched).length, 0);
    assert.equal(mon.getStatus().needsManual, 0);
    mon.setEnabled(true);
    now = T0 + 20_000;
    await mon.scanOnce();
    assert.equal(posts, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hand-off cancelled by the switch to manual leaves the event's target as it was", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    let mon;
    const executorBusy = (id) => {
      // The panel switches to manual while DeskCat checks on the owner.
      if (id === "codex" && now >= T0 + 200_000) mon.setEnabled(false);
      return false;
    };
    mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads, { executorBusy }), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    // By the hand-off another account is the better pick.
    writeFileSync(join(dir, "quota_v1.json"), JSON.stringify({ schemaVersion: 1, accounts: [mkAccount("ag_a", 0, 40), mkAccount("ag_b", 20, 20), mkAccount("ag_c", 95, 95)] }), "utf8");
    now = T0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    const ev = readState(dir).recentEvents[0];
    assert.deepEqual([ev.status, ev.executorId, ev.to], ["dispatched", "codex", "ag_b"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executors never see an event whose state write failed", async () => {
  const dir = setup({ executors: ["codex"] });
  const statePath = join(dir, "auto-relay-state.json");
  const rename = fs.renameSync;
  try {
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    let failedOnce = false;
    fs.renameSync = (from, to) => {
      if (to === statePath && !failedOnce) {
        failedOnce = true;
        throw new Error("simulated state rename failure");
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
    const r = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => T0 }).scanOnce();
    fs.renameSync = rename;
    syncBuiltinESMExports();
    assert.match(String(r.error), /simulated state rename failure/);
    assert.equal(posted.length, 0);
    assert.deepEqual(readQueue(dir).pending, []);
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an executor removed from the config mid-scan is never rung", async () => {
  const dir = setup();
  try {
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      if (/secret-codex/.test(url)) {
        const cfg = readJson(dir, "auto-relay.json");
        cfg.executors = cfg.executors.filter((e) => e.id !== "agy");
        writeFileSync(join(dir, "auto-relay.json"), JSON.stringify(cfg), "utf8");
        return { ok: false, status: 503, text: async () => "" };
      }
      return { ok: true, status: 202, text: async () => "ok" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => T0 });
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    assert.equal(readState(dir).recentEvents[0].reason, "doorbell_failed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the account a relay just landed on stays taken even after its event is trimmed away", async () => {
  const dir = setup();
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const posted = [];
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now });
    await mon.scanOnce();
    threads["th-1"] = { status: "running", latestRunId: "run:th-1:6", providerInstanceId: "ag_b", updatedAt: "2026-12-02T06:10:30Z" };
    now = T0 + 40_000;
    await mon.scanOnce();
    assert.equal(mon.getStatus().recentEvents[0].status, "relayed");
    // Newer events push the relayed one out of the list; the list itself still lags.
    const st = readState(dir);
    st.recentEvents = Array.from({ length: 25 }, (_, i) => ({ at: new Date(now).toISOString(), eventId: `x-${i}`, threadId: `x-${i}`, status: "resolved" }));
    writeFileSync(join(dir, "auto-relay-state.json"), JSON.stringify(st), "utf8");
    threads["th-1"].listOverride = failed("run:th-1:5");
    threads["th-2"] = failed("run:th-2:2", "ag_a", "2026-12-02T06:10:50Z");
    now = T0 + 60_000;
    const r = await createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch(posted), nowFn: () => now }).scanOnce();
    assert.equal(r.dispatched.length, 1);
    assert.equal(r.dispatched[0].to, "ag_c");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the first doorbells of a new event stop at the in-flight limit", async () => {
  const dir = setup({ executors: ["e1", "e2", "e3", "e4"], cfg: { maxInFlightMs: 35_000 } });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5", "ag_a", "2026-12-02T06:09:59Z") };
    const at = [];
    const fetchImpl = async () => {
      at.push(now - T0);
      now += 14_000;
      return { ok: false, status: 503, text: async () => "" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    assert.deepEqual(at, [0, 14_000, 28_000]);
    const ev = mon.getStatus().recentEvents[0];
    assert.deepEqual([ev.status, ev.reason], ["needs_manual", "too_old"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a relay past its limit is never published again, also when auto mode comes back or no project is left", async () => {
  const dir = setup({ cfg: { maxInFlightMs: 35_000 } });
  try {
    let now = T0;
    const threads = { "th-1": failed("run:th-1:5") };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner(threads), fetchImpl: okFetch([]), nowFn: () => now });
    await mon.scanOnce();
    mon.setEnabled(false);
    now = T0 + 60_000;
    mon.setEnabled(true);
    assert.deepEqual(readQueue(dir).pending, []);
    // With no project left, the scan stops early but still ends the relay.
    const cfg = readJson(dir, "auto-relay.json");
    cfg.projects = [];
    writeFileSync(join(dir, "auto-relay.json"), JSON.stringify(cfg), "utf8");
    const r = await mon.scanOnce();
    assert.equal(r.reason, "no_projects");
    const ev = mon.getStatus().recentEvents[0];
    assert.deepEqual([ev.status, ev.reason], ["needs_manual", "too_old"]);
    assert.deepEqual(readQueue(dir).pending, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a tool rewriting auto-relay.json never flips the switch", async () => {
  const dir = setup();
  try {
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner: runner({}), fetchImpl: okFetch([]), nowFn: () => T0 });
    assert.equal(mon.setEnabled(false).enabled, false);
    // A stale copy, read before the switch, written back afterwards.
    const stale = readJson(dir, "auto-relay.json");
    stale.enabled = true;
    stale.executors[0].threadId = "exec-codex-new";
    writeFileSync(join(dir, "auto-relay.json"), JSON.stringify(stale), "utf8");
    const st = mon.getStatus();
    assert.equal(st.enabled, false);
    assert.equal(st.executors[0].threadKnown, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
