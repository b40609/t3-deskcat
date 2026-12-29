import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { commitTmpSync } from "./atomic-write.mjs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AG_MAX_CACHE_AGE_SECS, parseT3UsageWindows } from "./providers.mjs";

export function observationConfigDir(env = process.env, home = homedir()) {
  return join(env.APPDATA ?? join(home, ".config"), "t3-deskcat");
}

export function observationPath(configDir, accountId, manual = false) {
  const match = /^ag:([a-zA-Z0-9_-]{1,120})$/.exec(accountId);
  if (!match || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(match[1])) return null;
  return join(configDir, "agy-observations", `agy-${match[1]}${manual ? ".official" : ""}.json`);
}

export function observationBindingPath(path) {
  return path.replace(/\.json$/, ".binding.json");
}

export function statusLineObservation(payload, expectedEmail, now = new Date(), previous = null) {
  if (payload?.product !== "antigravity" || typeof payload.email !== "string" ||
      payload.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) return null;
  const windows = [];
  const missing = new Set();
  for (const [id, window] of Object.entries(payload.quota ?? {})) {
    if (!/^(?:gemini(?:-[a-z0-9]+)*|3p)-(?:5h|weekly)$/.test(id)) continue;
    const remaining = window?.remaining_fraction;
    if (window?.disabled) continue;
    if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1)) {
      // Some CLI payloads omit a numeric percentage. Keep it unknown, including at reset.
      missing.add(id);
      continue;
    }
    const reset = typeof window.reset_time === "string" ? Date.parse(window.reset_time) : NaN;
    windows.push({ id, usedPercent: 100 * (1 - remaining), ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) });
  }
  if (!windows.length && !missing.size) return null;
  const hasNumericReading = windows.length > 0;
  if (missing.size && Array.isArray(previous?.windows)) {
    for (const window of previous.windows) {
      if (missing.has(window?.id) && Number.isFinite(window.usedPercent)) {
        const { id, usedPercent, resetsAt } = window;
        windows.push({ id, usedPercent, ...(typeof resetsAt === "string" ? { resetsAt } : {}) });
      }
    }
  }
  // An entirely missing reading does not renew the timestamp of retained values.
  const checkedAt = !hasNumericReading && windows.length && Number.isFinite(Date.parse(previous?.checkedAt))
    ? previous.checkedAt
    : now.toISOString();
  return { usageLimits: { checkedAt, windows, ...(missing.size ? { incomplete: true } : {}) } };
}

export function saveOfficialAntigravityObservation(configDir, quota) {
  const path = observationPath(configDir, quota.id, true);
  if (!path || quota.status !== "ok") throw new Error("無有效的官方額度");
  const windows = [...quota.primaryWindows, ...quota.extraWindows].map((window) => ({
    id: window.id,
    usedPercent: 100 - window.remainingPercent,
    ...(window.unconfirmedFull ? { unconfirmedFull: true } : {}),
    ...(window.resetAt != null ? { resetsAt: new Date(window.resetAt * 1000).toISOString() } : {}),
  }));
  if (!windows.length) throw new Error("官方未回傳額度");
  const checkedAt = new Date(quota.updatedAt * 1000).toISOString();
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify({ usageLimits: { checkedAt, windows } }), { mode: 0o600, flag: "wx" });
    commitTmpSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function readObservation(configDir, id, name, now, manual) {
  try {
    const path = observationPath(configDir, id, manual);
    if (!path) return null;
    const { usageLimits } = JSON.parse(readFileSync(path, "utf8"));
    const updatedAt = Date.parse(usageLimits?.checkedAt) / 1000;
    if (!Number.isFinite(updatedAt) || updatedAt > now + 60) return null;
    const { primary, extras } = parseT3UsageWindows(usageLimits.windows, now);
    const windows = [...primary, ...extras];
    if (!windows.length) return null;
    const stale = usageLimits.incomplete === true || now - updatedAt > AG_MAX_CACHE_AGE_SECS;
    return {
      id, name, provider: "antigravity", plan: null,
      effectiveRemaining: Math.min(...(primary.length ? primary : extras).map((window) => window.remainingPercent)),
      primaryWindows: primary, extraWindows: extras, status: stale ? "stale" : "ok",
      updatedAt, quotaSource: manual ? "agy_usage" : "agy_statusline", error: stale ? "顯示上次記錄的額度" : null,
    };
  } catch {
    return null;
  }
}

export function readAntigravityObservation(configDir, id, name, now) {
  const manual = readObservation(configDir, id, name, now, true);
  const passive = readObservation(configDir, id, name, now, false);
  if (manual && (!passive || manual.updatedAt >= passive.updatedAt)) return manual;
  return passive;
}

function rolloverQuotaWindows(quota, now) {
  let changed = false;
  const rollover = (list) =>
    (list ?? []).map((w) => {
      if (w.resetAt != null && w.resetAt <= now) {
        changed = true;
        return { ...w, remainingPercent: 100, resetAt: null, unconfirmedFull: true };
      }
      return w;
    });
  const primaryWindows = rollover(quota.primaryWindows);
  const extraWindows = rollover(quota.extraWindows);
  if (!changed) return quota;
  const basis = primaryWindows.length ? primaryWindows : extraWindows;
  const plain = basis.filter((w) => !w.label?.includes(" "));
  const pool = plain.length ? plain : basis;
  const effectiveRemaining = pool.length ? Math.min(...pool.map((w) => w.remainingPercent)) : quota.effectiveRemaining;
  return { ...quota, primaryWindows, extraWindows, effectiveRemaining };
}

export function historicalAntigravityQuota(quota, name, now = Math.floor(Date.now() / 1000)) {
  if (!quota?.primaryWindows?.length && !quota?.extraWindows?.length) return null;
  const rolled = rolloverQuotaWindows(quota, now);
  return { ...rolled, name, status: "stale", error: "顯示上次記錄的額度", quotaSource: rolled.quotaSource ?? "deskcat_history" };
}

/** True when an Antigravity observation is older than a day. */
export function antigravityOutdated(quota, now) {
  return now - (quota?.updatedAt ?? 0) > AG_MAX_CACHE_AGE_SECS;
}

/**
 * Cached-view rule for Antigravity: any window past its reset rolls back to 100% (`resetAt: null`);
 * an observation older than a day becomes `stale` history.
 */
export function antigravityCachedView(quota, now) {
  const rolled = rolloverQuotaWindows(quota, now);
  if (rolled.status !== "ok" || !antigravityOutdated(rolled, now)) return rolled;
  return { ...rolled, status: "stale", error: "顯示上次記錄的額度" };
}
