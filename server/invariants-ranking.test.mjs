// 推薦排序與面板排序的屬性測試。對應的修正：fac91a8（名稱比較和 Rust `str::cmp` 同序）、
// 6f9fa76 P2-5／P2-6（只有本機統計的帳號不算用盡；各處共用同一套選擇）、342182e（分層順序）、
// 07f0c00（快重設優先）。另外把盤點表列的隱含規則寫成可執行的：推薦不重複、不改輸入、
// 結果不受輸入順序影響、比較函式是合法的全序。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  ACCOUNT_HEALTH_TIER,
  accountHealthTier,
  classifyAccountHealth,
  isBrokenAccount,
  isLocalUsageOnly,
  isUsableAccount,
  orderAccounts,
  riskKey,
} from "../shared/account-health.mjs";
import {
  LOCAL_ONLY_TAG,
  PROVIDER_ORDER,
  STRATEGIES,
  compareMostLeft,
  compareResetStrategy,
  describePick,
  evalResetWindow,
  normalizeStrategy,
  prepareRankableAccounts,
  rankPool,
  selectHudPicks,
  selectRankedPicks,
} from "../shared/ranking.mjs";

const NOW = 1_800_000_000;

// ---------------------------------------------------------------- generators

const windowArb = fc.record({
  label: fc.constantFrom("5h", "Wk", "Mo", "Wk Opus", "5h Sonnet", "3d", "12h"),
  remainingPercent: fc.integer({ min: 0, max: 100 }),
  // 多放一些「快到了」的重設時間，才踩得到 30 分、90 分、48 小時這幾條界線。
  resetAt: fc.oneof(
    fc.constant(null),
    fc.integer({ min: NOW - 3600, max: NOW + 3 * 3600 }),
    fc.integer({ min: NOW - 86_400, max: NOW + 8 * 86_400 }),
  ),
});
const accountShape = fc.record({
  provider: fc.constantFrom(...PROVIDER_ORDER),
  status: fc.constantFrom("ok", "ok", "stale", "idle", "expired", "cooldown", "error"),
  effectiveRemaining: fc.oneof(fc.integer({ min: 0, max: 100 }), fc.constantFrom(0, 9, 10, 19, 20, 100)),
  primaryWindows: fc.uniqueArray(windowArb, { selector: (w) => w.label, maxLength: 3 }),
  name: fc.string({ unit: "binary", maxLength: 6 }),
  t3Disabled: fc.boolean(),
});
/** 帳號清單：id 唯一，名稱加上序號所以轉小寫後也唯一（比較函式因此沒有平手）。 */
const accountsArb = fc.array(accountShape, { maxLength: 9 }).map((list) =>
  list.map((a, i) => ({
    ...a,
    id: `${a.provider}:${i}`,
    name: `${a.name}#${i}`,
    primaryWindows: a.primaryWindows.map((w) => ({ id: w.label, ...w })),
    extraWindows: [],
    plan: null,
    error: null,
    updatedAt: NOW,
  })),
);
const forecastsFor = (accounts) =>
  fc.subarray(accounts.map((a) => a.id)).chain((ids) =>
    fc.tuple(...ids.map(() => fc.integer({ min: NOW - 600, max: NOW + 6 * 3600 }))).map((ats) =>
      Object.fromEntries(ids.map((id, i) => [id, { label: "5h", exhaustAt: ats[i], resetAt: null, ratePerHour: 10 }])),
    ),
  );
const cfgFor = (accounts) =>
  fc.record({
    strategy: fc.oneof(fc.constantFrom(...STRATEGIES, "use_before_reset", "bogus"), fc.constant(undefined)),
    scope: fc.constantFrom("per_provider", "global", undefined),
    count: fc.oneof(fc.integer({ min: -2, max: 9 }), fc.constantFrom(undefined, 2.7, Number.NaN, "3")),
    pinActive: fc.boolean(),
    activeId: fc.constantFrom(null, "claude:missing", ...accounts.map((a) => a.id)),
    pinnedIds: fc.subarray(["codex:missing", ...accounts.map((a) => a.id)]),
    providerFilter: fc.constantFrom(undefined, "all", ...PROVIDER_ORDER),
  });
const scenario = accountsArb.chain((accounts) =>
  fc.record({ accounts: fc.constant(accounts), forecasts: forecastsFor(accounts), cfg: cfgFor(accounts), order: fc.shuffledSubarray(accounts.map((_, i) => i), { minLength: accounts.length }) }),
);

const limitOf = (cfg, max) => Math.max(1, Math.min(max, Math.trunc(Number(cfg.count ?? 1)) || 1));
const ids = (picks) => picks.map((p) => p.acc.id);

// ---------------------------------------------------------------- 推薦（selectRankedPicks / selectHudPicks）

test("屬性：面板推薦不重複、只挑清單裡的帳號、不超過名額、不改輸入，重跑結果相同", () => {
  fc.assert(
    fc.property(scenario, ({ accounts, forecasts, cfg }) => {
      const frozen = JSON.stringify({ accounts, forecasts, cfg });
      const picks = selectRankedPicks(accounts, forecasts, cfg, NOW);
      assert.equal(JSON.stringify({ accounts, forecasts, cfg }), frozen, "輸入被改動了");
      assert.deepEqual(ids(selectRankedPicks(accounts, forecasts, cfg, NOW)), ids(picks));

      assert.equal(new Set(ids(picks)).size, picks.length, "同一個帳號被推薦兩次");
      for (const p of picks) {
        assert.ok(accounts.includes(p.acc), "推薦了清單以外的帳號");
        assert.ok(STRATEGIES.includes(p.strategy));
      }
      const limit = limitOf(cfg, 6);
      const filter = PROVIDER_ORDER.includes(cfg.providerFilter) ? cfg.providerFilter : null;
      if (filter) for (const p of picks) assert.equal(p.acc.provider, filter);
      const active = picks.filter((p) => p.isActive);
      assert.ok(active.length <= 1);
      if (active.length) {
        assert.equal(picks[0], active[0], "使用中的帳號釘在最前面");
        assert.ok(cfg.pinActive && active[0].acc.id === cfg.activeId);
      }
      if (filter || cfg.scope === "global") {
        assert.ok(picks.length <= limit, `全域名額 ${limit}，卻給了 ${picks.length} 個`);
      } else {
        // 每家各有 limit 個名額；釘選的使用中帳號另外算，不佔名額（fixture 也是這樣定的）。
        for (const prov of PROVIDER_ORDER) {
          const n = picks.filter((p) => p.acc.provider === prov && !p.isActive).length;
          assert.ok(n <= limit, `${prov} 名額 ${limit}，卻給了 ${n} 個`);
        }
      }
    }),
    { numRuns: 500 },
  );
});

test("屬性：面板推薦只看帳號本身，不看清單的排列順序", () => {
  fc.assert(
    fc.property(scenario, ({ accounts, forecasts, cfg, order }) => {
      const shuffled = order.map((i) => accounts[i]);
      assert.deepEqual(ids(selectRankedPicks(shuffled, forecasts, cfg, NOW)), ids(selectRankedPicks(accounts, forecasts, cfg, NOW)));
    }),
    { numRuns: 500 },
  );
});

test("屬性：HUD 推薦不重複、不超過格數（1..4），清單不是空的就至少給一個", () => {
  fc.assert(
    fc.property(scenario, ({ accounts, forecasts, cfg }) => {
      const frozen = structuredClone(accounts);
      const picks = selectHudPicks(accounts, forecasts, cfg, NOW);
      assert.deepEqual(accounts, frozen);
      assert.equal(new Set(ids(picks)).size, picks.length);
      assert.ok(picks.length <= limitOf(cfg, 4));
      assert.equal(picks.length === 0, accounts.length === 0);
      for (const p of picks) assert.ok(accounts.includes(p.acc));
    }),
    { numRuns: 500 },
  );
});

test("屬性：每一個被推薦的帳號都講得出標籤與原因，重設時間只會是未來", () => {
  const KINDS = ["live", "good", "waste", "risk", "reset", "pin", "local"];
  fc.assert(
    fc.property(scenario, ({ accounts, forecasts, cfg }) => {
      for (const p of [...selectRankedPicks(accounts, forecasts, cfg, NOW), ...selectHudPicks(accounts, forecasts, cfg, NOW)]) {
        const d = describePick(p.acc, p.strategy, p.isActive, forecasts, NOW);
        assert.ok(typeof d.tag === "string" && d.tag.length > 0);
        assert.ok(KINDS.includes(d.kind));
        assert.ok(typeof d.reason.key === "string" && d.reason.key.length > 0);
        assert.ok(d.resetAt == null || d.resetAt > NOW);
        if (d.reason.whenAt != null) assert.ok(d.reason.whenAt > NOW);
        if (p.isActive) assert.equal(d.kind, "live");
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性：策略名稱正規化做一次和做兩次一樣，結果一定是現行的六種之一", () => {
  fc.assert(
    fc.property(fc.oneof(fc.constantFrom(...STRATEGIES, "use_before_reset"), fc.anything()), (raw) => {
      const once = normalizeStrategy(raw);
      assert.ok(STRATEGIES.includes(once));
      assert.equal(normalizeStrategy(once), once);
    }),
    { numRuns: 300 },
  );
  assert.equal(normalizeStrategy("use_before_reset"), "use_before_reset_weekly");
});

test("屬性：隱藏或在 T3 停用的帳號不進排序；別名取代名稱；原清單不變", () => {
  fc.assert(
    fc.property(accountsArb, fc.array(fc.boolean(), { maxLength: 9 }), (accounts, hiddenFlags) => {
      const accountPrefs = Object.fromEntries(
        accounts.map((a, i) => [a.id, { ...(hiddenFlags[i] ? { hidden: true } : {}), ...(i % 2 ? { alias: `　別名${i} ` } : {}) }]),
      );
      const frozen = structuredClone(accounts);
      const out = prepareRankableAccounts(accounts, { accountPrefs });
      assert.deepEqual(accounts, frozen);
      const expected = accounts.filter((a, i) => !a.t3Disabled && !hiddenFlags[i]);
      assert.deepEqual(out.map((a) => a.id), expected.map((a) => a.id));
      for (const a of out) {
        const i = Number(a.id.split(":")[1]);
        assert.equal(a.name, i % 2 ? `別名${i}` : accounts[i].name);
      }
    }),
    { numRuns: 200 },
  );
});

// ---------------------------------------------------------------- 比較函式

const sign = Math.sign;
const pairOf = accountsArb.filter((l) => l.length >= 3);

test("屬性：三個比較函式都是合法的全序（對調變號、可以遞移、只有自己和自己平手）", () => {
  const comparators = {
    mostLeft: (a, b) => compareMostLeft(a, b),
    resetWeekly: (a, b) => compareResetStrategy(a, b, true, NOW),
    reset5h: (a, b) => compareResetStrategy(a, b, false, NOW),
  };
  fc.assert(
    fc.property(pairOf, (list) => {
      for (const [name, cmp] of Object.entries(comparators)) {
        for (const a of list) {
          assert.equal(cmp(a, a), 0, `${name}: 自己和自己要平手`);
          for (const b of list) {
            assert.equal(sign(cmp(a, b)) + sign(cmp(b, a)), 0, `${name}: 對調後要變號`);
            if (a !== b) assert.notEqual(cmp(a, b), 0, `${name}: 名稱不同就不該平手`);
            for (const c of list) {
              if (cmp(a, b) < 0 && cmp(b, c) < 0) assert.ok(cmp(a, c) < 0, `${name}: 遞移性不成立`);
            }
          }
        }
      }
    }),
    { numRuns: 200 },
  );
});

test("屬性：每種策略排出來的結果都只是重新排列，而且和輸入順序無關", () => {
  fc.assert(
    fc.property(scenario, ({ accounts, forecasts, order }) => {
      const shuffled = order.map((i) => accounts[i]);
      const originalOrder = accounts.map((a) => a.id);
      for (const strategy of STRATEGIES) {
        const ranked = rankPool(accounts, strategy, forecasts, NOW);
        assert.deepEqual(accounts.map((a) => a.id), originalOrder, "排序改到了傳進來的清單");
        assert.deepEqual([...ranked].sort((a, b) => a.id.localeCompare(b.id)), [...accounts].sort((a, b) => a.id.localeCompare(b.id)));
        assert.deepEqual(rankPool(shuffled, strategy, forecasts, NOW).map((a) => a.id), ranked.map((a) => a.id));
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性（fac91a8）：名稱平手時的順序等於 UTF-8 位元組序，也就是 Rust `str::cmp` 的順序", () => {
  const name = fc.string({ unit: "binary", maxLength: 8 });
  const mk = (n) => ({ id: n, name: n, provider: "claude", status: "ok", effectiveRemaining: 50, primaryWindows: [] });
  fc.assert(
    fc.property(name, name, (x, y) => {
      const lx = x.toLowerCase();
      const ly = y.toLowerCase();
      // compareMostLeft 的最後一關是 cmpStr(lowerName(b), lowerName(a))。
      assert.equal(sign(compareMostLeft(mk(x), mk(y))), sign(Buffer.compare(Buffer.from(ly, "utf8"), Buffer.from(lx, "utf8"))));
    }),
    { numRuns: 1000 },
  );
  // 非 BMP 字元（UTF-16 碼元比較會排錯的那一種）：U+FF5E 在 U+1F600 之前。
  assert.ok(compareMostLeft(mk("～"), mk("😀")) > 0);
});

// ---------------------------------------------------------------- 風險與分層

test("屬性（6f9fa76 P2-5）：只有本機統計的閒置帳號不算用盡，風險分數的後兩項恆為 0", () => {
  fc.assert(
    fc.property(accountsArb, (accounts) => {
      for (const acc of accounts) {
        const [tier, urgency, low] = riskKey(acc, {}, NOW);
        assert.ok(Number.isInteger(tier) && tier >= 0 && tier <= 4);
        assert.equal(urgency, 0, "沒有預測就沒有急迫分");
        assert.ok(low >= 0 && low <= 100);
        if (isLocalUsageOnly(acc)) {
          assert.deepEqual([tier, urgency, low], [0, 0, 0]);
          const d = describePick(acc, "risk_first", false, {}, NOW);
          assert.equal(d.tag, LOCAL_ONLY_TAG);
          assert.equal(d.kind, "local");
        }
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性：可用、壞掉、只有本機統計三種判斷互不矛盾，分類一定是五種之一", () => {
  fc.assert(
    fc.property(accountsArb, (accounts) => {
      for (const acc of accounts) {
        assert.ok(!(isUsableAccount(acc) && isBrokenAccount(acc)), "不能同時可用又壞掉");
        if (isLocalUsageOnly(acc)) assert.ok(!isUsableAccount(acc) && !isBrokenAccount(acc));
        const health = classifyAccountHealth(acc, { nowSec: NOW });
        assert.ok(Object.hasOwn(ACCOUNT_HEALTH_TIER, health));
        if (isBrokenAccount(acc)) assert.equal(health, "error");
        if (isLocalUsageOnly(acc)) assert.equal(health, "local");
        // 查詢出錯的帳號一定算壞掉；憑證過期或閒置但還留著上次額度的不算（DC-07）。
        if (acc.status === "error") assert.ok(isBrokenAccount(acc) && !isUsableAccount(acc));
        if (acc.status === "ok" || acc.status === "stale") assert.ok(isUsableAccount(acc) && !isBrokenAccount(acc));
        if ((acc.status === "expired" || acc.status === "idle") && acc.primaryWindows.length) assert.ok(isUsableAccount(acc) && !isBrokenAccount(acc));
        if (acc.status === "expired" && !acc.primaryWindows.length) assert.ok(isBrokenAccount(acc));
        if (acc.status === "cooldown") assert.ok(!isUsableAccount(acc) && health === "exhausted");
      }
    }),
    { numRuns: 300 },
  );
  assert.deepEqual(Object.entries(ACCOUNT_HEALTH_TIER).sort((a, b) => a[1] - b[1]).map(([k]) => k), ["usable", "low", "local", "exhausted", "error"]);
});

const orderOpts = (accounts) =>
  fc.record({
    mode: fc.constantFrom("smart", "manual", "name", "remaining_desc", "remaining_asc", "soonest_reset", undefined),
    groupByProvider: fc.boolean(),
    usageSummary: fc.constant(Object.fromEntries(accounts.map((a, i) => [a.id, { tokensWeek: (i * 37_000_000) % 90_000_000, tokens5h: i % 3 }]))),
    sleepingThreshold: fc.constantFrom(undefined, 20, 50),
  });

test("屬性：面板排序只是重新排列、不改輸入、排好的再排一次不會動；有固定順序時照固定順序", () => {
  fc.assert(
    fc.property(accountsArb.chain((accounts) => fc.record({ accounts: fc.constant(accounts), opts: orderOpts(accounts), frozenIdx: fc.shuffledSubarray(accounts.map((_, i) => i)) })), ({ accounts, opts, frozenIdx }) => {
      const full = { ...opts, nowSec: NOW };
      const frozen = structuredClone(accounts);
      const out = orderAccounts(accounts, full);
      assert.deepEqual(accounts, frozen);
      assert.equal(out.length, accounts.length);
      assert.equal(new Set(out).size, accounts.length);
      for (const a of out) assert.ok(accounts.includes(a));
      assert.deepEqual(orderAccounts(out, full).map((a) => a.id), out.map((a) => a.id), "排好的再排一次卻變了");

      const frozenOrder = frozenIdx.map((i) => accounts[i].id);
      if (frozenOrder.length) {
        const pinned = orderAccounts(accounts, { ...full, frozenOrder });
        assert.deepEqual(pinned.slice(0, frozenOrder.length).map((a) => a.id), frozenOrder);
        const rest = accounts.filter((a) => !frozenOrder.includes(a.id)).map((a) => a.id);
        assert.deepEqual(pinned.slice(frozenOrder.length).map((a) => a.id), rest, "沒列在固定順序裡的維持原本先後");
      }
    }),
    { numRuns: 400 },
  );
});

test("屬性（342182e）：智慧排序的分層永遠是 可用 → 偏低 → 本機統計 → 用盡 → 異常；分組時同一家排在一起", () => {
  fc.assert(
    fc.property(accountsArb, fc.constantFrom(undefined, 20, 50), (accounts, sleepingThreshold) => {
      const ctx = { nowSec: NOW, sleepingThreshold: sleepingThreshold ?? 20 };
      const flat = orderAccounts(accounts, { mode: "smart", groupByProvider: false, nowSec: NOW, sleepingThreshold });
      const tiers = flat.map((a) => accountHealthTier(a, ctx));
      for (let i = 1; i < tiers.length; i++) assert.ok(tiers[i - 1] <= tiers[i], `分層倒退：${tiers.join(",")}`);

      const grouped = orderAccounts(accounts, { mode: "smart", nowSec: NOW, sleepingThreshold });
      const firstSeen = [...new Set(accounts.map((a) => a.provider))];
      assert.deepEqual([...new Set(grouped.map((a) => a.provider))], firstSeen, "各家的先後照清單裡第一次出現的順序");
      const runs = grouped.map((a) => a.provider).filter((p, i, arr) => i === 0 || arr[i - 1] !== p);
      assert.equal(runs.length, firstSeen.length, "同一家被拆成兩段");
      for (const prov of firstSeen) {
        const t = grouped.filter((a) => a.provider === prov).map((a) => accountHealthTier(a, ctx));
        for (let i = 1; i < t.length; i++) assert.ok(t[i - 1] <= t[i]);
      }
    }),
    { numRuns: 400 },
  );
});

// ---------------------------------------------------------------- 快重設優先（07f0c00）

test("屬性（07f0c00）：重設時間已過或沒有對應視窗就不算「快重設」；可花的額度不超過視窗與整體兩者", () => {
  fc.assert(
    fc.property(accountsArb, fc.boolean(), (accounts, isWeekly) => {
      for (const acc of accounts) {
        const ev = evalResetWindow(acc, isWeekly, NOW);
        assert.ok(ev.urgency >= 0 && Number.isFinite(ev.urgency));
        assert.ok(ev.windowPct >= 0 && ev.windowPct <= 100);
        assert.ok(ev.spendablePct <= ev.windowPct && ev.spendablePct <= Math.max(0, Math.min(100, acc.effectiveRemaining)));
        if (!ev.hasWindow) {
          assert.deepEqual([ev.imminent, ev.urgency, ev.resetAt, ev.spendablePct], [false, 0, null, 0]);
        } else {
          assert.ok(ev.resetAt > NOW && ev.leftSecs === ev.resetAt - NOW);
        }
        if (ev.imminent) {
          assert.ok(ev.hasWindow && ev.spendablePct >= 10);
          assert.ok(ev.leftSecs <= (isWeekly ? 48 * 3600 : 90 * 60));
          assert.ok(ev.urgency > 0);
        }
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性（07f0c00）：快重設策略下，快要重設且還有額度的帳號一定排在不急的前面；沒額度可花的排最後", () => {
  fc.assert(
    fc.property(accountsArb, fc.boolean(), (accounts, isWeekly) => {
      const strategy = isWeekly ? "use_before_reset_weekly" : "use_before_reset_5h";
      const rank = (acc) => {
        const ev = evalResetWindow(acc, isWeekly, NOW);
        return ev.hasWindow && ev.spendablePct >= 10 ? (ev.imminent ? 0 : 1) : 2;
      };
      const groups = rankPool(accounts, strategy, {}, NOW).map(rank);
      for (let i = 1; i < groups.length; i++) assert.ok(groups[i - 1] <= groups[i], `分組倒退：${groups.join(",")}`);
    }),
    { numRuns: 300 },
  );
});
