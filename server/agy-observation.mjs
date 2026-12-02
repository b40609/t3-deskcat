import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AG_MAX_CACHE_AGE_SECS, parseT3UsageWindows } from "./providers.mjs";

export function observationPath(configDir, accountId) {
  const match = /^ag:([a-zA-Z0-9_-]{1,120})$/.exec(accountId);
  if (!match || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(match[1])) return null;
  return join(configDir, "agy-observations", `agy-${match[1]}.json`);
}

export function statusLineObservation(payload, expectedEmail, now = new Date()) {
  if (payload?.product !== "antigravity" || typeof payload.email !== "string" ||
      payload.email.trim().toLowerCase() !== expectedEmail.trim().toLowerCase()) return null;
  const windows = [];
  let incomplete = false;
  for (const [id, window] of Object.entries(payload.quota ?? {})) {
    if (!/^(?:gemini(?:-[a-z0-9]+)*|3p)-(?:5h|weekly)$/.test(id)) continue;
    const remaining = window?.remaining_fraction;
    if (window?.disabled) continue;
    if (typeof remaining !== "number" || !(remaining >= 0 && remaining <= 1)) {
      // Some CLI payloads omit a numeric percentage. Keep it unknown, including at reset.
      incomplete = true;
      continue;
    }
    const reset = typeof window.reset_time === "string" ? Date.parse(window.reset_time) : NaN;
    windows.push({ id, usedPercent: 100 * (1 - remaining), ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}) });
  }
  if (!windows.length && !incomplete) return null;
  return { usageLimits: { checkedAt: now.toISOString(), windows, ...(incomplete ? { incomplete } : {}) } };
}

export function readAntigravityObservation(configDir, id, name, now) {
  try {
    const path = observationPath(configDir, id);
    if (!path) return null;
    const { usageLimits } = JSON.parse(readFileSync(path, "utf8"));
    const updatedAt = Date.parse(usageLimits?.checkedAt) / 1000;
    if (!Number.isFinite(updatedAt) || updatedAt > now + 60) return null;
    const { primary, extras } = parseT3UsageWindows(usageLimits.windows, now, { assumeReset: false });
    const windows = [...primary, ...extras];
    if (!windows.length) return null;
    const stale = usageLimits.incomplete === true || now - updatedAt > AG_MAX_CACHE_AGE_SECS ||
      windows.some((window) => window.resetAt != null && window.resetAt <= now);
    return {
      id, name, provider: "antigravity", plan: null,
      effectiveRemaining: Math.min(...(primary.length ? primary : extras).map((window) => window.remainingPercent)),
      primaryWindows: primary, extraWindows: extras, status: stale ? "stale" : "ok",
      updatedAt, quotaSource: "agy_statusline", error: stale ? "顯示上次記錄的額度" : null,
    };
  } catch {
    return null;
  }
}

export function historicalAntigravityQuota(quota, name) {
  if (!quota?.primaryWindows?.length && !quota?.extraWindows?.length) return null;
  return { ...quota, name, status: "stale", error: "顯示上次記錄的額度", quotaSource: quota.quotaSource ?? "deskcat_history" };
}
