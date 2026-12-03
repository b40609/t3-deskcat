import assert from "node:assert/strict";
import test from "node:test";

import {
  ACCOUNT_HEALTH_TIER,
  accountHealthTier,
  classifyAccountHealth,
  compareRiskDesc,
  FORECAST_URGENT_SECS,
  isBrokenAccount,
  isExpiredWithLastKnown,
  isLocalUsageOnly,
  isUsableAccount,
  orderAccounts,
  recoverAt,
  riskKey,
  soonestResetAt,
} from "../shared/account-health.mjs";

const NOW = 1_800_000_000;

function mkAcc(overrides = {}) {
  const eff = overrides.effectiveRemaining ?? 80;
  const primaryWindows =
    overrides.primaryWindows !== undefined
      ? overrides.primaryWindows
      : [
          { label: "5h", remainingPercent: eff, resetAt: NOW + 3600 },
          { label: "Wk", remainingPercent: Math.max(eff, 50), resetAt: NOW + 86400 },
        ];
  return {
    id: overrides.id ?? "c:a",
    provider: overrides.provider ?? "claude",
    name: overrides.name ?? "A",
    plan: null,
    effectiveRemaining: eff,
    primaryWindows,
    extraWindows: [],
    status: overrides.status ?? "ok",
    error: overrides.error ?? null,
    updatedAt: overrides.updatedAt ?? NOW,
  };
}

test("1. provider grouping follows first-appearance order in manual list, and cross-provider when disabled", () => {
  const list = [
    mkAcc({ id: "ag:1", provider: "antigravity", name: "AG1", effectiveRemaining: 40 }),
    mkAcc({ id: "c:1", provider: "claude", name: "C1", effectiveRemaining: 95 }),
    mkAcc({ id: "ag:2", provider: "antigravity", name: "AG2", effectiveRemaining: 80 }),
    mkAcc({ id: "codex:1", provider: "codex", name: "X1", effectiveRemaining: 60 }),
  ];

  const grouped = orderAccounts(list, { mode: "smart", groupByProvider: true, nowSec: NOW });
  assert.deepEqual(
    grouped.map((a) => a.id),
    ["ag:2", "ag:1", "c:1", "codex:1"],
  );

  const flat = orderAccounts(list, { mode: "smart", groupByProvider: false, nowSec: NOW });
  assert.deepEqual(
    flat.map((a) => a.id),
    ["c:1", "ag:2", "codex:1", "ag:1"],
  );
});

test("2. smart tier ordering within a provider: usable -> low -> local -> exhausted -> error", () => {
  const err = mkAcc({ id: "c:err", status: "error", effectiveRemaining: 0, primaryWindows: [] });
  const empty = mkAcc({ id: "c:empty", status: "ok", effectiveRemaining: 0 });
  const local = mkAcc({ id: "c:local", status: "idle", effectiveRemaining: 0, primaryWindows: [] });
  const low = mkAcc({ id: "c:low", status: "ok", effectiveRemaining: 15 });
  const ok = mkAcc({ id: "c:ok", status: "ok", effectiveRemaining: 70 });

  assert.equal(classifyAccountHealth(ok, { sleepingThreshold: 20, nowSec: NOW }), "usable");
  assert.equal(classifyAccountHealth(low, { sleepingThreshold: 20, nowSec: NOW }), "low");
  assert.equal(classifyAccountHealth(local, { sleepingThreshold: 20, nowSec: NOW }), "local");
  assert.equal(classifyAccountHealth(empty, { sleepingThreshold: 20, nowSec: NOW }), "exhausted");
  assert.equal(classifyAccountHealth(err, { sleepingThreshold: 20, nowSec: NOW }), "error");

  const ordered = orderAccounts([err, empty, local, low, ok], {
    mode: "smart",
    sleepingThreshold: 20,
    nowSec: NOW,
  });
  assert.deepEqual(
    ordered.map((a) => a.id),
    ["c:ok", "c:low", "c:local", "c:empty", "c:err"],
  );
});

test("3. 10% bucketing keeps manual order within same step and separates across boundaries (100 vs 99, 90 vs 89)", () => {
  const a91 = mkAcc({ id: "c:91", effectiveRemaining: 91 });
  const a95 = mkAcc({ id: "c:95", effectiveRemaining: 95 });
  const a90 = mkAcc({ id: "c:90", effectiveRemaining: 90 });
  const a89 = mkAcc({ id: "c:89", effectiveRemaining: 89 });
  const a99 = mkAcc({ id: "c:99", effectiveRemaining: 99 });
  const a100 = mkAcc({ id: "c:100", effectiveRemaining: 100 });

  // 91 appears before 95 manually -> same 90..99 step keeps manual order
  const step90 = orderAccounts([a91, a95], { mode: "smart", nowSec: NOW });
  assert.deepEqual(step90.map((a) => a.id), ["c:91", "c:95"]);

  // 100 is bucket 10, 99 is bucket 9; 90 is bucket 9, 89 is bucket 8
  const bounds = orderAccounts([a89, a90, a99, a100], { mode: "smart", nowSec: NOW });
  assert.deepEqual(bounds.map((a) => a.id), ["c:100", "c:90", "c:99", "c:89"]);
});

test("4. per-account notifyThreshold overrides global sleepingThreshold for low tier", () => {
  const a = mkAcc({ id: "c:custom", effectiveRemaining: 35 });
  const b = mkAcc({ id: "c:default", effectiveRemaining: 35 });
  const ctx = {
    sleepingThreshold: 20,
    accountPrefs: { "c:custom": { notifyThreshold: 40 } },
    nowSec: NOW,
  };
  assert.equal(classifyAccountHealth(a, ctx), "low");
  assert.equal(classifyAccountHealth(b, ctx), "usable");
  const ordered = orderAccounts([a, b], { mode: "smart", ...ctx });
  assert.deepEqual(ordered.map((x) => x.id), ["c:default", "c:custom"]);
});

test("5. forecast urgency boundary: exhaustAt - now < 2h triggers low, == 2h and > 2h stay usable, past triggers low", () => {
  const mkFc = (delta) => ({ label: "5h", exhaustAt: NOW + delta, resetAt: NOW + 10000, ratePerHour: 20 });
  const a = mkAcc({ id: "c:a", effectiveRemaining: 60 });

  assert.equal(classifyAccountHealth(a, { forecasts: { "c:a": mkFc(FORECAST_URGENT_SECS + 1) }, nowSec: NOW }), "usable");
  assert.equal(classifyAccountHealth(a, { forecasts: { "c:a": mkFc(FORECAST_URGENT_SECS) }, nowSec: NOW }), "usable");
  assert.equal(classifyAccountHealth(a, { forecasts: { "c:a": mkFc(FORECAST_URGENT_SECS - 1) }, nowSec: NOW }), "low");
  assert.equal(classifyAccountHealth(a, { forecasts: { "c:a": mkFc(-60) }, nowSec: NOW }), "low");
});

test("6. cooldown and ok-with-0% both map to exhausted (tier 3)", () => {
  const cd = mkAcc({ id: "c:cd", status: "cooldown", effectiveRemaining: 50 });
  const zero = mkAcc({ id: "c:zero", status: "ok", effectiveRemaining: 0 });
  assert.equal(accountHealthTier(cd, { nowSec: NOW }), ACCOUNT_HEALTH_TIER.exhausted);
  assert.equal(accountHealthTier(zero, { nowSec: NOW }), ACCOUNT_HEALTH_TIER.exhausted);
});

test("7. recoverAt takes latest 0% reset, falls back to earliest non-empty reset, MAX_SAFE_INTEGER when none, manual tie-break", () => {
  // Multiple 0% windows -> latest reset wins
  const bothZero = mkAcc({
    id: "c:both",
    effectiveRemaining: 0,
    primaryWindows: [
      { label: "5h", remainingPercent: 0, resetAt: NOW + 1000 },
      { label: "Wk", remainingPercent: 0, resetAt: NOW + 5000 },
    ],
  });
  assert.equal(recoverAt(bothZero), NOW + 5000);

  // 0% window missing resetAt -> falls back to earliest available resetAt
  const fallbackReset = mkAcc({
    id: "c:fb",
    effectiveRemaining: 0,
    primaryWindows: [
      { label: "5h", remainingPercent: 0, resetAt: null },
      { label: "Wk", remainingPercent: 20, resetAt: NOW + 2000 },
      { label: "Mo", remainingPercent: 50, resetAt: NOW + 9000 },
    ],
  });
  assert.equal(recoverAt(fallbackReset), NOW + 2000);

  // No resetAt anywhere -> MAX_SAFE_INTEGER
  const unknown = mkAcc({
    id: "c:unk",
    effectiveRemaining: 0,
    primaryWindows: [{ label: "5h", remainingPercent: 0, resetAt: null }],
  });
  assert.equal(recoverAt(unknown), Number.MAX_SAFE_INTEGER);

  // Equal recoverAt preserves manual order
  const tieA = mkAcc({
    id: "c:tieA",
    effectiveRemaining: 0,
    primaryWindows: [{ label: "5h", remainingPercent: 0, resetAt: NOW + 3000 }],
  });
  const tieB = mkAcc({
    id: "c:tieB",
    effectiveRemaining: 0,
    primaryWindows: [{ label: "5h", remainingPercent: 0, resetAt: NOW + 3000 }],
  });
  const ordered = orderAccounts([unknown, bothZero, tieA, tieB, fallbackReset], { mode: "smart", nowSec: NOW });
  assert.deepEqual(
    ordered.map((a) => a.id),
    ["c:fb", "c:tieA", "c:tieB", "c:both", "c:unk"],
  );
});

test("8. model-scoped window at 0% does not push account into exhausted when effectiveRemaining > 0", () => {
  const scoped = mkAcc({
    id: "c:scoped",
    effectiveRemaining: 75,
    primaryWindows: [
      { label: "5h", remainingPercent: 80, resetAt: NOW + 3600 },
      { label: "Wk", remainingPercent: 75, resetAt: NOW + 86400 },
      { label: "Wk Sonnet", remainingPercent: 0, resetAt: NOW + 1800 },
    ],
  });
  assert.equal(classifyAccountHealth(scoped, { nowSec: NOW }), "usable");
  // soonestResetAt ignores model-scoped window ("Wk Sonnet")
  assert.equal(soonestResetAt(scoped, NOW), NOW + 3600);
});

test("9. DC-07: expired with last-known windows stays usable/low (behind live in same 10% step), while empty expired and error sink to bottom", () => {
  const liveHigh = mkAcc({ id: "c:live95", status: "ok", effectiveRemaining: 95 });
  const expHigh = mkAcc({ id: "c:exp98", status: "expired", effectiveRemaining: 98 });
  const liveLow = mkAcc({ id: "c:live55", status: "ok", effectiveRemaining: 55 });
  const expEmpty = mkAcc({ id: "c:exp_empty", status: "expired", effectiveRemaining: 0, primaryWindows: [] });
  const hardErr = mkAcc({ id: "c:err", status: "error", effectiveRemaining: 0, primaryWindows: [] });

  assert.equal(isUsableAccount(expHigh), true);
  assert.equal(isExpiredWithLastKnown(expHigh), true);
  assert.equal(isBrokenAccount(expHigh), false);
  assert.equal(classifyAccountHealth(expHigh, { nowSec: NOW }), "usable");

  assert.equal(isUsableAccount(expEmpty), false);
  assert.equal(isBrokenAccount(expEmpty), true);
  assert.equal(classifyAccountHealth(expEmpty, { nowSec: NOW }), "error");

  // exp98 (step 9) sits alongside live95 (step 9), after live95 within the same 10% step,
  // and well ABOVE live55 (step 5), expEmpty, and hardErr.
  const ordered = orderAccounts([hardErr, expEmpty, liveLow, expHigh, liveHigh], { mode: "smart", nowSec: NOW });
  assert.deepEqual(
    ordered.map((a) => a.id),
    ["c:live95", "c:exp98", "c:live55", "c:hardErr".replace("hardErr", "err"), "c:exp_empty"],
  );
});

test("10. local-usage-only (idle without windows) sorts by 25M 7d buckets -> 5h quiet -> manual, and is not tier-4 risk", () => {
  const heavy = mkAcc({ id: "ag:heavy", provider: "antigravity", status: "idle", effectiveRemaining: 0, primaryWindows: [] });
  const activeLight = mkAcc({ id: "ag:act", provider: "antigravity", status: "idle", effectiveRemaining: 0, primaryWindows: [] });
  const quietLight = mkAcc({ id: "ag:quiet", provider: "antigravity", status: "idle", effectiveRemaining: 0, primaryWindows: [] });

  assert.equal(isLocalUsageOnly(quietLight), true);
  assert.equal(riskKey(quietLight, {}, NOW)[0], 0, "local-only idle must not be flagged as tier-4 exhausted");

  const usageSummary = {
    "ag:heavy": { tokensWeek: 60_000_000, tokens5h: 0 },
    "ag:act": { tokensWeek: 10_000_000, tokens5h: 500 },
    "ag:quiet": { tokensWeek: 20_000_000, tokens5h: 0 },
  };
  const ordered = orderAccounts([heavy, activeLight, quietLight], {
    mode: "smart",
    usageSummary,
    nowSec: NOW,
  });
  assert.deepEqual(
    ordered.map((a) => a.id),
    ["ag:quiet", "ag:act", "ag:heavy"],
  );
});

test("11. frozenOrder preserves order across tier changes, appends new accounts, drops removed ones, and re-sorts on unfreeze", () => {
  const a = mkAcc({ id: "c:a", effectiveRemaining: 10 }); // dropped to low
  const b = mkAcc({ id: "c:b", effectiveRemaining: 95 });
  const c = mkAcc({ id: "c:c", effectiveRemaining: 99 }); // newly added

  const frozen = orderAccounts([a, b, c], {
    mode: "smart",
    nowSec: NOW,
    frozenOrder: ["c:a", "c:removed", "c:b"],
  });
  assert.deepEqual(
    frozen.map((x) => x.id),
    ["c:a", "c:b", "c:c"],
  );

  const unfrozen = orderAccounts([a, b, c], { mode: "smart", nowSec: NOW, frozenOrder: null });
  assert.deepEqual(
    unfrozen.map((x) => x.id),
    ["c:b", "c:c", "c:a"],
  );
});

test("12. total-order determinism and riskKey consistency across cooldown, error, exhausted, expired, forecast, stale", () => {
  const pool = [
    mkAcc({ id: "c:ok", name: "Ok", status: "ok", effectiveRemaining: 80 }),
    mkAcc({ id: "c:stale", name: "Stale", status: "stale", effectiveRemaining: 70 }),
    mkAcc({ id: "c:fc", name: "Fc", status: "ok", effectiveRemaining: 60 }),
    mkAcc({ id: "c:exp", name: "Exp", status: "expired", effectiveRemaining: 90 }),
    mkAcc({ id: "c:zero", name: "Zero", status: "ok", effectiveRemaining: 0 }),
    mkAcc({ id: "c:cd", name: "Cd", status: "cooldown", effectiveRemaining: 50 }),
    mkAcc({ id: "c:idle", name: "Idle", status: "idle", effectiveRemaining: 0, primaryWindows: [] }),
  ];
  const forecasts = { "c:fc": { label: "5h", exhaustAt: NOW + 1800, resetAt: NOW + 7200, ratePerHour: 30 } };

  // Risk descending: tier-4 (zero / cd) -> tier-3 (exp) -> tier-2 (fc) -> tier-1 (stale) -> tier-0 (idle / ok)
  const byRisk = [...pool].sort((a, b) => compareRiskDesc(a, b, forecasts, NOW));
  assert.equal(riskKey(byRisk[0], forecasts, NOW)[0], 4);
  assert.equal(riskKey(byRisk[1], forecasts, NOW)[0], 4);
  assert.equal(byRisk[2].id, "c:exp");
  assert.equal(byRisk[3].id, "c:fc");
  assert.equal(byRisk[4].id, "c:stale");

  // Antisymmetry + determinism check across all modes
  for (const mode of ["smart", "manual", "remaining_desc", "remaining_asc", "soonest_reset", "name"]) {
    const run1 = orderAccounts(pool, { mode, forecasts, nowSec: NOW }).map((a) => a.id);
    const run2 = orderAccounts(pool, { mode, forecasts, nowSec: NOW }).map((a) => a.id);
    assert.deepEqual(run1, run2, `deterministic ordering failed for mode=${mode}`);
    assert.equal(new Set(run1).size, pool.length);
  }
});
