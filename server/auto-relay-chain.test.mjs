import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  classifyRelayOutcome,
  createAutoRelayMonitor,
  normalizeExecutors,
  pickNextExecutor,
  RELAY_QUEUE_FILE,
} from "./auto-relay.mjs";

function mkAccount(iid, { f5 = 100, wk = 80 } = {}) {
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

test("normalizeExecutors keeps the configured order, rejects foreign URLs, dedupes and folds in the legacy webhookUrl", () => {
  const list = normalizeExecutors({
    webhookUrl: "https://relay.t3.codes/v1/hooks/env/legacy/tok",
    executors: [
      { id: "codex", label: "Codex", webhookUrl: "https://relay.t3.codes/v1/hooks/env/a/tok" },
      { id: "evil", webhookUrl: "https://example.com/v1/hooks/x" },
      { id: "codex", label: "dup id", webhookUrl: "https://relay.t3.codes/v1/hooks/env/b/tok" },
      { id: "same-url", webhookUrl: "https://relay.t3.codes/v1/hooks/env/a/tok" },
    ],
  });
  assert.deepEqual(list.map((e) => e.id), ["codex", "codex-2", "default"]);
  assert.equal(list[0].label, "Codex");
  assert.equal(list[2].label, "Webhook");
  assert.deepEqual(normalizeExecutors({ executors: "nope" }), []);
  assert.deepEqual(normalizeExecutors(null), []);
});

test("pickNextExecutor skips tried executors and moves recently failed ones to the back", () => {
  const exs = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const now = 10_000_000;
  assert.equal(pickNextExecutor(exs, [], {}, now).id, "a");
  assert.equal(pickNextExecutor(exs, ["a"], {}, now).id, "b");
  assert.equal(pickNextExecutor(exs, ["a", "b", "c"], {}, now), null);
  // a failed a minute ago: b goes first
  assert.equal(pickNextExecutor(exs, [], { a: { lastFailAt: now - 60_000, lastOkAt: 0 } }, now).id, "b");
  // a failed long ago (past the cooldown): back in order
  assert.equal(pickNextExecutor(exs, [], { a: { lastFailAt: now - 3_600_000, lastOkAt: 0 } }, now, 1_800_000).id, "a");
  // a failed, then succeeded again: back in order
  assert.equal(pickNextExecutor(exs, [], { a: { lastFailAt: now - 60_000, lastOkAt: now - 30_000 } }, now).id, "a");
  // every executor cooling down still leaves someone to try
  assert.equal(pickNextExecutor(exs, ["a"], { b: { lastFailAt: now - 1 }, c: { lastFailAt: now - 1 } }, now).id, "b");
});

test("classifyRelayOutcome reads relayed, resolved and pending from the thread", () => {
  const ev = { failedRunId: "run:x:3", to: "ag_b" };
  assert.equal(classifyRelayOutcome({ status: "failed", latestRunId: "run:x:3", providerInstanceId: "ag_a" }, ev), "pending");
  assert.equal(classifyRelayOutcome({ status: "running", latestRunId: "run:x:4", providerInstanceId: "ag_b" }, ev), "relayed");
  assert.equal(classifyRelayOutcome({ status: "running", latestRunId: "run:x:4", providerInstanceId: "ag_a" }, ev), "resolved");
  assert.equal(classifyRelayOutcome({ status: "failed", latestRunId: "run:x:3", archived: true }, ev), "resolved");
  assert.equal(classifyRelayOutcome(null, ev), "pending");
});

function chainFixture(dir, { executors, threadState }) {
  writeFileSync(join(dir, "auto-relay.json"), JSON.stringify({
    enabled: true,
    maxFailureAgeMs: 900000,
    verifyAfterMs: 180000,
    // Each executor's own thread: idle in these fixtures, so a silent executor can be handed on.
    executors: executors.map((ex) => ({ threadId: `exec-${ex.id}`, ...ex })),
    allowedInstances: ["ag_a", "ag_b", "ag_c"],
    projects: ["C:\\dev\\ProjA"],
  }), "utf8");
  writeFileSync(join(dir, "quota_v1.json"), JSON.stringify({
    schemaVersion: 1,
    accounts: [
      mkAccount("ag_a", { f5: 0, wk: 40 }),
      mkAccount("ag_b", { f5: 100, wk: 80 }),
      mkAccount("ag_c", { f5: 90, wk: 70 }),
    ],
  }), "utf8");
  return async (args) => {
    if (args[0] === "thread" && args[1] === "list") {
      return [{
        threadId: "th-1",
        projectId: "proj-a",
        title: "一般開發任務",
        status: threadState.status,
        latestRunId: threadState.latestRunId,
        providerInstanceId: threadState.providerInstanceId,
        model: "gemini-4-neon",
        parentThreadId: null,
        archived: false,
        settled: false,
        snoozed: false,
        pendingRequestCount: 0,
        pendingBackgroundTasks: [],
        updatedAt: threadState.updatedAt,
      }];
    }
    if (args[0] === "thread" && args[1] === "show" && String(args[args.length - 1]).startsWith("exec-")) {
      return { thread: { threadId: args[args.length - 1], status: "completed", activeRunId: null }, messages: [], error: null };
    }
    if (args[0] === "thread" && args[1] === "show") {
      return {
        thread: { threadId: "th-1", ...threadState },
        messages: [{ role: "user", text: "請實作功能" }],
        error: threadState.status === "failed" ? "Individual quota reached. Resets in 2h." : null,
      };
    }
    throw new Error(`unexpected args: ${args.join(" ")}`);
  };
}

test("executor chain: a silent executor is replaced by the next one, and the relay is confirmed from the thread", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-chain-"));
  try {
    const t0 = Date.parse("2026-12-02T06:10:00Z");
    let now = t0;
    const threadState = { status: "failed", latestRunId: "run:th-1:5", providerInstanceId: "ag_a", updatedAt: "2026-12-02T06:09:00Z" };
    const t3Runner = chainFixture(dir, {
      threadState,
      executors: [
        { id: "codex", label: "Codex", webhookUrl: "https://relay.t3.codes/v1/hooks/env/codex/secret-codex" },
        { id: "agy", label: "Antigravity", webhookUrl: "https://relay.t3.codes/v1/hooks/env/agy/secret-agy" },
      ],
    });
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, text: async () => "ok" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner, fetchImpl, nowFn: () => now });

    const r1 = await mon.scanOnce();
    assert.equal(r1.dispatched.length, 1);
    assert.equal(posted.length, 1);
    assert.match(posted[0].url, /secret-codex/);
    assert.equal(posted[0].body.attempt, 1);
    assert.deepEqual(Object.keys(posted[0].body).sort(), ["action", "attempt", "detectedAt", "eventId"]);
    assert.equal(r1.dispatched[0].to, "ag_b");
    assert.equal(r1.dispatched[0].executorId, "codex");
    // Executors read a ready-made queue: only the waiting relay, no timestamps to filter.
    let queue = JSON.parse(readFileSync(join(dir, RELAY_QUEUE_FILE), "utf8"));
    assert.deepEqual(queue.pending.map((e) => [e.threadId, e.failedRunId, e.from, e.to]), [["th-1", "run:th-1:5", "ag_a", "ag_b"]]);

    // Before verifyAfterMs nothing else happens.
    now = t0 + 60_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);

    // The Codex executor never switched the thread: DeskCat rings the Antigravity executor.
    now = t0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.match(posted[1].url, /secret-agy/);
    assert.equal(posted[1].body.attempt, 2);
    let st = mon.getStatus();
    assert.equal(st.inFlight, 1);
    assert.equal(st.executors.find((e) => e.id === "codex").fails, 1);
    assert.equal(st.executors.find((e) => e.id === "codex").coolingDown, true);

    // The second executor moved the thread to ag_b: confirmed as relayed.
    threadState.status = "running";
    threadState.latestRunId = "run:th-1:6";
    threadState.providerInstanceId = "ag_b";
    now = t0 + 400_000;
    await mon.scanOnce();
    assert.equal(posted.length, 2);
    st = mon.getStatus();
    assert.equal(st.inFlight, 0);
    assert.equal(st.recentEvents[0].status, "relayed");
    assert.equal(st.recentEvents[0].resolvedInstance, "ag_b");
    assert.deepEqual(st.recentEvents[0].attempts.map((a) => a.executorId), ["codex", "agy"]);
    assert.equal(st.executors.find((e) => e.id === "agy").fails, 0);
    assert.ok(st.executors.find((e) => e.id === "agy").lastOkAt);
    queue = JSON.parse(readFileSync(join(dir, RELAY_QUEUE_FILE), "utf8"));
    assert.deepEqual(queue.pending, []);
    // Status never carries a hook secret.
    assert.equal(/secret-(codex|agy)/.test(JSON.stringify(st)), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executor chain: a refused doorbell falls through to the next executor at once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-refused-"));
  try {
    const now = Date.parse("2026-12-02T06:10:00Z");
    const threadState = { status: "failed", latestRunId: "run:th-1:5", providerInstanceId: "ag_a", updatedAt: "2026-12-02T06:09:00Z" };
    const t3Runner = chainFixture(dir, {
      threadState,
      executors: [
        { id: "codex", webhookUrl: "https://relay.t3.codes/v1/hooks/env/codex/secret-codex" },
        { id: "agy", webhookUrl: "https://relay.t3.codes/v1/hooks/env/agy/secret-agy" },
      ],
    });
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      if (/secret-codex/.test(url)) return { ok: false, status: 503, text: async () => "offline" };
      return { ok: true, status: 202, text: async () => "ok" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner, fetchImpl, nowFn: () => now });
    const r1 = await mon.scanOnce();
    assert.equal(posted.length, 2);
    assert.equal(r1.dispatched.length, 1);
    assert.equal(r1.dispatched[0].executorId, "agy");
    assert.equal(r1.error, null);
    const st = mon.getStatus();
    assert.equal(st.executors.find((e) => e.id === "codex").fails, 1);
    assert.match(st.recentEvents[0].attempts[0].error, /HTTP 503/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executor chain: with every executor tried and the thread still failed, the event waits for a person", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-manual-"));
  try {
    const t0 = Date.parse("2026-12-02T06:10:00Z");
    let now = t0;
    const threadState = { status: "failed", latestRunId: "run:th-1:5", providerInstanceId: "ag_a", updatedAt: "2026-12-02T06:09:00Z" };
    const t3Runner = chainFixture(dir, {
      threadState,
      executors: [{ id: "only", webhookUrl: "https://relay.t3.codes/v1/hooks/env/only/secret-only" }],
    });
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, text: async () => "ok" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner, fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    now = t0 + 200_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
    const st = mon.getStatus();
    assert.equal(st.inFlight, 0);
    assert.equal(st.needsManual, 1);
    assert.equal(st.recentEvents[0].status, "needs_manual");
    assert.equal(st.recentEvents[0].reason, "executors_exhausted");
    // The same failed run is never dispatched again.
    now = t0 + 260_000;
    await mon.scanOnce();
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("executor chain: a relay that already went through is confirmed early, without waiting for verifyAfterMs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-early-"));
  try {
    const t0 = Date.parse("2026-12-02T06:10:00Z");
    let now = t0;
    const threadState = { status: "failed", latestRunId: "run:th-1:5", providerInstanceId: "ag_a", updatedAt: "2026-12-02T06:09:00Z" };
    const t3Runner = chainFixture(dir, {
      threadState,
      executors: [
        { id: "codex", webhookUrl: "https://relay.t3.codes/v1/hooks/env/codex/secret-codex" },
        { id: "agy", webhookUrl: "https://relay.t3.codes/v1/hooks/env/agy/secret-agy" },
      ],
    });
    const posted = [];
    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, text: async () => "ok" };
    };
    const mon = createAutoRelayMonitor({ configDir: dir, home: dir, t3Runner, fetchImpl, nowFn: () => now });
    await mon.scanOnce();
    // 10 s later nothing is checked yet.
    now = t0 + 10_000;
    await mon.scanOnce();
    assert.equal(mon.getStatus().inFlight, 1);
    // The executor switched the thread: confirmed at the next tick after 30 s.
    threadState.status = "completed";
    threadState.latestRunId = "run:th-1:6";
    threadState.providerInstanceId = "ag_b";
    now = t0 + 40_000;
    await mon.scanOnce();
    const st = mon.getStatus();
    assert.equal(st.inFlight, 0);
    assert.equal(st.recentEvents[0].status, "relayed");
    assert.ok(st.executors.find((e) => e.id === "codex").lastOkAt);
    assert.equal(posted.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
