// Single source of truth for account recommendation ("picks") across the Node web server
// (`server/index.mjs` panel picks + PowerShell HUD), the desktop HUD widget (`src/focus.ts`),
// and — by strict mirroring plus the shared fixture `shared/ranking-fixtures.json` — the Rust
// engine `src-tauri/src/ranking.rs` (Tauri panel picks and `quota_v1.json`).
//
// Pure functions only: zero DOM access, zero globals, no implicit Date.now(). All text is
// returned as zh-TW i18n keys plus raw parameters so each surface localizes and formats
// times (countdown vs. clock time) its own way while choosing exactly the same accounts and tags.

import { isLocalUsageOnly, isUsableAccount, riskKey } from "./account-health.mjs";

export const STRATEGIES = Object.freeze([
  "most_left",
  "use_before_reset_weekly",
  "use_before_reset_5h",
  "risk_first",
  "soonest_reset",
  "pinned",
]);

export const PROVIDER_ORDER = Object.freeze(["claude", "antigravity", "codex"]);

const WEEKLY_IMMINENT_SECS = 48 * 3600;
const SHORT_IMMINENT_SECS = 90 * 60;
const WEEKLY_TIME_BUCKET_SECS = 12 * 3600;
const SHORT_TIME_BUCKET_SECS = 30 * 60;
const SOON_RESET_SECS = 30 * 60;
const MAX_TS = Number.MAX_SAFE_INTEGER;

/** Text shown for accounts that only have local token statistics (no official %), P2-5. */
export const LOCAL_ONLY_TAG = "本機統計";
export const LOCAL_ONLY_REASON = "無官方額度（本機統計）";

/** Rust-compatible Unicode scalar value (UTF-8) string compare, matching `str::cmp`. */
function cmpStr(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const ca = a.codePointAt(i);
    const cb = b.codePointAt(j);
    if (ca !== cb) return ca < cb ? -1 : 1;
    i += ca > 0xffff ? 2 : 1;
    j += cb > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
}

/** Display name (Unicode-trimmed alias when set, otherwise original name), mirroring Rust `AppSettings::display_name`. */
export function accountDisplayName(acc, accountPrefs) {
  const alias = accountPrefs?.[acc?.id]?.alias;
  if (typeof alias === "string") {
    const trimmed = alias.replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    if (trimmed) return trimmed;
  }
  return acc?.name ?? "";
}

/**
 * Filters out disabled / hidden accounts and replaces each account's `name` with its display alias
 * before ranking — matching Rust `recompute_snapshot_metrics` so ties break identically on every
 * surface (P2-6). Never mutates the input array or objects.
 */
export function prepareRankableAccounts(accounts, settings = {}) {
  const prefs = settings?.accountPrefs;
  return (Array.isArray(accounts) ? accounts : [])
    .filter((a) => !a.t3Disabled && !prefs?.[a.id]?.hidden)
    .map((a) => {
      const name = accountDisplayName(a, prefs);
      return name === a.name ? a : { ...a, name };
    });
}

function lowerName(acc) {
  return String(acc?.name ?? "").toLowerCase();
}

function windowsOf(acc) {
  return Array.isArray(acc?.primaryWindows) ? acc.primaryWindows : [];
}

function isPlain(w) {
  return !String(w?.label ?? "").includes(" ");
}

function clampPct(v) {
  const n = Number(v);
  return Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));
}

/** Migrates legacy strategy identifiers; unknown values fall back to `most_left` (Rust `normalize_strategy`). */
export function normalizeStrategy(raw) {
  if (raw === "use_before_reset") return "use_before_reset_weekly";
  return STRATEGIES.includes(raw) ? raw : "most_left";
}

/** Window length in seconds from its label (Rust `window_duration_secs`). */
export function windowDurationSecs(label) {
  const s = String(label ?? "");
  if (s === "5h" || s.endsWith(" 5h")) return 5 * 3600;
  if (s === "Wk" || s.endsWith(" Wk")) return 7 * 86400;
  if (s === "Mo" || s.endsWith(" Mo")) return 30 * 86400;
  const parts = s.split(/\s+/).filter(Boolean);
  const last = parts.length ? parts[parts.length - 1] : s;
  const m = /^(\d+)([hd])$/.exec(last);
  if (m) return Number(m[1]) * (m[2] === "h" ? 3600 : 86400);
  return null;
}

/** Tightest plain window (falls back to any window), first one on ties (Rust `binding_window`). */
export function bindingWindow(acc) {
  const all = windowsOf(acc);
  const plain = all.filter(isPlain);
  const pool = plain.length ? plain : all;
  let best = null;
  for (const w of pool) {
    if (!best || w.remainingPercent < best.remainingPercent) best = w;
  }
  return best;
}

function findMainWindow(acc, isWeekly) {
  return windowsOf(acc).filter(isPlain).find((w) => {
    const d = windowDurationSecs(w.label);
    return d != null && (isWeekly ? d >= 2 * 86400 : d < 2 * 86400);
  }) ?? null;
}

function windowPercent(acc, label) {
  const w = windowsOf(acc).find((x) => x.label === label);
  return w ? w.remainingPercent : acc.effectiveRemaining;
}

/** Ascending comparator (Rust `compare_most_left`): use `compareMostLeft(b, a)` for "most left first". */
export function compareMostLeft(a, b) {
  return (
    a.effectiveRemaining - b.effectiveRemaining ||
    windowPercent(a, "5h") - windowPercent(b, "5h") ||
    windowPercent(a, "Wk") - windowPercent(b, "Wk") ||
    cmpStr(lowerName(b), lowerName(a))
  );
}

/** Reset-aware evaluation of the weekly (`isWeekly`) or 5h pool (Rust `eval_reset_window`). */
export function evalResetWindow(acc, isWeekly, now) {
  const eff = clampPct(acc.effectiveRemaining);
  const w = findMainWindow(acc, isWeekly);
  if (!w) {
    return { hasWindow: false, imminent: false, urgency: 0, resetAt: null, leftSecs: MAX_TS, windowPct: eff, spendablePct: 0 };
  }
  if (w.resetAt == null || !(w.resetAt > now)) {
    return {
      hasWindow: false,
      imminent: false,
      urgency: 0,
      resetAt: null,
      leftSecs: MAX_TS,
      windowPct: clampPct(w.remainingPercent),
      spendablePct: 0,
    };
  }
  const leftSecs = w.resetAt - now;
  const windowPct = clampPct(w.remainingPercent);
  const spendablePct = Math.min(windowPct, eff);
  const imminent = spendablePct >= 10 && leftSecs <= (isWeekly ? WEEKLY_IMMINENT_SECS : SHORT_IMMINENT_SECS);
  const urgency = imminent ? spendablePct / Math.max(0.1, leftSecs / 3600) : 0;
  return { hasWindow: true, imminent, urgency, resetAt: w.resetAt, leftSecs, windowPct, spendablePct };
}

/** Descending comparator for the two use-before-reset strategies (Rust `compare_reset_strategy`). */
export function compareResetStrategy(a, b, isWeekly, now) {
  const ea = evalResetWindow(a, isWeekly, now);
  const eb = evalResetWindow(b, isWeekly, now);
  const aOk = ea.hasWindow && ea.spendablePct >= 10 ? 1 : 0;
  const bOk = eb.hasWindow && eb.spendablePct >= 10 ? 1 : 0;
  if (bOk !== aOk) return bOk - aOk;
  const aImm = ea.imminent ? 1 : 0;
  const bImm = eb.imminent ? 1 : 0;
  if (bImm !== aImm) return bImm - aImm;
  if (ea.imminent && eb.imminent) {
    if (eb.urgency !== ea.urgency) return eb.urgency - ea.urgency;
  } else if (aOk && bOk) {
    const bucket = isWeekly ? WEEKLY_TIME_BUCKET_SECS : SHORT_TIME_BUCKET_SECS;
    const ba = Math.floor(ea.leftSecs / bucket);
    const bb = Math.floor(eb.leftSecs / bucket);
    if (ba !== bb) return ba - bb;
    if (eb.spendablePct !== ea.spendablePct) return eb.spendablePct - ea.spendablePct;
    if (ea.leftSecs !== eb.leftSecs) return ea.leftSecs - eb.leftSecs;
  }
  return compareMostLeft(b, a);
}

/** Earliest future reset among plain windows, or null (Rust `soonest_reset_ts`). */
export function soonestResetTs(acc, now) {
  let best = null;
  for (const w of windowsOf(acc)) {
    if (!isPlain(w) || w.resetAt == null || !(w.resetAt > now)) continue;
    if (best == null || w.resetAt < best) best = w.resetAt;
  }
  return best;
}

function soonResetBonus(acc, now) {
  const r = bindingWindow(acc)?.resetAt;
  return r != null && r > now && r - now <= SOON_RESET_SECS && acc.effectiveRemaining >= 10 ? 1 : 0;
}

function compareRiskFirst(a, b, forecasts, now) {
  const ra = riskKey(a, forecasts, now);
  const rb = riskKey(b, forecasts, now);
  return rb[0] - ra[0] || rb[1] - ra[1] || rb[2] - ra[2] || cmpStr(lowerName(a), lowerName(b));
}

/** Sorts a candidate pool best-first for a (normalized) strategy (Rust `rank_pool`). Never mutates `pool`. */
export function rankPool(pool, strategy, forecasts, now) {
  const s = normalizeStrategy(strategy);
  const list = [...pool];
  if (s === "use_before_reset_weekly") {
    list.sort((a, b) => compareResetStrategy(a, b, true, now));
  } else if (s === "use_before_reset_5h") {
    list.sort((a, b) => compareResetStrategy(a, b, false, now));
  } else if (s === "risk_first") {
    list.sort((a, b) => compareRiskFirst(a, b, forecasts ?? {}, now));
  } else if (s === "soonest_reset") {
    list.sort((a, b) => (soonestResetTs(a, now) ?? MAX_TS) - (soonestResetTs(b, now) ?? MAX_TS) || compareMostLeft(b, a));
  } else {
    list.sort((a, b) => soonResetBonus(b, now) - soonResetBonus(a, now) || compareMostLeft(b, a));
  }
  return list;
}

/**
 * Candidate eligibility per strategy (Rust `eligible_for_strategy`):
 * - risk_first / pinned: every account (risk radar must see broken ones too)
 * - soonest_reset: usable OR in rate-limit cooldown (recovery watch includes exhausted accounts)
 * - positive strategies: usable with remaining quota above 0
 */
export function eligibleForStrategy(acc, strategy) {
  const s = normalizeStrategy(strategy);
  if (s === "risk_first" || s === "pinned") return true;
  if (s === "soonest_reset") return isUsableAccount(acc) || acc.status === "cooldown";
  return isUsableAccount(acc) && acc.effectiveRemaining > 0;
}

/** Positive strategies prefer live accounts over expired-with-last-known ones (only when any live remain). */
export function preferLive(pool, strategy) {
  const s = normalizeStrategy(strategy);
  if (s !== "most_left" && s !== "use_before_reset_weekly" && s !== "use_before_reset_5h") return pool;
  const live = pool.filter((a) => a.status !== "expired");
  return live.length ? live : pool;
}

function providerFilterOf(raw) {
  return PROVIDER_ORDER.includes(raw) ? raw : null;
}

function effectiveStrategyOf(raw) {
  const s = normalizeStrategy(raw);
  return s === "pinned" ? "most_left" : s;
}

/**
 * Shared prelude: optional active pin, then the user's pinned list. Returns `{ out, taken, done }`.
 * - pinActive pins the active account whatever its health (Rust parity, P2-6).
 * - "pinned" falls back to most_left when none of the pinned ids is visible (an active pin alone
 *   does not count as "user pinned something").
 */
function pinnedPrelude(scoped, cfg, limit, stopWhenFull) {
  const out = [];
  const taken = new Set();
  if (cfg.pinActive && cfg.activeId) {
    const acc = scoped.find((a) => a.id === cfg.activeId);
    if (acc) {
      out.push({ acc, strategy: normalizeStrategy(cfg.strategy), isActive: true });
      taken.add(acc.id);
      if (stopWhenFull && out.length >= limit) return { out, taken, done: true };
    }
  }
  if (normalizeStrategy(cfg.strategy) === "pinned") {
    let added = 0;
    for (const pid of Array.isArray(cfg.pinnedIds) ? cfg.pinnedIds : []) {
      if (taken.has(pid)) continue;
      const acc = scoped.find((a) => a.id === pid);
      if (!acc) continue;
      out.push({ acc, strategy: "pinned", isActive: false });
      taken.add(acc.id);
      added += 1;
      if (out.length >= limit) break;
    }
    if (added > 0) return { out, taken, done: true };
  }
  return { out, taken, done: false };
}

/**
 * Panel recommendation selection (Rust `compute_ranked_picks`).
 * `cfg`: { strategy, scope: "per_provider"|"global", count (1..6), pinActive, activeId, pinnedIds, providerFilter }.
 * Returns ordered `[{ acc, strategy, isActive }]`; feed each entry to `describePick`.
 */
export function selectRankedPicks(accounts, forecasts, cfg = {}, now = 0) {
  const limit = Math.max(1, Math.min(6, Math.trunc(Number(cfg.count ?? 1)) || 1));
  const prov = providerFilterOf(cfg.providerFilter);
  const scoped = (Array.isArray(accounts) ? accounts : []).filter((a) => !prov || a.provider === prov);
  const scope = prov ? "global" : cfg.scope === "global" ? "global" : "per_provider";
  const pre = pinnedPrelude(scoped, cfg, limit, scope === "global");
  if (pre.done) return pre.out;
  const { out, taken } = pre;
  const eff = effectiveStrategyOf(cfg.strategy);

  if (scope === "per_provider") {
    for (const p of PROVIDER_ORDER) {
      const elig = scoped.filter((a) => a.provider === p && !taken.has(a.id) && eligibleForStrategy(a, eff));
      if (!elig.length) continue;
      for (const acc of rankPool(preferLive(elig, eff), eff, forecasts, now).slice(0, limit)) {
        out.push({ acc, strategy: eff, isActive: false });
        taken.add(acc.id);
      }
    }
  } else {
    const elig = scoped.filter((a) => !taken.has(a.id) && eligibleForStrategy(a, eff));
    for (const acc of rankPool(preferLive(elig, eff), eff, forecasts, now)) {
      if (out.length >= limit) break;
      out.push({ acc, strategy: eff, isActive: false });
      taken.add(acc.id);
    }
  }
  return out;
}

/**
 * Desktop HUD selection shared by the Tauri pet (`src/focus.ts`) and the web HUD (`get_hud_data`).
 * Same candidates / order / tags as `selectRankedPicks`; differs only in slot filling:
 * - `count` is the total number of HUD slots (1..4); a single slot always ranks globally.
 * - per_provider round-robins one account per provider (the active account's provider goes last)
 *   so a multi-slot HUD shows diverse providers.
 * - when no account qualifies, the first remaining account is shown with risk_first wording.
 */
export function selectHudPicks(accounts, forecasts, cfg = {}, now = 0) {
  const visible = Array.isArray(accounts) ? accounts : [];
  if (!visible.length) return [];
  const count = Math.max(1, Math.min(4, Math.trunc(Number(cfg.count ?? 1)) || 1));
  const scope = count >= 2 && cfg.scope === "per_provider" ? "per_provider" : "global";
  const pre = pinnedPrelude(visible, cfg, count, true);
  if (pre.done) return pre.out;
  const { out, taken } = pre;
  const eff = effectiveStrategyOf(cfg.strategy);
  const eligible = (a) => !taken.has(a.id) && eligibleForStrategy(a, eff);

  if (scope === "per_provider") {
    const activeProv = out.find((e) => e.isActive)?.acc.provider;
    const provs = activeProv ? [...PROVIDER_ORDER.filter((p) => p !== activeProv), activeProv] : [...PROVIDER_ORDER];
    const queues = provs
      .map((p) => rankPool(preferLive(visible.filter((a) => a.provider === p && eligible(a)), eff), eff, forecasts, now))
      .filter((q) => q.length > 0);
    let idx = 0;
    while (out.length < count && queues.some((q) => q.length > 0)) {
      const q = queues[idx % queues.length];
      idx += 1;
      const next = q.shift();
      if (!next || taken.has(next.id)) continue;
      out.push({ acc: next, strategy: eff, isActive: false });
      taken.add(next.id);
    }
  } else {
    for (const acc of rankPool(preferLive(visible.filter(eligible), eff), eff, forecasts, now)) {
      if (out.length >= count) break;
      out.push({ acc, strategy: eff, isActive: false });
      taken.add(acc.id);
    }
  }

  if (out.length === 0) {
    const fallback = visible.find((a) => !taken.has(a.id));
    if (fallback) out.push({ acc: fallback, strategy: "risk_first", isActive: false });
  }
  return out;
}

/** Plain-window summary ("5h 50% / Wk 70%"), "剩餘 N%" without windows, or the local-only note (Rust `build_default_reason`). */
export function defaultReason(acc) {
  if (isLocalUsageOnly(acc)) return { key: LOCAL_ONLY_REASON, params: {}, isDefault: true };
  const all = windowsOf(acc);
  if (!all.length) return { key: "剩餘 {p}%", params: { p: acc.effectiveRemaining }, isDefault: true };
  const text = all.filter(isPlain).map((w) => `${w.label} ${w.remainingPercent}%`).join(" / ");
  return { key: "{windows}", params: { windows: text }, isDefault: true };
}

/**
 * Tag, tone kind, reason, and reset metadata for one selected account (Rust `build_pick`).
 * `reason` = `{ key, params, whenAt?, isDefault? }`: `key` is a zh-TW i18n key whose `{when}`
 * placeholder is filled from `whenAt` (unix seconds) by the caller (countdown or clock time).
 * `kind` ∈ live | good | waste | risk | reset | pin | local (HUD pill / panel tone).
 */
export function describePick(acc, strategy, isActive, forecasts, now) {
  let resetAt = bindingWindow(acc)?.resetAt ?? null;
  if (resetAt != null && !(resetAt > now)) resetAt = null;
  let useBeforeReset = false;
  const localOnly = isLocalUsageOnly(acc);
  const note =
    acc.status === "expired" ? "憑證過期 · 上次額度"
      : acc.status === "idle" && !localOnly ? "閒置 · 上次額度"
        : null;
  const base = { resetAt, useBeforeReset, note };
  if (isActive) return { ...base, tag: "使用中", kind: "live", reason: defaultReason(acc) };

  const s = normalizeStrategy(strategy);
  if (s === "use_before_reset_weekly" || s === "use_before_reset_5h") {
    const isWeekly = s === "use_before_reset_weekly";
    const ev = evalResetWindow(acc, isWeekly, now);
    if (ev.hasWindow && ev.spendablePct >= 10) {
      useBeforeReset = ev.imminent;
      return {
        resetAt: ev.resetAt,
        useBeforeReset,
        note,
        tag: ev.imminent ? (isWeekly ? "週將重設" : "5h 將重設") : "較早重設",
        kind: ev.imminent ? "waste" : "reset",
        reason: {
          key: isWeekly ? "週額度剩 {p}%，{when}重設" : "5 小時剩 {p}%，{when}重設",
          params: { p: ev.windowPct },
          whenAt: ev.resetAt,
        },
      };
    }
    return { ...base, tag: "充裕", kind: "good", reason: defaultReason(acc) };
  }
  if (s === "risk_first") {
    if (acc.status === "cooldown") return { ...base, tag: "受限", kind: "risk", reason: { key: "限流冷卻中", params: {} } };
    if (acc.status === "expired") return { ...base, tag: "過期", kind: "risk", reason: { key: "憑證過期（用一次即更新）", params: {} } };
    if (localOnly) return { ...base, tag: LOCAL_ONLY_TAG, kind: "local", reason: { key: LOCAL_ONLY_REASON, params: {} } };
    if (acc.effectiveRemaining <= 0) return { ...base, tag: "用盡", kind: "risk", reason: { key: "已用完", params: {} } };
    const fc = forecasts?.[acc.id];
    if (fc) {
      return { ...base, tag: "偏低", kind: "risk", reason: { key: "預計 {when} 用完", params: {}, whenAt: Math.max(fc.exhaustAt, now + 60) } };
    }
    return { ...base, tag: "偏低", kind: "risk", reason: { key: "剩 {p}%", params: { p: acc.effectiveRemaining } } };
  }
  if (s === "soonest_reset") {
    const soon = soonestResetTs(acc, now);
    return {
      resetAt: soon,
      useBeforeReset,
      note,
      tag: "最快重設",
      kind: "reset",
      reason: soon != null ? { key: "{when}重設", params: {}, whenAt: soon } : defaultReason(acc),
    };
  }
  if (s === "pinned") return { ...base, tag: "固定", kind: "pin", reason: defaultReason(acc) };

  // most_left: an imminent (<= 30 min) reset with >= 10% left is promoted and tagged.
  const bind = bindingWindow(acc);
  if (soonResetBonus(acc, now)) {
    const r = bind.resetAt;
    const isWeekly = (windowDurationSecs(bind.label) ?? 0) >= 2 * 86400;
    return {
      resetAt: r,
      useBeforeReset: true,
      note,
      tag: isWeekly ? "週將重設" : "5h 將重設",
      kind: "waste",
      reason: { key: "{n} 分後重設", params: { n: Math.max(1, Math.floor((r - now + 59) / 60)) } },
    };
  }
  return { ...base, tag: "充裕", kind: "good", reason: defaultReason(acc) };
}

/** zh-TW countdown ("12 分鐘後" / "3 小時後" / "2 天後"), Rust `format_countdown` rounding. */
export function formatCountdown(secs) {
  const s = Math.max(60, Math.trunc(secs));
  if (s < 3600) return `${Math.floor((s + 59) / 60)} 分鐘後`;
  if (s < 48 * 3600) return `${Math.floor((s + 1800) / 3600)} 小時後`;
  return `${Math.floor((s + 43200) / 86400)} 天後`;
}

/**
 * Renders a `describePick` reason. `translate(key)` localizes the template (identity = zh-TW);
 * `when(ts)` formats `{when}` (defaults to the zh-TW countdown from `now`).
 */
export function formatReason(reason, { now = 0, translate = (k) => k, when } = {}) {
  if (!reason) return "";
  const fmtWhen = when ?? ((ts) => formatCountdown(ts - now));
  let out = translate(reason.key);
  const params = { ...(reason.params ?? {}) };
  if (reason.whenAt != null) params.when = fmtWhen(reason.whenAt);
  for (const [k, v] of Object.entries(params)) out = out.split(`{${k}}`).join(String(v));
  return out;
}
