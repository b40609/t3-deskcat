// 額度資料流的屬性測試：探測政策、過期重設、官方觀測合併、最後一次好資料的快取與退避、耗盡預測、
// 自動接力的結果分類。對應的修正：c822262（三條）、34429d5、aee49c4、01a7a54、e15919b（兩條）、
// 59b8c45、5421c0f、aeba710、07f0c00、ea07dad。其中快取與預測原本包在 server/index.mjs 裡，
// Node 這邊一支測試都沒有（Rust 有），這一輪原樣搬到 quota-cache.mjs／forecast.mjs 才測得到。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { INTERVALS, effectiveCredChanged, minIntervalFor, probeGate, t3DisabledInstanceIdsFrom } from "./probe-policy.mjs";
import { antigravityCachedView, historicalAntigravityQuota, statusLineObservation } from "./agy-observation.mjs";
import { ERROR_MAX_SECS, QuotaCache, RATELIMIT_BASE_SECS, RATELIMIT_MAX_SECS } from "./quota-cache.mjs";
import { LONG_MIN_ELAPSED, LONG_MIN_USED_PCT, RECENT_MIN_DROP_PCT, computeBurnRate, computeForecast, windowSecs } from "./forecast.mjs";
import { classifyRelayOutcome } from "./auto-relay.mjs";

const NOW = 1_800_000_000;
const DAY = 86_400;

// ---------------------------------------------------------------- 探測政策（c822262、e15919b）

const PROVIDERS = ["claude", "antigravity", "codex", "mystery"];
const REASONS = ["manual", "startup", "scheduled", "cred_changed", "activity_done", undefined];
const BOOLS = [true, false];

function* everyPolicyInput() {
  for (const provider of PROVIDERS)
    for (const reason of REASONS)
      for (const active of BOOLS)
        for (const credChanged of BOOLS)
          for (const resetPassed of BOOLS)
            for (const standaloneCli of BOOLS)
              for (const profileCli of BOOLS)
                for (const claudeMinIntervalSecs of [undefined, 0, 60, 1800])
                  yield { provider, reason, active, credChanged, resetPassed, standaloneCli, profileCli, claudeMinIntervalSecs };
}

test("窮舉（c822262）：Antigravity 的憑證檔變動永遠不算使用訊號，探測間隔不會因此歸零", () => {
  let cases = 0;
  for (const input of everyPolicyInput()) {
    cases += 1;
    const interval = minIntervalFor(input);
    assert.ok(Number.isInteger(interval) && interval >= 0, JSON.stringify(input));
    if (input.provider === "antigravity") {
      assert.equal(effectiveCredChanged("antigravity", input.credChanged), false);
      assert.equal(interval, minIntervalFor({ ...input, credChanged: false }), "憑證變動不該改變 Antigravity 的間隔");
      assert.ok(interval >= 45, "Antigravity 沒有任何情況可以連打");
    } else if (input.credChanged) {
      assert.equal(interval, 0, "Claude／Codex 憑證更新要馬上重探");
    }
  }
  assert.equal(cases, 4 * 6 * 2 ** 5 * 4);
  fc.assert(fc.property(fc.anything(), (cred) => assert.equal(effectiveCredChanged("antigravity", cred), false)), { numRuns: 200 });
});

test("窮舉（e15919b）：重設時間過了只會讓下一次探測更早，不會更晚；手動刷新不受它影響", () => {
  for (const input of everyPolicyInput()) {
    const passed = minIntervalFor({ ...input, resetPassed: true });
    const notYet = minIntervalFor({ ...input, resetPassed: false });
    assert.ok(passed <= notYet, JSON.stringify(input));
    if (input.reason === "manual") assert.equal(passed, notYet);
    // 使用者設的 Claude 最小間隔是下限，除非憑證剛換。
    if (input.provider === "claude" && input.claudeMinIntervalSecs && !input.credChanged) {
      assert.ok(passed >= input.claudeMinIntervalSecs);
    }
  }
  // 每一組設定的「重設已過」間隔都比平常在用時短。
  for (const cfg of Object.values(INTERVALS)) assert.ok(cfg.triggered < cfg.active && cfg.active < cfg.idle);
});

test("窮舉（c822262）：T3 的 Antigravity 帳號只有最近在用才探測；在 T3 停用的一律跳過；其他供應商不受這道閘影響", () => {
  for (const provider of PROVIDERS)
    for (const active of [true, false, undefined])
      for (const t3Disabled of [true, false, undefined])
        for (const standaloneCli of [true, false, undefined])
          for (const profileCli of [true, false, undefined]) {
            const gate = probeGate({ provider, active, t3Disabled, standaloneCli, profileCli });
            if (provider !== "antigravity") assert.equal(gate, "proceed");
            else if (t3Disabled) assert.equal(gate, "skip-t3-disabled");
            else if (standaloneCli || profileCli) assert.equal(gate, "proceed");
            else assert.equal(gate, active ? "proceed" : "skip-inactive");
          }
});

test("屬性（c822262）：T3 設定裡只有 enabled 剛好是 false 的實例算停用，其他寫法或壞掉的設定都不算", () => {
  const cfg = fc.oneof(
    fc.record({ enabled: fc.oneof(fc.constantFrom(false, true, 0, "", "false", null, undefined), fc.anything()) }, { requiredKeys: [] }),
    fc.anything(),
  );
  fc.assert(
    fc.property(fc.dictionary(fc.string({ maxLength: 8 }), cfg, { maxKeys: 8 }), fc.anything(), (instances, junk) => {
      const out = t3DisabledInstanceIdsFrom({ providerInstances: instances, other: junk });
      const expected = Object.keys(instances).filter((id) => {
        const c = instances[id];
        return c !== null && typeof c === "object" && c.enabled === false;
      });
      assert.deepEqual([...out].sort(), expected.sort());
      // 整份設定長得不對：沒有任何實例被當成停用。
      for (const broken of [junk, { providerInstances: typeof junk === "object" ? null : junk }]) {
        if (broken && typeof broken === "object" && broken.providerInstances && typeof broken.providerInstances === "object") continue;
        assert.equal(t3DisabledInstanceIdsFrom(broken).size, 0);
      }
    }),
    { numRuns: 500 },
  );
});

// ---------------------------------------------------------------- 過期重設與舊觀測（34429d5、aee49c4）

const winArb = fc.record({
  label: fc.constantFrom("5h", "Wk", "Argon Wk", "3P 5h"),
  remainingPercent: fc.integer({ min: 0, max: 100 }),
  resetAt: fc.oneof(fc.constant(null), fc.integer({ min: NOW - 2 * DAY, max: NOW + 2 * DAY }), fc.constantFrom(NOW, NOW - 1, NOW + 1)),
});
const agyQuotaArb = fc.record({
  id: fc.constant("ag:x"),
  provider: fc.constant("antigravity"),
  name: fc.constant("舊名"),
  status: fc.constantFrom("ok", "ok", "stale", "idle", "expired"),
  updatedAt: fc.oneof(fc.integer({ min: NOW - 3 * DAY, max: NOW }), fc.constantFrom(NOW - DAY, NOW - DAY - 1)),
  effectiveRemaining: fc.integer({ min: 0, max: 100 }),
  primaryWindows: fc.uniqueArray(winArb, { selector: (w) => w.label, maxLength: 3 }),
  extraWindows: fc.uniqueArray(winArb, { selector: (w) => w.label, maxLength: 2 }),
  error: fc.constant(null),
});

function assertRolledOver(before, after, now) {
  assert.equal(after.length, before.length);
  before.forEach((w, i) => {
    if (w.resetAt != null && w.resetAt <= now) {
      assert.deepEqual(after[i], { ...w, remainingPercent: 100, resetAt: null, unconfirmedFull: true }, "過期只顯示 100%，尚未確認補滿");
    } else {
      assert.deepEqual(after[i], w, "還沒到重設時間的視窗原封不動");
    }
  });
}

test("屬性（34429d5、aee49c4）：過了重設時間的視窗回到 100%；超過一天的觀測才標成歷史資料，重設本身不會", () => {
  fc.assert(
    fc.property(agyQuotaArb, (quota) => {
      const frozen = JSON.stringify(quota);
      const view = antigravityCachedView(quota, NOW);
      assert.equal(JSON.stringify(quota), frozen, "輸入被改動了");
      assertRolledOver(quota.primaryWindows, view.primaryWindows, NOW);
      assertRolledOver(quota.extraWindows, view.extraWindows, NOW);
      for (const w of [...view.primaryWindows, ...view.extraWindows]) assert.ok(w.resetAt == null || w.resetAt > NOW);

      const rolled = [...quota.primaryWindows, ...quota.extraWindows].some((w) => w.resetAt != null && w.resetAt <= NOW);
      if (rolled) {
        const basis = view.primaryWindows.length ? view.primaryWindows : view.extraWindows;
        const plain = basis.filter((w) => !w.label.includes(" "));
        assert.equal(view.effectiveRemaining, Math.min(...(plain.length ? plain : basis).map((w) => w.remainingPercent)));
      } else {
        assert.equal(view.effectiveRemaining, quota.effectiveRemaining);
      }
      const outdated = NOW - quota.updatedAt > DAY;
      assert.equal(view.status, quota.status === "ok" && outdated ? "stale" : quota.status);
      if (quota.status === "ok" && !outdated) assert.equal(view.error, null);
      assert.deepEqual(antigravityCachedView(view, NOW), view, "再套一次不會變");
    }),
    { numRuns: 500 },
  );
});

test("屬性（34429d5）：歷史額度一律標成舊資料、換上現在的帳號名稱，過期的重設同樣回到 100%；沒有任何視窗就不顯示", () => {
  fc.assert(
    fc.property(agyQuotaArb, (quota) => {
      const view = historicalAntigravityQuota(quota, "新名", NOW);
      if (!quota.primaryWindows.length && !quota.extraWindows.length) return assert.equal(view, null);
      assert.equal(view.status, "stale");
      assert.equal(view.name, "新名");
      assertRolledOver(quota.primaryWindows, view.primaryWindows, NOW);
      assertRolledOver(quota.extraWindows, view.extraWindows, NOW);
    }),
    { numRuns: 300 },
  );
  assert.equal(historicalAntigravityQuota(null, "x", NOW), null);
});

// ---------------------------------------------------------------- 官方觀測逐次合併（01a7a54、2464ae6）

const WINDOW_IDS = ["gemini-5h", "gemini-weekly", "gemini-argon-weekly", "3p-5h", "3p-weekly"];
const readingArb = fc.oneof(
  fc.record({ kind: fc.constant("number"), remaining_fraction: fc.double({ min: 0, max: 1, noNaN: true }), reset_time: fc.constantFrom(undefined, "2026-12-30T02:00:00Z", "garbage") }),
  fc.record({ kind: fc.constant("missing"), remaining_fraction: fc.constantFrom(undefined, null, "0.5", -0.1, 1.5, Number.NaN) }),
  fc.record({ kind: fc.constant("disabled"), remaining_fraction: fc.constantFrom(0.4, undefined), disabled: fc.constant(true) }),
);
const payloadArb = fc.dictionary(fc.constantFrom(...WINDOW_IDS, "unrelated-id", "gemini-monthly"), readingArb, { maxKeys: 6 });
const previousArb = fc.option(
  fc.record({
    checkedAt: fc.constantFrom("2026-12-01T00:00:00.000Z", "not a date"),
    windows: fc.uniqueArray(
      fc.record({ id: fc.constantFrom(...WINDOW_IDS), usedPercent: fc.oneof(fc.integer({ min: 0, max: 100 }), fc.constant(Number.NaN)), resetsAt: fc.constantFrom(undefined, "2026-12-05T00:00:00.000Z") }),
      { selector: (w) => w.id, maxLength: 5 },
    ),
  }),
  { nil: null },
);

test("屬性（01a7a54）：這次有數字的視窗用這次的；這次沒給數字的沿用上次；停用的與沒提到的不出現", () => {
  const now = new Date("2026-12-09T10:00:00.000Z");
  fc.assert(
    fc.property(payloadArb, previousArb, (quota, previous) => {
      const payload = { product: "antigravity", email: "Kai@Example.test ", quota: Object.fromEntries(Object.entries(quota).map(([id, r]) => [id, { ...r, kind: undefined }])) };
      const out = statusLineObservation(payload, "kai@example.test", now, previous);
      const known = Object.entries(quota).filter(([id]) => WINDOW_IDS.includes(id));
      const numeric = known.filter(([, r]) => r.kind === "number");
      const missing = known.filter(([, r]) => r.kind === "missing");
      if (!numeric.length && !missing.length) return assert.equal(out, null);

      const windows = new Map(out.usageLimits.windows.map((w) => [w.id, w]));
      assert.equal(windows.size, out.usageLimits.windows.length, "同一個視窗出現兩次");
      const prev = new Map((previous?.windows ?? []).map((w) => [w.id, w]));
      for (const [id, r] of numeric) {
        assert.equal(windows.get(id).usedPercent, 100 * (1 - r.remaining_fraction));
        assert.equal("resetsAt" in windows.get(id), r.reset_time === "2026-12-30T02:00:00Z");
      }
      const kept = missing.filter(([id]) => prev.has(id) && Number.isFinite(prev.get(id).usedPercent));
      for (const [id] of kept) assert.equal(windows.get(id).usedPercent, prev.get(id).usedPercent, "沒給數字的視窗要沿用上次的值");
      assert.equal(windows.size, numeric.length + kept.length, "多出了不該有的視窗");
      for (const w of windows.values()) assert.ok(w.usedPercent >= 0 && w.usedPercent <= 100);

      assert.equal(out.usageLimits.incomplete === true, missing.length > 0);
      // 這次完全沒有新數字、只是沿用舊值時，時間戳也要沿用，不能把舊資料裝成剛查到的。
      const reuseStamp = !numeric.length && kept.length > 0 && previous.checkedAt !== "not a date";
      assert.equal(out.usageLimits.checkedAt, reuseStamp ? previous.checkedAt : now.toISOString());
    }),
    { numRuns: 600 },
  );
});

test("屬性（2464ae6）：不是綁定的那個帳號、或不是 Antigravity 的回報，一律不採用", () => {
  const quota = { "gemini-5h": { remaining_fraction: 0.5 } };
  fc.assert(
    fc.property(fc.oneof(fc.string({ maxLength: 20 }), fc.anything()), fc.oneof(fc.constant("antigravity"), fc.string({ maxLength: 12 }), fc.anything()), (email, product) => {
      const matches = product === "antigravity" && typeof email === "string" && email.trim().toLowerCase() === "kai@example.test";
      const out = statusLineObservation({ product, email, quota }, "kai@example.test", new Date(NOW * 1000), null);
      assert.equal(out !== null, matches);
    }),
    { numRuns: 300 },
  );
});

// ---------------------------------------------------------------- 最後一次好資料的快取與退避

function newCache() {
  const writes = [];
  const cache = new QuotaCache({ path: "Z:/deskcat-test/does-not-exist/quota_cache.json", write: (path, doc) => writes.push(structuredClone(doc)) });
  return { cache, writes };
}
const okQuota = (id, provider, now, windows) => ({
  id,
  name: `名稱 ${id}`,
  provider,
  plan: null,
  status: "ok",
  effectiveRemaining: windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : 0,
  primaryWindows: windows,
  extraWindows: [],
  updatedAt: now,
  error: null,
});
const badQuota = (id, provider, now, status) => ({
  id, name: `名稱 ${id}`, provider, plan: null, status, effectiveRemaining: 0, primaryWindows: [], extraWindows: [], updatedAt: now,
  error: status === "cooldown" ? "HTTP 429" : status === "error" ? "連線失敗" : status === "expired" ? "授權過期，請重登" : "閒置",
});
const liveWindows = fc.uniqueArray(
  fc.record({ label: fc.constantFrom("5h", "Wk", "Wk Opus"), remainingPercent: fc.integer({ min: 1, max: 100 }), resetAt: fc.constant(null) }),
  { selector: (w) => w.label, minLength: 1, maxLength: 3 },
).map((ws) => ws.map((w) => ({ id: w.label, ...w })));
const eventArb = fc.record({
  type: fc.constantFrom("ok", "cooldown", "cooldown", "error", "error", "expired", "idle"),
  dt: fc.integer({ min: 0, max: 4000 }),
  retryAfter: fc.constantFrom(null, 0, 30, 600, 99_999),
  windows: liveWindows,
});

test("屬性（59b8c45＋生命週期）：429、連線失敗、閒置保留上次額度；憑證過期會清除 last_good 不偽造舊數字，退避有上限、成功就歸零", () => {
  fc.assert(
    fc.property(liveWindows, fc.array(eventArb, { minLength: 1, maxLength: 14 }), fc.constantFrom("claude", "codex"), (first, events, provider) => {
      const { cache } = newCache();
      let now = NOW;
      let good = okQuota("a", provider, now, first);
      let revoked = false;
      assert.deepEqual(cache.reconcile(good, null, now), provider === "codex" ? {...good,awaitingConfirmation:true} : good);
      let rateStrikes = 0;
      for (const ev of events) {
        now += ev.dt;
        if (ev.type === "ok") {
          good = okQuota("a", provider, now, ev.windows);
          revoked = false;
          const view = cache.reconcile(good, null, now);
          assert.deepEqual(view, provider === "codex" ? {...good,awaitingConfirmation:true} : good);
          assert.equal(cache.backoffRemaining("a", now), null, "成功之後不該還在退避");
          assert.equal(cache.mayFetch("a", now + 1, 1, false), true);
          rateStrikes = 0;
          continue;
        }
        const view = cache.reconcile(badQuota("a", provider, now, ev.type), ev.retryAfter, now);
        assert.ok(typeof view.error === "string" && view.error.length > 0, "要說明失敗原因");
        const br = cache.backoffRemaining("a", now);
        if (ev.type === "expired") {
          revoked = true;
          good = null;
          rateStrikes = 0;
          assert.equal(view.status, "expired");
          assert.deepEqual(view.primaryWindows, [], "憑證過期不可再沿用上次額度");
          assert.equal(view.effectiveRemaining, 0);
          assert.equal(cache.lastGoodUpdatedAt("a"), 0, "last_good 必須清除");
          assert.equal(br, null, "憑證過期不是退避");
          const skipped = cache.skipped("a", badQuota("a", provider, now, "error"), now);
          assert.equal(skipped.status, "expired");
          assert.deepEqual(skipped.primaryWindows, []);
        } else if (ev.type === "idle") {
          revoked = false;
          rateStrikes = 0;
          assert.equal(view.status, "idle");
          assert.equal(br, null);
          assert.deepEqual(view.primaryWindows, good ? good.primaryWindows : []);
        } else if (ev.type === "cooldown") {
          rateStrikes += 1;
          const floor = Math.min(RATELIMIT_MAX_SECS, RATELIMIT_BASE_SECS * 2 ** Math.min(6, rateStrikes - 1));
          assert.ok(br.isRateLimit && br.rem <= RATELIMIT_MAX_SECS);
          assert.ok(br.rem >= floor, `連續第 ${rateStrikes} 次 429 至少要等 ${floor} 秒，卻只等 ${br.rem} 秒`);
          if (ev.retryAfter > 0) assert.ok(br.rem >= Math.min(RATELIMIT_MAX_SECS, ev.retryAfter), "不能比伺服器要求的 Retry-After 早");
          assert.equal(cache.mayFetch("a", now, 0, true), false);
          assert.equal(cache.mayFetch("a", now + br.rem - 1, 0, true), false);
          assert.equal(cache.mayFetch("a", now + br.rem, 0, true), true);
          if (revoked) {
            assert.equal(view.status, "expired", "已知撤銷的帳號遇 429 不復活");
            assert.deepEqual(view.primaryWindows, []);
          } else {
            assert.equal(view.status, good ? "stale" : "cooldown");
            assert.deepEqual(view.primaryWindows, good ? good.primaryWindows : []);
          }
        } else {
          rateStrikes = 0;
          assert.ok(!br.isRateLimit && br.rem > 0 && br.rem <= ERROR_MAX_SECS);
          assert.equal(cache.mayFetch("a", now, 0, false), false);
          assert.equal(cache.mayFetch("a", now, 0, true), true, "一般連線失敗可以手動重試");
          if (revoked) {
            assert.equal(view.status, "expired", "已知撤銷的帳號遇暫時離線不復活");
            assert.deepEqual(view.primaryWindows, []);
          } else {
            assert.equal(view.status, good ? "stale" : "error");
            assert.deepEqual(view.primaryWindows, good ? good.primaryWindows : []);
          }
        }
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性（e15919b）：只是因為節流跳過這一輪時，上次是正常的帳號繼續顯示正常，不會變成過期警告", () => {
  fc.assert(
    fc.property(liveWindows, fc.integer({ min: 0, max: 3 * DAY }), fc.constantFrom("claude", "codex"), (windows, later, provider) => {
      const { cache } = newCache();
      const good = okQuota("a", provider, NOW, windows);
      cache.reconcile(good, null, NOW);
      const view = cache.skipped("a", { ...good, name: "改過的名稱", plan: "Max" }, NOW + later);
      assert.equal(view.status, "ok");
      assert.equal(view.error, null);
      assert.deepEqual(view.primaryWindows, good.primaryWindows);
      assert.equal(view.name, "改過的名稱");
      assert.equal(view.plan, "Max");
      assert.equal(view.updatedAt, NOW, "資料時間不能假裝成現在");
    }),
    { numRuns: 300 },
  );
});

test("屬性：過期快取可提早探測；Codex 保留原值等待 API，其餘照常滾動", () => {
  const win = fc.record({ label: fc.constantFrom("5h", "Wk"), remainingPercent: fc.integer({ min: 0, max: 100 }), resetAt: fc.oneof(fc.constant(null), fc.integer({ min: NOW + 1, max: NOW + 2 * DAY })) });
  fc.assert(
    fc.property(fc.uniqueArray(win, { selector: (w) => w.label, minLength: 1, maxLength: 2 }), fc.integer({ min: 0, max: 3 * DAY }), fc.constantFrom("claude", "codex"), (windows, later, provider) => {
      const { cache } = newCache();
      const good = okQuota("a", provider, NOW, windows.map((w) => ({ id: w.label, ...w })));
      cache.reconcile(good, null, NOW);
      const now = NOW + later;
      const view = cache.skipped("a", good, now);
      good.primaryWindows.forEach((w, i) => {
        const passed = provider !== "codex" && w.resetAt != null && w.resetAt <= now;
        assert.deepEqual(view.primaryWindows[i], passed ? { ...w, remainingPercent: 100, resetAt: null, unconfirmedFull: true } : w);
      });
      const expectPassed = good.primaryWindows.some((w) => w.remainingPercent < 100 && w.resetAt != null && w.resetAt <= now);
      assert.equal(cache.hasPassedReset("a", now), expectPassed);
      const base = { provider, reason: "scheduled", active: true, credChanged: false };
      assert.ok(minIntervalFor({ ...base, resetPassed: expectPassed }) <= minIntervalFor({ ...base, resetPassed: false }));
      assert.deepEqual(cache.last_good.a, good, "顯示用的換算不能改到快取裡的原始資料");
    }),
    { numRuns: 300 },
  );
  assert.equal(newCache().cache.hasPassedReset("nobody", NOW), false);
});

test("屬性（5421c0f）：同一個帳號在最小間隔內不會再連網；不同帳號各算各的", () => {
  fc.assert(
    fc.property(fc.integer({ min: 1, max: 3600 }), fc.integer({ min: 0, max: 7200 }), fc.boolean(), (minInterval, elapsed, allowRetryErrors) => {
      const { cache } = newCache();
      assert.equal(cache.mayFetch("a", NOW, minInterval, allowRetryErrors), true, "從沒查過的帳號可以查");
      cache.noteAttempt("a", NOW);
      assert.equal(cache.mayFetch("a", NOW + elapsed, minInterval, allowRetryErrors), elapsed >= minInterval);
      assert.equal(cache.mayFetch("b", NOW + elapsed, minInterval, allowRetryErrors), true);
    }),
    { numRuns: 300 },
  );
});

test("屬性：一個帳號不管發生什麼（429、失敗、過期、清除），都不影響另一個帳號顯示的內容", () => {
  const opArb = fc.oneof(eventArb.map((e) => ({ ...e, op: "event" })), fc.record({ op: fc.constantFrom("clearLastGood", "clearExpired", "noteAttempt"), dt: fc.integer({ min: 0, max: 600 }) }));
  fc.assert(
    fc.property(liveWindows, fc.array(opArb, { maxLength: 12 }), (windows, ops) => {
      const { cache } = newCache();
      const b = okQuota("b", "claude", NOW, windows);
      cache.reconcile(b, null, NOW);
      const seen = () => JSON.stringify([cache.skipped("b", b, NOW + 5), cache.backoffRemaining("b", NOW + 5), cache.mayFetch("b", NOW + 400, 300, false), cache.isKnownExpired("b")]);
      const before = seen();
      let now = NOW;
      for (const op of ops) {
        now += op.dt;
        if (op.op === "event") cache.reconcile(op.type === "ok" ? okQuota("a", "claude", now, op.windows) : badQuota("a", "claude", now, op.type), op.retryAfter, now);
        else if (op.op === "noteAttempt") cache.noteAttempt("a", now);
        else cache[op.op]("a");
        assert.equal(seen(), before);
      }
    }),
    { numRuns: 200 },
  );
});

test("屬性（aeba710）：清掉最後一次好資料之後，畫面只顯示現況，不再出現舊數字；有變動才寫檔", () => {
  fc.assert(
    fc.property(liveWindows, fc.constantFrom("idle", "expired", "error", "cooldown"), (windows, status) => {
      const { cache, writes } = newCache();
      cache.save();
      assert.equal(writes.length, 0, "沒變動不寫檔");
      cache.reconcile(okQuota("ag:x", "antigravity", NOW, windows), null, NOW);
      cache.save();
      cache.save();
      assert.equal(writes.length, 1);
      assert.deepEqual(writes[0].last_good["ag:x"].primaryWindows, windows);

      cache.clearLastGood("ag:x");
      assert.equal(cache.lastGoodUpdatedAt("ag:x"), 0);
      const fresh = badQuota("ag:x", "antigravity", NOW + 60, status);
      const view = cache.reconcile(fresh, null, NOW + 60);
      assert.deepEqual(view.primaryWindows, [], "舊數字又跑出來了");
      assert.deepEqual(cache.skipped("ag:x", fresh, NOW + 61).primaryWindows, []);
      cache.save();
      assert.equal(writes.length, 2);
      assert.ok(!("ag:x" in writes[1].last_good));
      cache.clearLastGood("ag:x");
      cache.clearLastGood("never-seen");
    }),
    { numRuns: 100 },
  );
});

// ---------------------------------------------------------------- 耗盡預測（07f0c00）

const fcWindow = fc.record({
  label: fc.constantFrom("5h", "Wk", "Mo", "Wk Opus", "3d", "12h", "???"),
  remainingPercent: fc.integer({ min: 0, max: 100 }),
  resetAt: fc.oneof(fc.constant(null), fc.integer({ min: NOW - 3600, max: NOW + 31 * DAY }), fc.integer({ min: NOW + 1, max: NOW + 5 * 3600 })),
});
const fcAccount = fc.record({
  id: fc.constant("claude:a"),
  provider: fc.constantFrom("claude", "codex", "antigravity"),
  status: fc.constantFrom("ok", "ok", "stale", "idle", "expired", "cooldown", "error"),
  primaryWindows: fc.uniqueArray(fcWindow, { selector: (w) => w.label, maxLength: 4 }),
});
/** 某個視窗的歷史樣本：[秒, 剩餘百分比]，時間遞增。 */
const seriesArb = fc
  .array(fc.tuple(fc.integer({ min: 1, max: 2400 }), fc.integer({ min: 0, max: 100 })), { maxLength: 12 })
  .map((steps) => {
    let t = NOW - 3 * 3600;
    return steps.map(([dt, v]) => [(t += dt), v]).filter(([ts]) => ts < NOW);
  });
const historyFor = (acc) =>
  fc.tuple(...acc.primaryWindows.map(() => fc.option(seriesArb, { nil: undefined }))).map((all) => ({
    samples: Object.fromEntries(acc.primaryWindows.map((w, i) => [`${acc.id}|${w.label}`, all[i]]).filter(([, s]) => s)),
  }));
const fcScenario = fcAccount.chain((acc) => fc.record({ acc: fc.constant(acc), history: historyFor(acc) }));

test("屬性（07f0c00）：有預測就一定是「重設之前會用完」；長週期視窗只在用了一段時間、用掉一定比例之後才預測", () => {
  fc.assert(
    fc.property(fcScenario, ({ acc, history }) => {
      const frozen = JSON.stringify([acc, history]);
      const f = computeForecast(acc, history, NOW);
      assert.equal(JSON.stringify([acc, history]), frozen, "輸入被改動了");
      const burn = computeBurnRate(acc, history, NOW);
      assert.ok(burn === null || (Number.isFinite(burn) && burn >= 0));
      const trusted = (acc.status === "ok" || acc.status === "stale") && !(acc.provider === "antigravity" && acc.status !== "ok");
      if (!trusted) return assert.deepEqual([f, burn], [null, null], "來源不可信時不預測");
      if (f === null) return;

      const w = acc.primaryWindows.find((x) => x.label === f.label);
      assert.ok(w && !w.label.includes(" "), "預測只看帳號層級的視窗，不看單一模型的");
      const len = windowSecs(w.label);
      assert.ok(len > 0 && w.remainingPercent > 0);
      assert.ok(Number.isInteger(f.exhaustAt) && f.exhaustAt >= NOW);
      assert.ok(f.ratePerHour >= 0 && Number.isFinite(f.ratePerHour));
      assert.equal(f.resetAt, w.resetAt ?? null);
      if (w.resetAt != null) assert.ok(w.resetAt > NOW && f.exhaustAt < w.resetAt, "重設之後才會用完就不該警告");
      else assert.ok(f.exhaustAt - NOW <= len);
      if (len >= 2 * DAY) {
        assert.ok(w.resetAt != null, "長週期視窗沒有重設時間就不預測");
        const elapsed = NOW - (w.resetAt - len);
        assert.ok(elapsed >= LONG_MIN_ELAPSED, `週期才過 ${elapsed} 秒就外推`);
        assert.ok(100 - w.remainingPercent >= LONG_MIN_USED_PCT, "用不到 15% 就外推");
      }
    }),
    { numRuns: 1000 },
  );
});

test("屬性（07f0c00）：一週的額度才用不到 15%，或這一週開始還不到 12 小時，都不預測耗盡", () => {
  const weekly = (elapsed, used) => ({
    id: "claude:a",
    provider: "claude",
    status: "ok",
    primaryWindows: [{ label: "Wk", remainingPercent: 100 - used, resetAt: NOW - elapsed + 7 * DAY }],
  });
  fc.assert(
    fc.property(fc.integer({ min: 0, max: 7 * DAY - 1 }), fc.integer({ min: 0, max: 99 }), (elapsed, used) => {
      const f = computeForecast(weekly(elapsed, used), { samples: {} }, NOW);
      if (used < LONG_MIN_USED_PCT || elapsed < LONG_MIN_ELAPSED) return assert.equal(f, null);
      // 門檻都過了：照這一週到目前為止的平均速度推，會在重設前用完才警告。
      // 程式先算速度再除、最後取整到秒，和這裡的算式在浮點數上可能差 1 秒，所以以 1 秒為容許誤差。
      const ideal = NOW + ((100 - used) * elapsed) / used;
      const resetAt = NOW - elapsed + 7 * DAY;
      if (f === null) return assert.ok(ideal >= resetAt - 1, `該警告卻沒警告：${ideal} < ${resetAt}`);
      assert.deepEqual([f.label, f.resetAt], ["Wk", resetAt]);
      assert.ok(Math.abs(f.exhaustAt - ideal) <= 1, `耗盡時間 ${f.exhaustAt} 和平均速度推出來的 ${ideal} 差超過 1 秒`);
      assert.ok(f.exhaustAt < resetAt, "重設前用不完就不該警告");
    }),
    { numRuns: 1000 },
  );
  // 剛過門檻的邊界：第 12 小時、剛好 15%。
  assert.equal(computeForecast(weekly(LONG_MIN_ELAPSED, 14), { samples: {} }, NOW), null);
  assert.equal(computeForecast(weekly(LONG_MIN_ELAPSED - 1, 15), { samples: {} }, NOW), null);
  assert.equal(computeForecast(weekly(LONG_MIN_ELAPSED, 15), { samples: {} }, NOW).exhaustAt, NOW + Math.round((85 * LONG_MIN_ELAPSED) / 15));
});

test("屬性（07f0c00）：長週期視窗的預測完全不看最近幾十分鐘的樣本（突然用很兇也不會被外推成整週）", () => {
  const longWin = fc.record({ label: fc.constantFrom("Wk", "Mo", "3d"), remainingPercent: fc.integer({ min: 1, max: 100 }), resetAt: fc.oneof(fc.constant(null), fc.integer({ min: NOW + 1, max: NOW + 31 * DAY })) });
  fc.assert(
    fc.property(fc.uniqueArray(longWin, { selector: (w) => w.label, minLength: 1, maxLength: 3 }), fc.array(seriesArb, { minLength: 3, maxLength: 3 }), (windows, series) => {
      const acc = { id: "codex:a", provider: "codex", status: "ok", primaryWindows: windows };
      const noisy = { samples: Object.fromEntries(windows.map((w, i) => [`${acc.id}|${w.label}`, series[i]])) };
      assert.deepEqual(computeForecast(acc, noisy, NOW), computeForecast(acc, { samples: {} }, NOW));
    }),
    { numRuns: 400 },
  );
});

test("屬性（07f0c00）：短視窗最近一段時間掉不到 3% 就不算在消耗，不預測耗盡", () => {
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 97 }),
      fc.array(fc.tuple(fc.integer({ min: 0, max: 80 * 60 }), fc.integer({ min: 0, max: RECENT_MIN_DROP_PCT - 1 })), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: NOW + 60, max: NOW + 5 * 3600 }),
      (current, raw, resetAt) => {
        // 樣本都在最近 90 分鐘內、最早一筆至少 15 分鐘前、數值只比現在高 0–2%，而且隨時間不增加。
        const times = [...new Set([15 * 60, ...raw.map(([ago]) => Math.max(15 * 60, ago))])].sort((a, b) => b - a);
        const extra = raw.map(([, d]) => d).sort((a, b) => b - a);
        const series = times.map((ago, i) => [NOW - ago, current + (extra[i] ?? 0)]);
        const acc = { id: "claude:a", provider: "claude", status: "ok", primaryWindows: [{ label: "5h", remainingPercent: current, resetAt }] };
        assert.equal(computeForecast(acc, { samples: { "claude:a|5h": series } }, NOW), null);
      },
    ),
    { numRuns: 400 },
  );
  // 對照：同樣的時間跨度掉了 30% 就要預測。
  const acc = { id: "claude:a", provider: "claude", status: "ok", primaryWindows: [{ label: "5h", remainingPercent: 20, resetAt: NOW + 4 * 3600 }] };
  const f = computeForecast(acc, { samples: { "claude:a|5h": [[NOW - 1800, 50]] } }, NOW);
  assert.equal(f.label, "5h");
  assert.equal(f.exhaustAt, NOW + 1200);
  assert.equal(f.ratePerHour, 60);
});

// ---------------------------------------------------------------- 自動接力結果分類（ea07dad）

const instance = fc.constantFrom("claude_a", "claude_b", "codex_main", undefined);
const threadArb = fc.record(
  {
    archived: fc.boolean(),
    settled: fc.boolean(),
    status: fc.constantFrom("failed", "running", "idle", undefined),
    latestRunId: fc.constantFrom("run-1", "run-2", "", undefined),
    providerInstanceId: instance,
  },
  { requiredKeys: [] },
);
const relayEventArb = fc.record(
  { from: instance, to: instance, triedTargets: fc.oneof(fc.constant(undefined), fc.array(instance, { maxLength: 2 })), failedRunId: fc.constantFrom("run-1", "run-2", undefined) },
  { requiredKeys: [] },
);

test("屬性（ea07dad）：接力結果一定是四種之一；封存或已結案就不再接力；只有落在目標帳號上才算接力成功或切換中", () => {
  fc.assert(
    fc.property(fc.oneof(threadArb, fc.constantFrom(null, undefined, "thread", 7)), relayEventArb, (thread, event) => {
      const out = classifyRelayOutcome(thread, event);
      assert.ok(["pending", "resolved", "relayed", "switching"].includes(out));
      if (!thread || typeof thread !== "object") return assert.equal(out, "pending", "讀不到對話時先等，不要亂動");
      if (thread.archived || thread.settled) return assert.equal(out, "resolved");
      const targets = new Set([event.to, ...(event.triedTargets ?? [])].filter(Boolean));
      const movedOn = Boolean(thread.latestRunId) && thread.latestRunId !== event.failedRunId;
      if (out === "relayed") assert.ok(movedOn && targets.has(thread.providerInstanceId));
      if (out === "switching") assert.ok(!movedOn && thread.status === "failed" && targets.has(thread.providerInstanceId) && thread.providerInstanceId !== event.from);
      if (out === "pending") assert.ok(!movedOn && thread.status === "failed", "還在等的只會是同一次失敗");
      if (movedOn) assert.ok(out === "relayed" || out === "resolved", "對話已經有新的一輪，就不是等待中");
      if (movedOn && !targets.has(thread.providerInstanceId)) assert.equal(out, "resolved", "不是接力目標的帳號在跑＝有人自己處理了");
    }),
    { numRuns: 1000 },
  );
});
