import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  AgyActivityRefresher,
  DEFAULT_AGY_ACTIVE_REFRESH_SECS,
  normalizeAgyActiveRefreshSecs,
} from "./agy-activity-refresh.mjs";

test("normalizeAgyActiveRefreshSecs handles default, disable (0), clamping, and invalid input", () => {
  assert.equal(normalizeAgyActiveRefreshSecs(undefined), DEFAULT_AGY_ACTIVE_REFRESH_SECS);
  assert.equal(normalizeAgyActiveRefreshSecs(null), 180);
  assert.equal(normalizeAgyActiveRefreshSecs(""), 180);
  assert.equal(normalizeAgyActiveRefreshSecs("abc"), 180);
  assert.equal(normalizeAgyActiveRefreshSecs(-10), 180);
  assert.equal(normalizeAgyActiveRefreshSecs(0), 0);
  assert.equal(normalizeAgyActiveRefreshSecs("0"), 0);
  assert.equal(normalizeAgyActiveRefreshSecs(15), 60);
  assert.equal(normalizeAgyActiveRefreshSecs(180), 180);
  assert.equal(normalizeAgyActiveRefreshSecs(300), 300);
  assert.equal(normalizeAgyActiveRefreshSecs(99999), 3600);
});

test("idle accounts and accounts covered by fresh T3 cache are never probed", () => {
  const now = 10_000;
  const refresher = new AgyActivityRefresher({ now: () => now });

  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:a", activityTs: 0, lastObservedAt: 0, now }),
    { due: false, why: "no_activity" },
  );
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:a", activityTs: 9000, lastObservedAt: 9000, now }),
    { due: false, why: "no_new_activity" },
  );
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:a", activityTs: 9000, lastObservedAt: 9500, now }),
    { due: false, why: "no_new_activity" },
  );
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:a", activityTs: 9800, lastObservedAt: 9000, t3CacheUpdatedAt: 9800, now }),
    { due: false, why: "t3_cache_fresh" },
  );
  // Even manual smart refresh skips idle accounts.
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:a", activityTs: 9000, lastObservedAt: 9500, reason: "manual", now }),
    { due: false, why: "no_new_activity" },
  );
});

test("active account probes immediately first time, respects configurable interval, then does one idle settle probe", async () => {
  let clock = 10_000;
  const obs = new Map([["ag:kai", 9000]]);
  let activityTs = 9990;
  const probed = [];

  const refresher = new AgyActivityRefresher({
    now: () => clock,
    sleep: async () => {},
    jitterRangeMs: [0, 0],
  });

  const getCandidates = () => [
    { acc: { id: "ag:kai", name: "Kai" }, activityTs, lastObservedAt: obs.get("ag:kai") ?? 0, t3CacheUpdatedAt: 0 },
  ];
  const probe = async (acc) => {
    probed.push({ id: acc.id, at: clock });
    obs.set(acc.id, clock);
    return { ok: true };
  };

  // 1. First new activity: probes immediately.
  let res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 180 });
  assert.deepEqual(res.updated, ["ag:kai"]);
  assert.equal(probed.length, 1);

  // 2. User keeps chatting at t=10030; at t=10060 (only 60s since last probe, still active) -> throttled.
  activityTs = 10_030;
  clock = 10_060;
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 180 });
  assert.deepEqual(res.updated, []);

  // 3. User stops at t=10030; at t=10090 (60s idle since activity AND 90s since last probe) -> settle probe fires!
  clock = 10_090;
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 180 });
  assert.deepEqual(res.updated, ["ag:kai"]);
  assert.equal(probed.length, 2);

  // 4. After settle probe, no more activity -> stays completely silent forever.
  clock = 15_000;
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 180 });
  assert.deepEqual(res.updated, []);
  assert.equal(probed.length, 2);

  // 5. Continuous activity while user adjusts interval to 300s -> waits 300s between probes.
  activityTs = 15_100;
  clock = 15_100;
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 300 });
  assert.deepEqual(res.updated, ["ag:kai"]); // elapsedSinceAttempt = 5010 >= 300

  activityTs = 15_340;
  clock = 15_350; // only 250s since last attempt, still active (10s since activity)
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 300 });
  assert.deepEqual(res.updated, []);

  activityTs = 15_395;
  clock = 15_400; // 300s reached -> fires!
  res = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 300 });
  assert.deepEqual(res.updated, ["ag:kai"]);
});

test("intervalSecs=0 disables scheduled probes, while manual smart refresh still probes only active accounts with 60s cooldown", async () => {
  let clock = 20_000;
  const obs = new Map([["ag:active", 19_000], ["ag:idle", 19_500]]);
  const acts = new Map([["ag:active", 19_990], ["ag:idle", 18_000]]);
  const probed = [];

  const refresher = new AgyActivityRefresher({
    now: () => clock,
    sleep: async () => {},
    jitterRangeMs: [0, 0],
  });
  const getCandidates = () => [
    { acc: { id: "ag:active", name: "Active" }, activityTs: acts.get("ag:active"), lastObservedAt: obs.get("ag:active"), t3CacheUpdatedAt: 0 },
    { acc: { id: "ag:idle", name: "Idle" }, activityTs: acts.get("ag:idle"), lastObservedAt: obs.get("ag:idle"), t3CacheUpdatedAt: 0 },
  ];
  const probe = async (acc) => {
    probed.push(acc.id);
    obs.set(acc.id, clock);
    return { ok: true };
  };

  // Disabled scheduled mode -> 0 probes.
  const sched = await refresher.runBatch(getCandidates, probe, { reason: "scheduled", intervalSecs: 0 });
  assert.deepEqual(sched.updated, []);
  assert.deepEqual(probed, []);

  // Manual smart refresh -> only active account probed, idle skipped.
  const man1 = await refresher.runBatch(getCandidates, probe, { reason: "manual", intervalSecs: 0 });
  assert.deepEqual(man1.updated, ["ag:active"]);
  assert.deepEqual(probed, ["ag:active"]);

  // New activity 20s later -> manual smart refresh still respects 60s cooldown.
  acts.set("ag:active", 20_020);
  clock = 20_030;
  const man2 = await refresher.runBatch(getCandidates, probe, { reason: "manual", intervalSecs: 0 });
  assert.deepEqual(man2.updated, []);

  // After 60s cooldown -> manual smart refresh probes again.
  clock = 20_065;
  const man3 = await refresher.runBatch(getCandidates, probe, { reason: "manual", intervalSecs: 0 });
  assert.deepEqual(man3.updated, ["ag:active"]);
});

test("batch serializes probes with jitter and circuit-breaks on 429 cooldown", async () => {
  let clock = 30_000;
  const sleeps = [];
  const order = [];
  let concurrent = 0;
  let maxConcurrent = 0;

  const refresher = new AgyActivityRefresher({
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); },
    random: () => 0.5,
    jitterRangeMs: [2000, 3000],
  });

  const candidates = [
    { acc: { id: "ag:one", name: "One" }, activityTs: 29_950, lastObservedAt: 20_000, t3CacheUpdatedAt: 0 },
    { acc: { id: "ag:two", name: "Two" }, activityTs: 29_990, lastObservedAt: 20_000, t3CacheUpdatedAt: 0 },
    { acc: { id: "ag:three", name: "Three" }, activityTs: 29_900, lastObservedAt: 20_000, t3CacheUpdatedAt: 0 },
  ];

  // Prioritize most recently active first: two -> one -> three.
  // When `one` returns cooldown (429), `three` must be skipped (circuit-break).
  const res = await refresher.runBatch(
    () => candidates,
    async (acc) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      order.push(acc.id);
      await Promise.resolve();
      concurrent -= 1;
      if (acc.id === "ag:one") return { ok: false, status: "cooldown", error: "HTTP 429" };
      return { ok: true };
    },
    { reason: "scheduled", intervalSecs: 180 },
  );

  assert.equal(maxConcurrent, 1);
  assert.deepEqual(order, ["ag:two", "ag:one"]);
  assert.deepEqual(sleeps, [2500]);
  assert.deepEqual(res.updated, ["ag:two"]);
  assert.equal(res.circuitBroken, true);

  // `ag:one` is now in 180s 429 rate-limit backoff for scheduled, manual smart refresh, AND single manual.
  clock = 30_061;
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:one", activityTs: 30_050, lastObservedAt: 20_000, now: clock }),
    { due: false, why: "ratelimit_backoff" },
  );
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:one", activityTs: 30_050, lastObservedAt: 20_000, reason: "manual", now: clock }),
    { due: false, why: "ratelimit_backoff" },
  );
  await assert.rejects(
    () => refresher.runSingleManual("ag:one", async () => ({ ok: true })),
    (err) => err.code === 429 && err.retryAfterSecs === 119,
  );
  clock = 30_181;
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:one", activityTs: 30_050, lastObservedAt: 20_000, now: clock }),
    { due: true, why: "active_interval" },
  );
});

test("single manual probe blocks concurrent batch/manual runs with 409 and honors 60s cooldown", async () => {
  let clock = 40_000;
  const refresher = new AgyActivityRefresher({ now: () => clock });

  let release;
  const gate = new Promise((r) => { release = r; });

  const first = refresher.runSingleManual("ag:kai", async () => {
    await gate;
    return { ok: true };
  });

  await assert.rejects(
    () => refresher.runSingleManual("ag:lk519", async () => ({ ok: true })),
    (err) => err.code === 409,
  );
  // Scheduled batch also skips cleanly while manual probe is in flight.
  const skipped = await refresher.runBatch(
    () => [{ acc: { id: "ag:lk519", name: "lk" }, activityTs: 39_999, lastObservedAt: 0, t3CacheUpdatedAt: 0 }],
    async () => ({ ok: true }),
    { reason: "scheduled", intervalSecs: 180 },
  );
  assert.equal(skipped.skippedBusy, true);

  release();
  await first;

  // Same account within 60s cooldown -> 409.
  clock = 40_030;
  await assert.rejects(
    () => refresher.runSingleManual("ag:kai", async () => ({ ok: true })),
    (err) => err.code === 409,
  );

  // After 60s -> allowed again.
  clock = 40_060;
  const again = await refresher.runSingleManual("ag:kai", async () => ({ ok: true }));
  assert.equal(again.ok, true);
});

test("manual smart batch waits behind an in-flight single manual probe without overlapping or duplicating", async () => {
  let clock = 50_000;
  const obs = new Map([["ag:kai", 40_000], ["ag:lk519", 40_000]]);
  let active = 0;
  let maxActive = 0;
  const order = [];

  const refresher = new AgyActivityRefresher({
    now: () => clock,
    sleep: async () => {},
    jitterRangeMs: [0, 0],
  });

  let releaseSingle;
  const singleGate = new Promise((r) => { releaseSingle = r; });

  const single = refresher.runSingleManual("ag:kai", async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("single:ag:kai:start");
    await singleGate;
    obs.set("ag:kai", clock);
    order.push("single:ag:kai:end");
    active -= 1;
    return { ok: true };
  });

  const getCandidates = () => [
    { acc: { id: "ag:kai", name: "Kai" }, activityTs: 49_990, lastObservedAt: obs.get("ag:kai"), t3CacheUpdatedAt: 0 },
    { acc: { id: "ag:lk519", name: "lk" }, activityTs: 49_980, lastObservedAt: obs.get("ag:lk519"), t3CacheUpdatedAt: 0 },
  ];

  // Trigger manual smart refresh while single manual probe is still running.
  const batchPromise = refresher.runBatch(
    getCandidates,
    async (acc) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      order.push(`batch:${acc.id}`);
      obs.set(acc.id, clock);
      await Promise.resolve();
      active -= 1;
      return { ok: true };
    },
    { reason: "manual", intervalSecs: 180 },
  );

  // Let microtasks flush; batch must not start yet.
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(order, ["single:ag:kai:start"]);
  assert.equal(refresher.isBusy("ag:kai"), true);

  releaseSingle();
  const [singleRes, batchRes] = await Promise.all([single, batchPromise]);
  assert.equal(singleRes.ok, true);
  assert.equal(maxActive, 1);
  // `ag:kai` was already refreshed by the single probe, so batch only probes `ag:lk519`.
  assert.deepEqual(batchRes.updated, ["ag:lk519"]);
  assert.deepEqual(order, ["single:ag:kai:start", "single:ag:kai:end", "batch:ag:lk519"]);
  assert.equal(refresher.isBusy(), false);
});

test("failing idle account caps scheduled retries and persists settled/429 state across restarts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-agy-state-"));
  const statePath = join(dir, "agy-activity-state.json");
  try {
    let clock = 1000;
    let errorSpawns = 0;
    let expiredSpawns = 0;

    const refresher = new AgyActivityRefresher({
      now: () => clock,
      sleep: async () => {},
      jitterRangeMs: [0, 0],
      statePath,
    });

    const candidates = [
      { acc: { id: "ag:err", name: "Err" }, activityTs: 1000, lastObservedAt: 0, t3CacheUpdatedAt: 0 },
      { acc: { id: "ag:exp", name: "Exp" }, activityTs: 1000, lastObservedAt: 0, t3CacheUpdatedAt: 0 },
    ];

    // Simulate 24 hours of 30s ticks with no new activity.
    for (let t = 1000; t <= 1000 + 86_400; t += 30) {
      clock = t;
      await refresher.runBatch(
        () => candidates,
        async (acc) => {
          if (acc.id === "ag:err") {
            errorSpawns += 1;
            return { ok: false, status: "error", error: "network timeout" };
          }
          expiredSpawns += 1;
          return { ok: false, status: "expired", error: "signed out" };
        },
        { reason: "scheduled", intervalSecs: 180 },
      );
    }

    assert.equal(errorSpawns, 2, "transient failure on idle account must settle after 2 attempts");
    assert.equal(expiredSpawns, 1, "expired account must stop after 1 attempt");

    // Simulate a server restart with a fresh AgyActivityRefresher reading the persisted statePath.
    const restarted = new AgyActivityRefresher({
      now: () => clock,
      sleep: async () => {},
      jitterRangeMs: [0, 0],
      statePath,
    });

    let postRestartSpawns = 0;
    clock += 30;
    await restarted.runBatch(
      () => candidates,
      async () => {
        postRestartSpawns += 1;
        return { ok: false, status: "error" };
      },
      { reason: "scheduled", intervalSecs: 180 },
    );
    assert.equal(postRestartSpawns, 0, "restarted refresher must stay silent for already-settled idle accounts");

    // New conversation activity on ag:err re-enables probing for the new activityTs.
    candidates[0].activityTs = clock;
    await restarted.runBatch(
      () => candidates,
      async (acc) => {
        postRestartSpawns += 1;
        assert.equal(acc.id, "ag:err");
        return { ok: false, status: "cooldown", error: "HTTP 429" };
      },
      { reason: "scheduled", intervalSecs: 180 },
    );
    assert.equal(postRestartSpawns, 1);

    // Another restart 61s later must STILL enforce the persisted 429 backoff on manual & single paths.
    clock += 61;
    const restarted2 = new AgyActivityRefresher({
      now: () => clock,
      sleep: async () => {},
      jitterRangeMs: [0, 0],
      statePath,
    });
    assert.deepEqual(
      restarted2.shouldRefreshAccount({
        accountId: "ag:err",
        activityTs: clock,
        lastObservedAt: 0,
        reason: "manual",
        now: clock,
      }),
      { due: false, why: "ratelimit_backoff" },
    );
    await assert.rejects(
      () => restarted2.runSingleManual("ag:err", async () => ({ ok: true })),
      (err) => err.code === 429,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
