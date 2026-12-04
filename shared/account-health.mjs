// Single source of truth for account health classification, usability, risk scoring,
// and panel display ordering across frontend (panel.ts, focus.ts) and Node web server (server/index.mjs).
// Strictly mirrors Rust `src-tauri/src/ranking.rs`.
//
// Pure functions only: zero DOM access, zero globals, no implicit Date.now().

export const ACCOUNT_HEALTH_TIER = Object.freeze({
  usable: 0,
  low: 1,
  local: 2,
  exhausted: 3,
  error: 4,
});

export const FORECAST_URGENT_SECS = 2 * 3600;
export const LOCAL_TOKENS_BUCKET = 25_000_000;

/** True when the account has at least one official primary quota window. */
export function hasQuotaWindows(a) {
  return Array.isArray(a?.primaryWindows) && a.primaryWindows.length > 0;
}

/** True when the account is idle with local token usage only (no official % windows). */
export function isLocalUsageOnly(a) {
  return a?.status === "idle" && !hasQuotaWindows(a);
}

/** True when the account's token expired while idle, yet last-known quota windows remain. */
export function isExpiredWithLastKnown(a) {
  return a?.status === "expired" && hasQuotaWindows(a);
}

/**
 * True when the account has usable quota numbers (fresh, cached stale, or idle/expired
 * with last-known primary windows). Strictly mirrors Rust `ranking::is_usable`.
 */
export function isUsableAccount(a) {
  if (!a) return false;
  return (
    a.status === "ok" ||
    a.status === "stale" ||
    ((a.status === "expired" || a.status === "idle") && hasQuotaWindows(a))
  );
}

/**
 * True when the account is genuinely broken (hard error, or expired with no last-known windows).
 * Idle accounts and expired accounts that still retain last-known numbers are NOT broken (DC-07).
 */
export function isBrokenAccount(a) {
  if (!a) return true;
  return a.status === "error" || (a.status === "expired" && !hasQuotaWindows(a));
}

/**
 * Classifies an account into one of five health buckets:
 * - "usable"    (tier 0): healthy with remaining quota above danger threshold
 * - "low"       (tier 1): remaining < danger threshold OR forecast exhausts within 2 hours
 * - "local"     (tier 2): idle with local token usage only (no official % windows)
 * - "exhausted" (tier 3): rate-limit cooldown OR official effectiveRemaining <= 0
 * - "error"     (tier 4): hard error OR expired with no last-known quota windows
 */
export function classifyAccountHealth(a, ctx = {}) {
  if (isBrokenAccount(a)) return "error";
  if (isLocalUsageOnly(a)) return "local";
  if (a.status === "cooldown" || a.effectiveRemaining <= 0) return "exhausted";
  const danger = ctx.accountPrefs?.[a.id]?.notifyThreshold || ctx.sleepingThreshold || 20;
  const fc = ctx.forecasts?.[a.id];
  const nowSec = typeof ctx.nowSec === "number" ? ctx.nowSec : 0;
  const runsOutSoon = Boolean(fc && fc.exhaustAt - nowSec < FORECAST_URGENT_SECS);
  if (a.effectiveRemaining < danger || runsOutSoon) return "low";
  return "usable";
}

/** Numeric display tier (0..4) derived from `classifyAccountHealth`. */
export function accountHealthTier(a, ctx = {}) {
  return ACCOUNT_HEALTH_TIER[classifyAccountHealth(a, ctx)];
}

/**
 * Risk severity tuple `[tier, urgency, low]` (higher = needs attention sooner).
 * Strictly mirrors Rust `ranking::risk_key`.
 * Local-usage-only (`idle` with no official windows) is NOT treated as 0% exhausted:
 * its `effectiveRemaining` is a placeholder 0, so both the tier and the `low` score stay 0
 * (it sorts after every account that has a real official percentage, P2-5).
 */
export function riskKey(acc, forecasts, nowSec) {
  const localOnly = isLocalUsageOnly(acc);
  let tier = 0;
  if (acc.status === "cooldown" || acc.status === "error") {
    tier = 4;
  } else if (!localOnly && acc.effectiveRemaining <= 0) {
    tier = 4;
  } else if (acc.status === "expired") {
    tier = 3;
  } else if (forecasts?.[acc.id]) {
    tier = 2;
  } else if (acc.status === "stale") {
    tier = 1;
  }
  const fc = forecasts?.[acc.id];
  const urgency = fc ? 1e12 - Math.max(0, fc.exhaustAt - nowSec) : 0;
  const low = localOnly ? 0 : 100 - Math.max(0, Math.min(100, acc.effectiveRemaining));
  return [tier, urgency, low];
}

/** Comparator putting higher-risk accounts first, with deterministic name tie-break. */
export function compareRiskDesc(a, b, forecasts, nowSec) {
  const ra = riskKey(a, forecasts, nowSec);
  const rb = riskKey(b, forecasts, nowSec);
  if (rb[0] !== ra[0]) return rb[0] - ra[0];
  if (rb[1] !== ra[1]) return rb[1] - ra[1];
  if (rb[2] !== ra[2]) return rb[2] - ra[2];
  return String(a.name ?? "").toLowerCase().localeCompare(String(b.name ?? "").toLowerCase());
}

/**
 * Earliest time an exhausted account recovers:
 * - If any 0% primary window has a resetAt, recovery happens when the latest 0% window resets.
 * - Otherwise falls back to the earliest resetAt among all primary windows.
 * - Returns MAX_SAFE_INTEGER if no reset time is known.
 */
export function recoverAt(a) {
  const wins = Array.isArray(a?.primaryWindows) ? a.primaryWindows : [];
  const empty = wins.filter((w) => w.remainingPercent <= 0 && w.resetAt);
  if (empty.length) return Math.max(...empty.map((w) => w.resetAt));
  const resets = wins.map((w) => w.resetAt).filter((r) => Boolean(r));
  return resets.length ? Math.min(...resets) : Number.MAX_SAFE_INTEGER;
}

/** Earliest future reset timestamp among plain (non model-scoped) primary windows. */
export function soonestResetAt(a, nowSec) {
  const wins = Array.isArray(a?.primaryWindows) ? a.primaryWindows : [];
  const resets = wins
    .filter((w) => !String(w.label ?? "").includes(" ") && w.resetAt != null && w.resetAt > nowSec)
    .map((w) => w.resetAt);
  return resets.length ? Math.min(...resets) : Number.MAX_SAFE_INTEGER;
}

/**
 * Pure account ordering for panel rendering (supports frozen hover order and all sort modes).
 * Deterministic total order: never mutates `list`, never reads globals or Date.now().
 */
export function orderAccounts(list, opts = {}) {
  const frozenOrder = opts.frozenOrder;
  if (Array.isArray(frozenOrder) && frozenOrder.length > 0) {
    const pos = new Map(frozenOrder.map((id, i) => [id, i]));
    const fallbackIdx = new Map(list.map((a, i) => [a.id, i]));
    return [...list].sort((x, y) => {
      const px = pos.has(x.id) ? pos.get(x.id) : 1e9 + (fallbackIdx.get(x.id) ?? 0);
      const py = pos.has(y.id) ? pos.get(y.id) : 1e9 + (fallbackIdx.get(y.id) ?? 0);
      return px - py;
    });
  }

  const mode = opts.mode ?? "smart";
  const groupByProv = opts.groupByProvider !== false;
  const nowSec = typeof opts.nowSec === "number" ? opts.nowSec : 0;
  const forecasts = opts.forecasts;
  const usageSummary = opts.usageSummary;
  const accountPrefs = opts.accountPrefs;
  const sleepingThreshold = opts.sleepingThreshold ?? 20;
  const getDisplayName = opts.getDisplayName ?? ((a) => a.name ?? "");
  const locale = opts.locale;
  const healthCtx = { forecasts, accountPrefs, sleepingThreshold, nowSec };

  const manual = new Map(list.map((a, i) => [a.id, i]));
  const provRank = new Map();
  if (groupByProv) {
    for (const a of list) {
      if (!provRank.has(a.provider)) provRank.set(a.provider, provRank.size);
    }
  }

  return [...list].sort((x, y) => {
    if (groupByProv) {
      const p = (provRank.get(x.provider) ?? 0) - (provRank.get(y.provider) ?? 0);
      if (p) return p;
    }
    if (mode === "manual") {
      return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
    }
    if (mode === "name") {
      const n = String(getDisplayName(x)).localeCompare(String(getDisplayName(y)), locale, {
        numeric: true,
        sensitivity: "base",
      });
      if (n) return n;
      return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
    }
    if (mode === "remaining_desc" || mode === "remaining_asc") {
      const rx = isBrokenAccount(x) ? 2 : isLocalUsageOnly(x) ? 1 : 0;
      const ry = isBrokenAccount(y) ? 2 : isLocalUsageOnly(y) ? 1 : 0;
      if (rx !== ry) return rx - ry;
      if (rx === 1) {
        const wx = usageSummary?.[x.id]?.tokensWeek ?? 0;
        const wy = usageSummary?.[y.id]?.tokensWeek ?? 0;
        const diff = mode === "remaining_desc" ? wx - wy : wy - wx;
        if (diff) return diff;
        return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
      }
      const diff =
        mode === "remaining_desc"
          ? y.effectiveRemaining - x.effectiveRemaining
          : x.effectiveRemaining - y.effectiveRemaining;
      if (diff) return diff;
      const expDiff = Number(isExpiredWithLastKnown(x)) - Number(isExpiredWithLastKnown(y));
      if (expDiff) return expDiff;
      return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
    }
    if (mode === "soonest_reset") {
      const bx = isBrokenAccount(x) ? 1 : 0;
      const by = isBrokenAccount(y) ? 1 : 0;
      if (bx !== by) return bx - by;
      const r = soonestResetAt(x, nowSec) - soonestResetAt(y, nowSec);
      if (r) return r;
      return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
    }

    // smart (default)
    const tx = accountHealthTier(x, healthCtx);
    const ty = accountHealthTier(y, healthCtx);
    if (tx !== ty) return tx - ty;
    if (tx === 2) {
      // Local-usage-only accounts (no official %): lighter 7-day usage first (25M buckets prevent jitter),
      // then quiet 5h window first, then manual order.
      const sx = usageSummary?.[x.id];
      const sy = usageSummary?.[y.id];
      const bx = Math.floor((sx?.tokensWeek ?? 0) / LOCAL_TOKENS_BUCKET);
      const by = Math.floor((sy?.tokensWeek ?? 0) / LOCAL_TOKENS_BUCKET);
      if (bx !== by) return bx - by;
      const hx = (sx?.tokens5h ?? 0) > 0 ? 1 : 0;
      const hy = (sy?.tokens5h ?? 0) > 0 ? 1 : 0;
      if (hx !== hy) return hx - hy;
    } else if (tx === 3) {
      const r = recoverAt(x) - recoverAt(y);
      if (r) return r;
    } else if (tx < 2) {
      const b = Math.floor(y.effectiveRemaining / 10) - Math.floor(x.effectiveRemaining / 10);
      if (b) return b;
      // Within the same 10% step, live accounts precede idle-expired last-known accounts (DC-07).
      const expDiff = Number(isExpiredWithLastKnown(x)) - Number(isExpiredWithLastKnown(y));
      if (expDiff) return expDiff;
    }
    return (manual.get(x.id) ?? 0) - (manual.get(y.id) ?? 0);
  });
}
