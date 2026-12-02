// Regression tests for the cross-vendor review of the executor chain (secret leaks, duplicate
// doorbells, ownership hand-off, target reservations, stuck verification, queue healing,
// stale threads, deadline timing and the manual switch).
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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

function setup({ executors = ["codex", "agy"], cfg = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-hard-"));
  writeFileSync(join(dir, "auto-relay.json"), JSON.stringify({
    enabled: true,
    maxFailureAgeMs: 900000,
    verifyAfterMs: 180000,
    executors: executors.map((id) => ({ id, label: id, webhookUrl: HOOK(id) })),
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
