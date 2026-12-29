// Quota providers — pure Node.js parity with src-tauri/src/providers/{claude,antigravity,codex}.rs.
// Strictly read-only: never writes credential files; Antigravity reads T3's usage cache only.

import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

const CLAUDE_USAGE_URL = "https://api.anthropic.com/api/oauth/usage";
const CLAUDE_BETA_HEADER = "oauth-2025-04-20";
const CODEX_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
const USER_AGENT = "t3-deskcat/0.2.0";
const FETCH_TIMEOUT_MS = 20_000;
const LOG_TAIL_BYTES = 64 * 1024;

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function parseRfc3339(str) {
  if (typeof str !== "string" || !str.trim()) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function parseRetryAfter(headers, now) {
  const raw = headers.get("retry-after");
  if (!raw) return null;
  const n = Number(raw.trim());
  if (Number.isFinite(n) && n >= 0) return Math.floor(n);
  const dt = Date.parse(raw);
  if (Number.isFinite(dt)) return Math.max(0, Math.floor(dt / 1000) - now);
  return null;
}

function errorAccount(id, provider, name, now, status, msg, plan = null) {
  return {
    id,
    provider,
    name,
    plan,
    effectiveRemaining: 0,
    primaryWindows: [],
    extraWindows: [],
    status,
    error: msg,
    updatedAt: now,
  };
}

// ============================================================================
// Claude Code
// ============================================================================

function formatClaudePlan(raw) {
  switch (String(raw ?? "").trim().toLowerCase()) {
    case "max": return "Max";
    case "pro": return "Pro";
    case "team": return "Team";
    case "enterprise": return "Enterprise";
    default: return String(raw ?? "").trim() || null;
  }
}

function claudeWindowId(label) {
  if (label === "5h") return "5h";
  if (label === "Wk") return "weekly";
  if (label === "Wk Sonnet") return "weekly-sonnet";
  if (label === "Wk Opus") return "weekly-opus";
  return label.toLowerCase().replace(/\s+/g, "-");
}

function parseClaudeWindow(label, block) {
  if (!block || typeof block !== "object") return null;
  const used = Number(block.utilization);
  if (!Number.isFinite(used)) return null;
  const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));
  return {
    id: claudeWindowId(label),
    label,
    remainingPercent: remaining,
    ...(remaining === 100 && used !== 0 ? { unconfirmedFull: true } : {}),
    resetAt: parseRfc3339(block.resets_at),
  };
}

function scopedClaudeLimits(body, existing) {
  const out = [];
  const limits = Array.isArray(body?.limits) ? body.limits : [];
  for (const l of limits) {
    const model = typeof l?.scope?.model?.display_name === "string" ? l.scope.model.display_name.trim() : "";
    if (!model) continue;
    const used = Number(l.percent);
    if (!Number.isFinite(used)) continue;
    const span = l.group === "session" ? "5h" : "Wk";
    const spanId = span === "5h" ? "5h" : "weekly";
    const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const label = `${span} ${model}`;
    if (existing.some((w) => w.label === label) || out.some((w) => w.label === label)) continue;
    out.push({
      id: `${spanId}-${slug}`,
      label,
      remainingPercent: Math.max(0, Math.min(100, Math.round(100 - used))),
      ...(used !== 0 && used <= 0.5 ? { unconfirmedFull: true } : {}),
      resetAt: parseRfc3339(l.resets_at),
    });
  }
  return out;
}

function buildClaudeQuota(id, name, plan, body, updatedAt) {
  const windows = [];
  const w5 = parseClaudeWindow("5h", body?.five_hour);
  if (w5) windows.push(w5);
  const wk = parseClaudeWindow("Wk", body?.seven_day);
  if (wk) windows.push(wk);
  const effective = windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : 0;

  const wSonnet = parseClaudeWindow("Wk Sonnet", body?.seven_day_sonnet);
  if (wSonnet) windows.push(wSonnet);
  const wOpus = parseClaudeWindow("Wk Opus", body?.seven_day_opus);
  if (wOpus) windows.push(wOpus);
  windows.push(...scopedClaudeLimits(body, windows));

  return {
    id,
    provider: "claude",
    name,
    plan,
    effectiveRemaining: effective,
    primaryWindows: windows,
    extraWindows: [],
    status: "ok",
    error: null,
    updatedAt,
  };
}

/**
 * Non-secret structural liveness check for a Claude `.credentials.json` file.
 * Returns `"missing" | "logged_out" | "expired" | "valid" | "corrupt"`.
 * Never retains, logs, or returns any token or email value.
 */
export function inspectClaudeCredentials(credentialsPath, now = nowSec()) {
  if (!credentialsPath) return "missing";
  let raw;
  try {
    raw = readFileSync(credentialsPath, "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? "missing" : "corrupt";
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "corrupt";
  }
  raw = "";
  const oauth = parsed?.claudeAiOauth;
  if (!oauth || typeof oauth !== "object" || Array.isArray(oauth)) return "logged_out";
  const accessToken = typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
  if (!accessToken) return "logged_out";
  const expiresAt = Number(oauth.expiresAt);
  parsed = null;
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now * 1000) {
    return "expired";
  }
  return "valid";
}

export function readLocalClaudeQuota(id, name, credentialsPath, minTimestamp, now) {
  if (inspectClaudeCredentials(credentialsPath, now) !== "valid") return null;
  const configDir = dirname(credentialsPath);
  const candidates = [join(configDir, ".claude.json")];
  if (basename(configDir) === ".claude") {
    candidates.push(join(dirname(configDir), ".claude.json"));
  }
  let plan = null;
  try {
    const parsed = JSON.parse(readFileSync(credentialsPath, "utf8"));
    if (parsed?.claudeAiOauth?.subscriptionType) {
      plan = formatClaudePlan(parsed.claudeAiOauth.subscriptionType);
    }
  } catch {}

  let best = null;
  for (const p of candidates) {
    let raw;
    try {
      raw = readFileSync(p, "utf8");
    } catch {
      continue;
    }
    if (!raw.includes("cachedUsageUtilization")) continue;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const block = parsed?.cachedUsageUtilization;
    if (!block || typeof block !== "object") continue;
    let fetchedAt = null;
    if (typeof block.fetchedAtMs === "number") fetchedAt = Math.floor(block.fetchedAtMs / 1000);
    else if (typeof block.fetchedAt === "number") {
      fetchedAt = block.fetchedAt > 10_000_000_000 ? Math.floor(block.fetchedAt / 1000) : Math.floor(block.fetchedAt);
    } else if (typeof block.fetchedAt === "string") {
      fetchedAt = parseRfc3339(block.fetchedAt);
    }
    if (!fetchedAt || fetchedAt <= 0 || fetchedAt > now + 120) continue;
    const body = block.utilization && typeof block.utilization === "object" ? block.utilization : block;
    const q = buildClaudeQuota(id, name, plan, body, Math.min(fetchedAt, now));
    if (!q.primaryWindows.length) continue;

    let changed = false;
    for (const w of q.primaryWindows) {
      if (w.resetAt != null && w.resetAt <= now) {
        w.unconfirmedFull = true;
        w.remainingPercent = 100;
        w.resetAt = null;
        changed = true;
      }
    }
    if (changed) {
      const main = q.primaryWindows.filter((w) => !w.label.includes(" "));
      if (main.length) q.effectiveRemaining = Math.min(...main.map((w) => w.remainingPercent));
    }
    if (q.updatedAt > minTimestamp && (!best || q.updatedAt > best.updatedAt)) {
      best = q;
    }
  }
  return best;
}

export async function fetchClaudeQuota(acc) {
  const now = nowSec();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(acc.filePath, "utf8"));
  } catch (err) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "error", `無法讀取憑證: ${err.message}`), networkHit: false, retryAfterSecs: null };
  }
  const oauth = parsed?.claudeAiOauth;
  if (!oauth || typeof oauth !== "object") {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "expired", "尚未登入 Claude Code"), networkHit: false, retryAfterSecs: null };
  }
  const accessToken = typeof oauth.accessToken === "string" ? oauth.accessToken.trim() : "";
  if (!accessToken) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "expired", "缺少 Access Token"), networkHit: false, retryAfterSecs: null };
  }
  const plan = oauth.subscriptionType ? formatClaudePlan(oauth.subscriptionType) : null;
  const expiresAt = Number(oauth.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now * 1000) {
    return {
      quota: errorAccount(acc.id, "claude", acc.name, now, "expired", "憑證過期（用一次即更新）", plan),
      networkHit: false,
      retryAfterSecs: null,
    };
  }

  let resp;
  try {
    resp = await fetch(CLAUDE_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "anthropic-beta": CLAUDE_BETA_HEADER,
        Accept: "application/json",
        "User-Agent": USER_AGENT,
      },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "error", `連線失敗: ${err.message}`, plan), networkHit: true, retryAfterSecs: null };
  }

  const retryAfter = parseRetryAfter(resp.headers, now);
  if (resp.status === 401 || resp.status === 403) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "expired", "授權過期，請重登", plan), networkHit: true, retryAfterSecs: null };
  }
  if (resp.status === 429 || resp.status === 503) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "cooldown", "429 冷卻中", plan), networkHit: true, retryAfterSecs: retryAfter };
  }
  if (!resp.ok) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "error", `HTTP ${resp.status}`, plan), networkHit: true, retryAfterSecs: null };
  }
  let body;
  try {
    body = await resp.json();
  } catch (err) {
    return { quota: errorAccount(acc.id, "claude", acc.name, now, "error", `解析回應失敗: ${err.message}`, plan), networkHit: true, retryAfterSecs: null };
  }
  return { quota: buildClaudeQuota(acc.id, acc.name, plan, body, now), networkHit: true, retryAfterSecs: null };
}

// ============================================================================
// Antigravity (T3 Code instances): read-only parse of T3's own provider cache
// `~/.t3/caches/<instance id>.json`. Only the top-level `usageLimits` object is
// extracted; `auth` and every other field are never decoded, kept or returned.
// No subprocess, no network, no credential file is ever read or copied.
// ============================================================================

const AG_MIN_VALID_RESET_TS = 946_684_800; // 2000-01-01T00:00:00Z
// T3 Code paused Antigravity limits on 2026-11-25 (PR #43026) and restored them on 2026-12-03
// via the official `agy usage --json` subcommand (agy >= 1.5.22). DeskCat reads T3's local
// cache file first and only supplements active accounts with its own throttled `agy` probes.
export const AG_NO_CACHE_MSG = "無官方額度（本機統計）";
export const AG_MAX_CACHE_AGE_SECS = 24 * 3600;

const T3_SIGNED_OUT_STATUSES = new Set([
  "unauthenticated",
  "not_authenticated",
  "not-authenticated",
  "signed_out",
  "signed-out",
  "logged_out",
  "logged-out",
  "disconnected",
  "none",
]);
const T3_EXPIRED_STATUSES = new Set(["expired", "invalid", "invalid_grant", "token_expired", "revoked"]);
const T3_SIGNED_OUT_MSG_RE =
  /\b(?:sign in|log in|not logged in|not signed in|unauthenticated|authentication required)\b|未登入|請先登入/i;
const T3_EXPIRED_MSG_RE = /\b(?:token expired|credential expired|invalid_grant)\b|授權過期|憑證過期/i;

/**
 * Classifies a parsed T3 Antigravity cache document's non-secret auth/availability status.
 * Returns `"logged_out" | "expired" | "valid"`. Never reads or retains `auth.token` or `auth.email`.
 */
export function classifyT3CacheAuthState(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return "valid";
  if (doc.auth === null) return "logged_out";
  if (doc.auth && typeof doc.auth === "object" && !Array.isArray(doc.auth) && typeof doc.auth.status === "string") {
    const st = doc.auth.status.trim().toLowerCase();
    if (T3_SIGNED_OUT_STATUSES.has(st)) return "logged_out";
    if (T3_EXPIRED_STATUSES.has(st)) return "expired";
  }
  const lim = doc.usageLimits;
  const windows = Array.isArray(lim?.windows) ? lim.windows : [];
  if (windows.length === 0 && lim?.unavailable && typeof lim.unavailable === "object") {
    const reason = typeof lim.unavailable.reason === "string" ? lim.unavailable.reason.trim().toLowerCase() : "";
    const msg = typeof lim.unavailable.message === "string" ? lim.unavailable.message.trim() : "";
    if (T3_SIGNED_OUT_STATUSES.has(reason) || reason === "auth_required") {
      return "logged_out";
    }
    if (T3_EXPIRED_STATUSES.has(reason)) {
      return "expired";
    }
    // `unsupported` means T3 does not expose limits for this instance (not signed out).
    if (!reason) {
      if (T3_SIGNED_OUT_MSG_RE.test(msg)) return "logged_out";
      if (T3_EXPIRED_MSG_RE.test(msg)) return "expired";
    }
  }
  return "valid";
}

/**
 * Non-secret file-level auth check for a T3 Antigravity cache file (`~/.t3/caches/<id>.json`).
 * Returns `"missing" | "unknown" | "logged_out" | "expired" | "valid"`.
 */
export function inspectT3AntigravityCache(cachePath) {
  if (!cachePath) return "missing";
  let raw;
  try {
    raw = readFileSync(cachePath, "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? "missing" : "unknown";
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch {
    return "unknown";
  }
  raw = "";
  const state = classifyT3CacheAuthState(doc);
  doc = null;
  return state;
}

/** Extracts only `usageLimits` from a parsed T3 cache document (everything else is dropped). */
export function pickT3UsageLimits(doc) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return null;
  const lim = doc.usageLimits;
  if (!lim || typeof lim !== "object" || Array.isArray(lim)) return null;
  const windows = Array.isArray(lim.windows) ? lim.windows.filter((w) => w && typeof w === "object") : [];
  const checkedAt = typeof lim.checkedAt === "string" ? lim.checkedAt : null;
  const unavailableMsg =
    lim.unavailable && typeof lim.unavailable === "object" && typeof lim.unavailable.message === "string"
      ? lim.unavailable.message.trim().slice(0, 200) || null
      : null;
  return { windows, checkedAt, unavailableMsg };
}

/**
 * Converts T3 `usageLimits.windows` into DeskCat quota windows.
 * `gemini-5h`/`gemini-weekly` -> primary `5h`/`Wk`; `3p-*` -> extra `3P 5h`/`3P Wk`;
 * any `*argon*` weekly -> extra `Argon Wk`. Any window whose `resetsAt` already passed
 * has reset to 100% (`resetAt: null`).
 */
export function parseT3UsageWindows(windows, now = nowSec()) {
  let gemini5h = null;
  let geminiWk = null;
  const extras = [];
  for (const w of windows ?? []) {
    if (!w || typeof w !== "object") continue;
    const wid = String(w.id ?? "").trim().toLowerCase();
    const used = typeof w.usedPercent === "number" ? w.usedPercent : Number.NaN;
    if (!wid || !Number.isFinite(used)) continue;
    const isWeekly = wid.endsWith("-weekly");
    const is5h = wid.endsWith("-5h");
    if (!isWeekly && !is5h) continue;
    let remaining = Math.min(100, Math.max(0, Math.round(100 - used)));
    let resetAt = parseRfc3339(typeof w.resetsAt === "string" ? w.resetsAt : null);
    if (resetAt != null && resetAt < AG_MIN_VALID_RESET_TS) resetAt = null;
    if (resetAt != null && resetAt <= now) {
      remaining = 100;
      resetAt = null;
    }
    const winTag = isWeekly ? "Wk" : "5h";
    const sample = { id: wid, remainingPercent: remaining, resetAt,
      ...(remaining === 100 && (used !== 0 || w.unconfirmedFull) ? { unconfirmedFull: true } : {}) };
    if (wid.includes("argon")) {
      if (isWeekly) extras.push({ ...sample, label: "Argon Wk" });
    } else if (wid.startsWith("3p")) {
      extras.push({ ...sample, label: `3P ${winTag}` });
    } else if (wid.startsWith("gemini")) {
      const win = { ...sample, label: winTag };
      if (isWeekly) {
        if (!geminiWk) geminiWk = win;
      } else if (!gemini5h) {
        gemini5h = win;
      }
    }
  }
  const primary = [];
  if (gemini5h) primary.push(gemini5h);
  if (geminiWk) primary.push(geminiWk);
  return { primary, extras };
}

/**
 * Builds an AccountQuota from a parsed T3 cache document (pure; used by tests too).
 * Windows past `resetsAt` roll over to 100%; caches older than a day become `stale` history.
 */
export function buildT3CacheQuota(id, name, doc, now = nowSec()) {
  const authState = classifyT3CacheAuthState(doc);
  const lim = pickT3UsageLimits(doc);
  if (authState === "expired" || authState === "logged_out") {
    const fallbackMsg = authState === "logged_out" ? "尚未登入 Antigravity" : "授權過期，請重登";
    return errorAccount(id, "antigravity", name, now, "expired", lim?.unavailableMsg ?? fallbackMsg);
  }
  const idle = (detail) =>
    errorAccount(id, "antigravity", name, now, "idle", detail ? `${AG_NO_CACHE_MSG}：${detail}` : AG_NO_CACHE_MSG);
  if (!lim) return idle(null);
  const checkedAt = parseRfc3339(lim.checkedAt);
  const { primary, extras } = parseT3UsageWindows(lim.windows, now);
  if (!primary.length && !extras.length) return idle(lim.unavailableMsg);
  // No (or future) observation time: the numbers cannot be dated, so they are not shown.
  if (checkedAt == null || checkedAt > now + 60) return idle(lim.unavailableMsg);
  const stale = now - checkedAt > AG_MAX_CACHE_AGE_SECS;
  const basis = primary.length ? primary : extras;
  return {
    id,
    provider: "antigravity",
    name,
    plan: null,
    effectiveRemaining: Math.min(...basis.map((w) => w.remainingPercent)),
    primaryWindows: primary,
    extraWindows: extras,
    status: stale ? "stale" : "ok",
    error: stale ? "顯示上次記錄的額度" : null,
    updatedAt: checkedAt,
    quotaSource: "t3_cache",
  };
}

/** Reads a T3 Antigravity instance quota from `acc.cachePath` (local file only, no network). */
export async function fetchAntigravityQuota(acc) {
  const now = nowSec();
  let doc = null;
  try {
    doc = JSON.parse(readFileSync(acc.cachePath ?? acc.filePath, "utf8"));
  } catch {
    doc = null; // missing / mid-write / unreadable -> honest "no cache yet", never 0% or 100%
  }
  const quota = buildT3CacheQuota(acc.id, acc.name, doc, now);
  doc = null;
  return { quota, networkHit: false, retryAfterSecs: null };
}

/** True when a T3 cache file holds fresh (<= 24h) non-empty `usageLimits.windows`. */
export function cacheHasFreshLimits(cachePath, now = nowSec()) {
  const checkedAt = readT3CacheUpdatedAt(cachePath, now);
  return checkedAt > 0 && now - checkedAt <= AG_MAX_CACHE_AGE_SECS;
}

/**
 * Returns the Unix-seconds `checkedAt` timestamp of a valid T3 Antigravity cache file
 * containing at least one usable quota window, or `0` when missing / invalid / future.
 * Local file read only (no network, no credential access).
 */
export function readT3CacheUpdatedAt(cachePath, now = nowSec()) {
  if (!cachePath) return 0;
  let doc = null;
  try {
    doc = JSON.parse(readFileSync(cachePath, "utf8"));
  } catch {
    return 0;
  }
  if (classifyT3CacheAuthState(doc) !== "valid") {
    doc = null;
    return 0;
  }
  const lim = pickT3UsageLimits(doc);
  doc = null;
  if (!lim) return 0;
  const checkedAt = parseRfc3339(lim.checkedAt);
  if (checkedAt == null || checkedAt <= 0 || checkedAt > now + 60) return 0;
  const { primary, extras } = parseT3UsageWindows(lim.windows, now);
  return primary.length > 0 || extras.length > 0 ? checkedAt : 0;
}

// ============================================================================
// Codex / ChatGPT
// ============================================================================

// A zero credit balance alone also occurs on usable subscription accounts.
export function codexBlock(limits) {
  const reason = String(limits?.rateLimitReachedType ?? limits?.rate_limit_reached_type ?? "").trim().toLowerCase();
  if (reason === "workspace_owner_credits_depleted") return "工作區點數用完";
  if (limits?.spendControlReached || limits?.spend_control_reached) return "支出已達上限";
  if (!["","none","ok"].includes(reason) || limits?.limit_reached || limits?.limitReached || limits?.allowed === false) return "用量已達上限";
  return null;
}

export function codexApiAllowed(body) {
  const rl = body?.rate_limit;
  return rl?.allowed === true && rl.limit_reached === false && !codexBlock(body) && !codexBlock(rl) &&
    [rl.primary_window, rl.secondary_window].every(w => Number.isFinite(w?.used_percent) &&
      w.used_percent >= 0 && w.used_percent < 100);
}

function formatCodexPlan(raw) {
  switch (String(raw ?? "").trim().toLowerCase()) {
    case "free": return "Free";
    case "plus": return "Plus";
    case "pro": return "Pro";
    case "team": return "Team";
    default: return String(raw ?? "").trim() || null;
  }
}

function codexWindowId(label) {
  if (label === "Wk") return "weekly";
  if (label === "Mo") return "monthly";
  return label.toLowerCase();
}

function jwtExpired(token, now) {
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const json = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof json?.exp === "number" && json.exp > 0 && json.exp <= now;
  } catch {
    return false;
  }
}

export function parseCodexWindow(block, fallbackLabel, now, isLocal = false) {
  if (!block || typeof block !== "object") return null;
  const used = Number(block.used_percent);
  if (!Number.isFinite(used)) return null;
  const remaining = Math.max(0, Math.min(100, Math.round(100 - used)));

  let label = fallbackLabel;
  if (isLocal) {
    const mins = Number(block.window_minutes);
    if (Number.isFinite(mins) && mins > 0) {
      if (mins % 1440 === 0) {
        const d = mins / 1440;
        label = d === 7 ? "Wk" : d === 30 ? "Mo" : `${d}d`;
      } else if (mins % 60 === 0) {
        label = `${mins / 60}h`;
      }
    }
  } else {
    const secs = Number(block.limit_window_seconds);
    if (Number.isFinite(secs) && secs > 0) {
      const mins = Math.floor((secs + 59) / 60);
      if (mins % 1440 === 0) {
        const d = mins / 1440;
        label = d === 7 ? "Wk" : d === 30 ? "Mo" : `${d}d`;
      } else if (mins % 60 === 0) {
        label = `${mins / 60}h`;
      }
    }
  }

  let resetAt = null;
  const ra = Number(block.resets_at ?? block.reset_at);
  if (Number.isFinite(ra) && ra > 0) resetAt = Math.floor(ra);
  else if (!isLocal && typeof block.reset_after_seconds === "number" && block.reset_after_seconds >= 0) {
    resetAt = now + Math.floor(block.reset_after_seconds);
  }

  return { id: codexWindowId(label), label, remainingPercent: remaining, resetAt,
    ...(remaining === 100 && (used !== 0 || block.used_percent == null) ? { unconfirmedFull: true } : {}) };
}

function readTail(filePath, maxBytes) {
  let fd;
  try {
    fd = openSync(filePath, "r");
    const size = statSync(filePath).size;
    const start = Math.max(0, size - maxBytes);
    const len = size - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const str = buf.toString("utf8");
    if (start > 0) {
      const nl = str.indexOf("\n");
      return nl >= 0 ? str.slice(nl + 1) : "";
    }
    return str;
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

/**
 * Non-secret structural liveness check for a Codex `auth.json` file.
 * Returns `"missing" | "logged_out" | "expired" | "valid" | "corrupt"`.
 * Never retains, logs, or returns any token value.
 */
export function inspectCodexAuth(authPath, now = nowSec()) {
  if (!authPath) return "missing";
  let raw;
  try {
    raw = readFileSync(authPath, "utf8");
  } catch (err) {
    return err?.code === "ENOENT" ? "missing" : "corrupt";
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return "corrupt";
  }
  raw = "";
  const tokens = parsed?.tokens;
  if (!tokens || typeof tokens !== "object" || Array.isArray(tokens)) return "logged_out";
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  if (!accessToken) return "logged_out";
  const expired = jwtExpired(accessToken, now);
  parsed = null;
  return expired ? "expired" : "valid";
}

export function readLocalCodexQuota(id, name, codexHome, minTimestamp, now, authPath = join(codexHome, "auth.json")) {
  if (inspectCodexAuth(authPath, now) !== "valid") return null;
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400 * 1000);
  const candidates = [];
  for (const d of [today, yesterday]) {
    const dir = join(
      codexHome,
      "sessions",
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    );
    let ents;
    try {
      ents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      if (!ent.name.endsWith(".jsonl")) continue;
      const p = join(dir, ent.name);
      try {
        candidates.push({ mtime: statSync(p).mtimeMs, p });
      } catch {}
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);

  let best = null;
  for (const { p } of candidates.slice(0, 3)) {
    const lines = readTail(p, LOG_TAIL_BYTES).split(/\r?\n/).reverse();
    for (const line of lines) {
      if (!line.includes("rate_limits") || !line.includes("token_count")) continue;
      let o;
      try { o = JSON.parse(line); } catch { continue; }
      if (o?.type !== "event_msg" || o?.payload?.type !== "token_count") continue;
      const rl = o.payload.rate_limits;
      if (!rl || typeof rl !== "object") continue;
      const ts = parseRfc3339(o.timestamp) ?? now;
      const plan = rl.plan_type ? formatCodexPlan(rl.plan_type) : null;
      const windows = [];
      const w1 = parseCodexWindow(rl.primary, "5h", now, true);
      if (w1) windows.push(w1);
      const w2 = parseCodexWindow(rl.secondary, "Wk", now, true);
      if (w2) windows.push(w2);
      if (!windows.length) continue;
      const q = {
        id,
        provider: "codex",
        dispatchBlock: codexBlock(rl),
        name,
        plan,
        effectiveRemaining: Math.min(...windows.map((w) => w.remainingPercent)),
        primaryWindows: windows,
        extraWindows: [],
        status: "ok",
        error: null,
        updatedAt: Math.min(ts, now),
      };
      if (q.updatedAt > minTimestamp && (!best || q.updatedAt > best.updatedAt)) {
        best = q;
      }
      break;
    }
  }
  return best;
}

export async function fetchCodexQuota(acc) {
  const now = nowSec();
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(acc.filePath, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT" && basename(acc.filePath) === "auth.json" && existsSync(dirname(acc.filePath))) {
      return { quota: errorAccount(acc.id, "codex", acc.name, now, "expired", "尚未登入 Codex / ChatGPT"), networkHit: false, retryAfterSecs: null };
    }
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "error", `無法讀取憑證: ${err.message}`), networkHit: false, retryAfterSecs: null };
  }
  const tokens = parsed?.tokens;
  if (!tokens || typeof tokens !== "object") {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "expired", "尚未登入 Codex / ChatGPT"), networkHit: false, retryAfterSecs: null };
  }
  const accessToken = typeof tokens.access_token === "string" ? tokens.access_token.trim() : "";
  if (!accessToken) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "expired", "缺少 Access Token"), networkHit: false, retryAfterSecs: null };
  }
  if (jwtExpired(accessToken, now)) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "expired", "授權過期，請重登"), networkHit: false, retryAfterSecs: null };
  }
  const headers = {
    Accept: "application/json",
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": USER_AGENT,
  };
  if (typeof tokens.account_id === "string" && tokens.account_id.trim()) {
    headers["ChatGPT-Account-Id"] = tokens.account_id.trim();
  }

  let resp;
  try {
    resp = await fetch(CODEX_USAGE_URL, { method: "GET", headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "error", `連線失敗: ${err.message}`), networkHit: true, retryAfterSecs: null };
  }
  const retryAfter = parseRetryAfter(resp.headers, now);
  if (resp.status === 401 || resp.status === 403) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "expired", "授權過期，請重登"), networkHit: true, retryAfterSecs: null };
  }
  if (resp.status === 429 || resp.status === 503) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "cooldown", `HTTP ${resp.status}`), networkHit: true, retryAfterSecs: retryAfter };
  }
  if (!resp.ok) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "error", `HTTP ${resp.status}`), networkHit: true, retryAfterSecs: null };
  }
  let body;
  try {
    body = await resp.json();
  } catch (err) {
    return { quota: errorAccount(acc.id, "codex", acc.name, now, "error", `解析回應失敗: ${err.message}`), networkHit: true, retryAfterSecs: null };
  }

  const plan = body?.plan_type ? formatCodexPlan(body.plan_type) : null;
  const rl = body?.rate_limit;
  const windows = [];
  const w1 = parseCodexWindow(rl?.primary_window, "5h", now, false);
  if (w1) windows.push(w1);
  const w2 = parseCodexWindow(rl?.secondary_window, "Wk", now, false);
  if (w2) windows.push(w2);
  const effective = windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : 0;
  return {
    apiAllowed: codexApiAllowed(body),
    quota: {
      id: acc.id,
      provider: "codex",
      dispatchBlock: codexBlock(body) ?? codexBlock(rl),
      name: acc.name,
      plan,
      effectiveRemaining: effective,
      primaryWindows: windows,
      extraWindows: [],
      status: "ok",
      error: null,
      updatedAt: now,
    },
    networkHit: true,
    retryAfterSecs: null,
  };
}
