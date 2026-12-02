import assert from "node:assert/strict";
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

  // `ag:one` is now in 180s backoff.
  clock = 30_100;
  assert.deepEqual(
    refresher.shouldRefreshAccount({ accountId: "ag:one", activityTs: 30_050, lastObservedAt: 20_000, now: clock }),
    { due: false, why: "backoff" },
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
