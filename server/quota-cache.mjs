// Last-good quota cache with rate-limit / error backoff (JSON-compatible with quota_cache.json,
// mirrors src-tauri/src/quota_cache.rs). Moved out of server/index.mjs unchanged so the rules can be
// tested without starting the web server; `path` and `write` are injected by the caller.

import { existsSync, readFileSync } from "node:fs";
import { antigravityCachedView } from "./agy-observation.mjs";

export const RATELIMIT_BASE_SECS = 120;
export const RATELIMIT_MAX_SECS = 1800;
export const ERROR_BASE_SECS = 60;
export const ERROR_MAX_SECS = 300;

// Keep the last denied observation as the boundary. Local logs cannot prove recovery.
function codexHold(q) {
  if (q?.provider !== "codex") return null;
  const windows = q.primaryWindows ?? [];
  const empty = windows.filter(w => ["5h","Wk"].includes(w.label) && w.remainingPercent === 0);
  if (!q.dispatchBlock && !empty.length) return null;
  const resets = empty.length ? empty : windows.filter(w => w.label === "5h");
  return Math.max(0, ...resets.map(w => w.resetAt ?? 0));
}

export class QuotaCache {
  constructor({ path, write }) {
    this.path = path;
    this.write = write;
    this.last_good = {};
    this.backoff = {};
    this.last_attempt = {};
    this.last_error = {};
    this.last_expired = {};
    this.last_idle = new Set();
    this.idle_migrated = true;
    this.dirty = false;
    this._load();
  }

  _load() {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8"));
      this.last_good = parsed.last_good ?? {};
      this.backoff = parsed.backoff ?? {};
      this.last_attempt = parsed.last_attempt ?? {};
      this.last_error = parsed.last_error ?? {};
      this.last_expired = parsed.last_expired ?? {};
      this.last_idle = new Set(Array.isArray(parsed.last_idle) ? parsed.last_idle : []);
      this.idle_migrated = parsed.idle_migrated ?? true;
    } catch {}
  }

  save() {
    if (!this.dirty) return;
    this.write(this.path, {
      last_good: this.last_good,
      backoff: this.backoff,
      last_attempt: this.last_attempt,
      last_error: this.last_error,
      last_expired: this.last_expired,
      last_idle: Array.from(this.last_idle),
      idle_migrated: this.idle_migrated,
    });
    this.dirty = false;
  }

  lastGoodUpdatedAt(id) {
    return this.last_good[id]?.updatedAt ?? 0;
  }

  isKnownExpired(id) {
    return Object.prototype.hasOwnProperty.call(this.last_expired, id);
  }

  clearExpired(id) {
    const hadIdle = this.last_idle.delete(id);
    if (Object.prototype.hasOwnProperty.call(this.last_expired, id) || hadIdle) {
      delete this.last_expired[id];
      this.dirty = true;
    }
  }

  clearLastGood(id) {
    if (Object.prototype.hasOwnProperty.call(this.last_good, id)) {
      delete this.last_good[id];
      this.dirty = true;
    }
  }

  /** Drops all cached state for accounts absent from `keepIds` (removed/disabled/logged-out/expired). */
  prune(keepIds) {
    const keep = keepIds instanceof Set ? keepIds : new Set(keepIds ?? []);
    let changed = false;
    for (const map of [this.last_good, this.backoff, this.last_attempt, this.last_error, this.last_expired]) {
      for (const id of Object.keys(map)) {
        if (!keep.has(id)) {
          delete map[id];
          changed = true;
        }
      }
    }
    for (const id of Array.from(this.last_idle)) {
      if (!keep.has(id)) {
        this.last_idle.delete(id);
        changed = true;
      }
    }
    if (changed) this.dirty = true;
    return changed;
  }

  hasPassedReset(id, now) {
    const cached = this.last_good[id];
    if (!cached) return false;
    return [...(cached.primaryWindows ?? []), ...(cached.extraWindows ?? [])].some(
      (w) => w.remainingPercent < 100 && w.resetAt != null && w.resetAt <= now && w.resetAt > cached.updatedAt,
    );
  }

  codexHeld(id) {
    return codexHold(this.last_good[id]) !== null;
  }

  mayFetch(id, now, minInterval, allowRetryErrors) {
    const b = this.backoff[id];
    if (b && now < b.next_allowed_at) {
      if (b.is_rate_limit || !allowRetryErrors) return false;
    }
    const last = this.last_attempt[id];
    const reset = codexHold(this.last_good[id]);
    if (reset && reset <= now && last < reset && !this.backoffRemaining(id, now)) return true;
    return last == null ? true : now - last >= minInterval;
  }

  noteAttempt(id, now) {
    this.last_attempt[id] = now;
    this.dirty = true;
  }

  backoffRemaining(id, now) {
    const b = this.backoff[id];
    return b && b.next_allowed_at > now ? { rem: b.next_allowed_at - now, isRateLimit: Boolean(b.is_rate_limit) } : null;
  }

  _cachedView(current, now, status, note) {
    const cached = this.last_good[current.id];
    if (!cached) return null;
    const acc = structuredClone(cached);
    acc.name = current.name;
    if (current.plan) acc.plan = current.plan;
    acc.status = status;
    acc.error = note ?? null;

    // Antigravity windows past reset roll over to 100%; observations older than a day become stale history.
    if (acc.provider === "antigravity") return antigravityCachedView(acc, now);
    const reset = codexHold(acc);
    if (reset !== null) {
      acc.awaitingConfirmation = now >= reset;
      return acc;
    }

    let changed = false;
    for (const w of [...(acc.primaryWindows ?? []), ...(acc.extraWindows ?? [])]) {
      if (w.resetAt != null && w.resetAt <= now) {
        w.remainingPercent = 100;
        w.resetAt = null;
        changed = true;
      }
    }
    if (changed && acc.primaryWindows?.length) {
      const plain = acc.primaryWindows.filter((w) => !w.label.includes(" "));
      const pool = plain.length ? plain : acc.primaryWindows;
      acc.effectiveRemaining = Math.min(...pool.map((w) => w.remainingPercent));
    }
    return acc;
  }

  reconcile(fresh, retryAfterSecs, now, apiAllowed = false) {
    this.dirty = true;
    if (fresh.status === "ok") {
      const old = this.last_good[fresh.id];
      const reset = codexHold(old);
      if (reset !== null && fresh.provider === "codex") {
        const recovered = apiAllowed === true && !fresh.dispatchBlock &&
          fresh.updatedAt >= reset && fresh.updatedAt > old.updatedAt && fresh.updatedAt <= now &&
          ["5h","Wk"].every(label => fresh.primaryWindows?.some(w =>
            w.label === label && w.remainingPercent > 0 && (w.resetAt == null || w.resetAt > now)));
        if (!recovered) {
          if (fresh.dispatchBlock && !old.dispatchBlock) old.dispatchBlock = fresh.dispatchBlock;
          return this.skipped(fresh.id, fresh, now);
        }
      }
      delete this.backoff[fresh.id];
      delete this.last_error[fresh.id];
      delete this.last_expired[fresh.id];
      this.last_idle.delete(fresh.id);
      // A local exhausted sample can arrive after its deadline. It is not a verification attempt.
      if (fresh.updatedAt > 0 && codexHold(fresh) === null) {
        this.last_attempt[fresh.id] = Math.max(this.last_attempt[fresh.id] ?? 0, fresh.updatedAt);
      }
      this.last_good[fresh.id] = structuredClone(fresh);
      if (this.codexHeld(fresh.id)) return this._cachedView(fresh, now, "ok", null);
      return fresh;
    }
    if (fresh.status === "expired") {
      delete this.backoff[fresh.id];
      delete this.last_error[fresh.id];
      // Drop last_good so an expired/revoked credential can never resurface stale quotas or roll over to 100%.
      delete this.last_good[fresh.id];
      const note = fresh.error ?? "憑證已過期";
      this.last_expired[fresh.id] = note;
      this.last_idle.delete(fresh.id);
      return { ...fresh, primaryWindows: [], extraWindows: [], effectiveRemaining: 0, error: note };
    }
    if (fresh.status === "idle") {
      delete this.backoff[fresh.id];
      delete this.last_error[fresh.id];
      const note = fresh.error ?? "憑證已過期";
      this.last_expired[fresh.id] = note;
      this.last_idle.add(fresh.id);
      return this._cachedView(fresh, now, "idle", note) ?? fresh;
    }
    const wasRevoked =
      Object.prototype.hasOwnProperty.call(this.last_expired, fresh.id) &&
      !this.last_idle.has(fresh.id) &&
      !Object.prototype.hasOwnProperty.call(this.last_good, fresh.id);
    if (fresh.status === "cooldown") {
      const b = this.backoff[fresh.id] ?? { next_allowed_at: 0, strikes: 0, is_rate_limit: true };
      if (!b.is_rate_limit) { b.strikes = 0; b.is_rate_limit = true; }
      b.strikes = Math.min(10, (b.strikes ?? 0) + 1);
      const expWait = Math.min(RATELIMIT_MAX_SECS, RATELIMIT_BASE_SECS << Math.min(6, b.strikes - 1));
      const wait = retryAfterSecs != null && retryAfterSecs > 0
        ? Math.min(RATELIMIT_MAX_SECS, Math.max(retryAfterSecs, expWait))
        : expWait;
      b.next_allowed_at = now + wait;
      this.backoff[fresh.id] = b;
      const mins = Math.max(1, Math.ceil(wait / 60));
      const note = `429 冷卻，${mins} 分後重試`;
      this.last_error[fresh.id] = note;
      if (wasRevoked) {
        return { ...fresh, status: "expired", primaryWindows: [], extraWindows: [], effectiveRemaining: 0, error: this.last_expired[fresh.id] };
      }
      delete this.last_expired[fresh.id];
      this.last_idle.delete(fresh.id);
      return this._cachedView(fresh, now, "stale", note) ?? { ...fresh, error: note };
    }
    // Transient network / 5xx error
    const b = this.backoff[fresh.id] ?? { next_allowed_at: 0, strikes: 0, is_rate_limit: false };
    if (b.is_rate_limit && b.next_allowed_at <= now) b.strikes = 0;
    b.is_rate_limit = false;
    b.strikes = Math.min(6, (b.strikes ?? 0) + 1);
    const wait = Math.min(ERROR_MAX_SECS, ERROR_BASE_SECS << Math.min(4, b.strikes - 1));
    b.next_allowed_at = now + wait;
    this.backoff[fresh.id] = b;
    const note = fresh.error ?? "暫時連線失敗";
    this.last_error[fresh.id] = note;
    if (wasRevoked) {
      return { ...fresh, status: "expired", primaryWindows: [], extraWindows: [], effectiveRemaining: 0, error: this.last_expired[fresh.id] };
    }
    delete this.last_expired[fresh.id];
    this.last_idle.delete(fresh.id);
    return this._cachedView(fresh, now, "stale", note) ?? fresh;
  }

  skipped(id, fallback, now) {
    if (Object.prototype.hasOwnProperty.call(this.last_expired, id)) {
      const note = this.last_expired[id];
      if (!this.last_idle.has(id)) {
        return { ...fallback, status: "expired", primaryWindows: [], extraWindows: [], effectiveRemaining: 0, error: note };
      }
      return this._cachedView(fallback, now, "idle", note) ?? { ...fallback, status: "idle", error: note };
    }
    const br = this.backoffRemaining(id, now);
    if (br) {
      const mins = Math.max(1, Math.ceil(br.rem / 60));
      const note = br.isRateLimit
        ? `429 冷卻，${mins} 分後重試`
        : (this.last_error[id] ?? `連線失敗，${mins} 分後重試`);
      return this._cachedView(fallback, now, "stale", note) ?? { ...fallback, status: br.isRateLimit ? "cooldown" : "error", error: note };
    }
    return this._cachedView(fallback, now, "ok", null) ?? fallback;
  }
}
