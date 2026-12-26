// Activity-driven, throttled official Antigravity (`agy -p /usage`) refresher.
//
// Core invariants:
// - Unless an idle poll interval is explicitly supplied, an account is only eligible when local transcript activity
//   (`activityTs`) is strictly newer than its latest quota observation (`lastObservedAt`).
// - Activity probes skip work covered by T3's cache. Optional idle checks wait a full interval.
// - Never retries a failing idle account indefinitely: per-activity failure cap (2 attempts for transient
//   errors, 1 attempt for expired auth) persisted across restarts so idle failures settle quietly.
// - Strictly serialized globally (at most 1 `agy` subprocess at a time), with 2–3s jitter between accounts.
// - Per-account interval throttling (default 180s, user-configurable 60–3600s or 0=disabled),
//   plus a single settle refresh 60s after activity stops (guarded by 60s minimum spacing).
// - Exponential backoff on error/rate-limit, immediate batch circuit-break on 429/cooldown,
//   and 429 backoff enforced across scheduled, manual smart refresh, and single manual probes.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { commitTmpSync } from "./atomic-write.mjs";
import { dirname } from "node:path";

export const DEFAULT_AGY_ACTIVE_REFRESH_SECS = 180;
export const MIN_AGY_ACTIVE_REFRESH_SECS = 60;
export const MAX_AGY_ACTIVE_REFRESH_SECS = 3600;
export const AGY_SETTLE_DELAY_SECS = 60;
export const AGY_MANUAL_COOLDOWN_SECS = 60;
export const AGY_BACKOFF_BASE_SECS = 60;
export const AGY_RATELIMIT_BASE_SECS = 180;
export const AGY_BACKOFF_MAX_SECS = 1800;
export const AGY_INTER_ACCOUNT_MIN_MS = 2000;
export const AGY_INTER_ACCOUNT_MAX_MS = 3000;
export const AGY_MAX_FAIL_RETRIES_PER_ACTIVITY = 2;

export function normalizeAgyActiveRefreshSecs(val) {
  if (val === 0 || val === "0") return 0;
  if (val === null || val === undefined || val === "") return DEFAULT_AGY_ACTIVE_REFRESH_SECS;
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n) || n < 0) return DEFAULT_AGY_ACTIVE_REFRESH_SECS;
  if (n === 0) return 0;
  return Math.max(MIN_AGY_ACTIVE_REFRESH_SECS, Math.min(MAX_AGY_ACTIVE_REFRESH_SECS, n));
}

export class AgyActivityRefresher {
  constructor({
    idlePollSecs = 0,
    now = () => Math.floor(Date.now() / 1000),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    random = Math.random,
    log = () => {},
    statePath = null,
    jitterRangeMs = [AGY_INTER_ACCOUNT_MIN_MS, AGY_INTER_ACCOUNT_MAX_MS],
    settleDelaySecs = AGY_SETTLE_DELAY_SECS,
    manualCooldownSecs = AGY_MANUAL_COOLDOWN_SECS,
    maxFailRetriesPerActivity = AGY_MAX_FAIL_RETRIES_PER_ACTIVITY,
  } = {}) {
    this.idlePollSecs = idlePollSecs;
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.log = log;
    this.statePath = statePath;
    this.jitterRangeMs = jitterRangeMs;
    this.settleDelaySecs = settleDelaySecs;
    this.manualCooldownSecs = manualCooldownSecs;
    this.maxFailRetriesPerActivity = Math.max(1, Math.trunc(Number(maxFailRetriesPerActivity) || AGY_MAX_FAIL_RETRIES_PER_ACTIVITY));

    this.inFlightAccountId = null;
    this.batchRunning = false;
    this.pendingCount = 0;
    this._queue = Promise.resolve();
    this.lastAttemptAt = new Map();
    this.backoffUntil = new Map();
    this.backoffStatus = new Map();
    this.failStreak = new Map();
    this.failedActivity = new Map();

    if (this.statePath) this._loadState();
  }

  _loadState() {
    try {
      const raw = JSON.parse(readFileSync(this.statePath, "utf8"));
      const accounts = raw?.accounts;
      if (!accounts || typeof accounts !== "object") return;
      for (const [id, entry] of Object.entries(accounts)) {
        if (!entry || typeof entry !== "object") continue;
        if (Number.isFinite(entry.lastAttemptAt) && entry.lastAttemptAt > 0) {
          this.lastAttemptAt.set(id, entry.lastAttemptAt);
        }
        if (Number.isFinite(entry.backoffUntil) && entry.backoffUntil > 0) {
          this.backoffUntil.set(id, entry.backoffUntil);
        }
        if (typeof entry.backoffStatus === "string" && entry.backoffStatus) {
          this.backoffStatus.set(id, entry.backoffStatus);
        }
        if (Number.isFinite(entry.failStreak) && entry.failStreak > 0) {
          this.failStreak.set(id, Math.trunc(entry.failStreak));
        }
        if (
          entry.failedActivity &&
          typeof entry.failedActivity === "object" &&
          Number.isFinite(entry.failedActivity.activityTs) &&
          entry.failedActivity.activityTs > 0 &&
          Number.isFinite(entry.failedActivity.attempts) &&
          entry.failedActivity.attempts > 0
        ) {
          this.failedActivity.set(id, {
            activityTs: entry.failedActivity.activityTs,
            attempts: Math.trunc(entry.failedActivity.attempts),
            status: String(entry.failedActivity.status || "error"),
          });
        }
      }
    } catch {
      // Missing or corrupted state file is non-fatal; starts with clean maps.
    }
  }

  _saveState() {
    if (!this.statePath) return;
    try {
      const ids = new Set([
        ...this.lastAttemptAt.keys(),
        ...this.backoffUntil.keys(),
        ...this.backoffStatus.keys(),
        ...this.failStreak.keys(),
        ...this.failedActivity.keys(),
      ]);
      const accounts = {};
      for (const id of ids) {
        const entry = {};
        if (this.lastAttemptAt.has(id)) entry.lastAttemptAt = this.lastAttemptAt.get(id);
        if (this.backoffUntil.has(id)) entry.backoffUntil = this.backoffUntil.get(id);
        if (this.backoffStatus.has(id)) entry.backoffStatus = this.backoffStatus.get(id);
        if (this.failStreak.has(id)) entry.failStreak = this.failStreak.get(id);
        if (this.failedActivity.has(id)) entry.failedActivity = this.failedActivity.get(id);
        if (Object.keys(entry).length > 0) accounts[id] = entry;
      }
      mkdirSync(dirname(this.statePath), { recursive: true });
      const tmp = `${this.statePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify({ version: 1, accounts }, null, 2), "utf8");
      commitTmpSync(tmp, this.statePath);
    } catch (err) {
      this.log(`agy activity state save failed: ${err?.message || err}`);
    }
  }

  isBusy(accountId = null) {
    if (!this.inFlightAccountId) return false;
    return accountId ? this.inFlightAccountId === accountId : true;
  }

  clearAccount(accountId) {
    this.lastAttemptAt.delete(accountId);
    this.backoffUntil.delete(accountId);
    this.backoffStatus.delete(accountId);
    this.failStreak.delete(accountId);
    this.failedActivity.delete(accountId);
    this._saveState();
  }

  pruneAccounts(keepIds) {
    const keep = keepIds instanceof Set ? keepIds : new Set(keepIds ?? []);
    let changed = false;
    for (const map of [this.lastAttemptAt, this.backoffUntil, this.backoffStatus, this.failStreak, this.failedActivity]) {
      for (const id of Array.from(map.keys())) {
        if (!keep.has(id)) {
          map.delete(id);
          changed = true;
        }
      }
    }
    if (changed) this._saveState();
    return changed;
  }

  _jitterMs() {
    const [minMs, maxMs] = this.jitterRangeMs;
    if (!(maxMs > 0)) return 0;
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || lo);
    return lo + Math.floor(this.random() * (hi - lo + 1));
  }

  _recordSuccess(accountId) {
    this.failStreak.delete(accountId);
    this.backoffUntil.delete(accountId);
    this.backoffStatus.delete(accountId);
    this.failedActivity.delete(accountId);
    this._saveState();
  }

  _recordFailure(accountId, status, ts, activityTs = 0) {
    const streak = (this.failStreak.get(accountId) ?? 0) + 1;
    this.failStreak.set(accountId, streak);
    let delay;
    if (status === "expired") {
      delay = AGY_BACKOFF_MAX_SECS;
    } else {
      const base = status === "cooldown" ? AGY_RATELIMIT_BASE_SECS : AGY_BACKOFF_BASE_SECS;
      delay = Math.min(AGY_BACKOFF_MAX_SECS, base * (2 ** (streak - 1)));
    }
    this.backoffUntil.set(accountId, ts + delay);
    this.backoffStatus.set(accountId, status);

    const act = Number(activityTs) || 0;
    const prev = this.failedActivity.get(accountId);
    if (act > 0) {
      if (prev && act <= prev.activityTs) {
        this.failedActivity.set(accountId, {
          activityTs: prev.activityTs,
          attempts: prev.attempts + 1,
          status,
        });
      } else {
        this.failedActivity.set(accountId, {
          activityTs: act,
          attempts: 1,
          status,
        });
      }
    } else if (prev) {
      this.failedActivity.set(accountId, {
        activityTs: prev.activityTs,
        attempts: prev.attempts + 1,
        status,
      });
    }

    this._saveState();
    return delay;
  }

  /**
   * Pure decision helper for whether a single eligible Antigravity account should be probed now.
   */
  shouldRefreshAccount({
    accountId,
    activityTs,
    lastObservedAt,
    t3CacheUpdatedAt = 0,
    reason = "scheduled",
    intervalSecs = DEFAULT_AGY_ACTIVE_REFRESH_SECS,
    now = this.now(),
  }) {
    const act = Number(activityTs) || 0;
    const obs = Number(lastObservedAt) || 0;
    const t3 = Number(t3CacheUpdatedAt) || 0;

    const idle = this.idlePollSecs > 0 && reason === "scheduled" && act <= Math.max(obs, t3);
    if (idle) {
      const interval = normalizeAgyActiveRefreshSecs(intervalSecs);
      if (!interval) return { due: false, why: "disabled" };
      const latest = Math.max(obs, t3, this.lastAttemptAt.get(accountId) ?? 0);
      if (now - latest < Math.max(interval, this.idlePollSecs)) return { due: false, why: "idle_wait" };
      if (now < (this.backoffUntil.get(accountId) ?? 0)) return { due: false, why: "backoff" };
      if (this.backoffStatus.get(accountId) === "expired") return { due: false, why: "expired" };
      if ((this.failStreak.get(accountId) ?? 0) >= this.maxFailRetriesPerActivity &&
          (this.lastAttemptAt.get(accountId) ?? 0) >= Math.max(obs, t3)) {
        return { due: false, why: "failed_settled" };
      }
      return { due: true, why: "idle_poll" };
    }
    if (act <= 0) return { due: false, why: "no_activity" };
    if (t3 >= act) return { due: false, why: "t3_cache_fresh" };
    if (act <= obs) return { due: false, why: "no_new_activity" };

    const backoff = this.backoffUntil.get(accountId) ?? 0;
    const bStatus = this.backoffStatus.get(accountId) ?? "";
    if (now < backoff && bStatus === "cooldown") {
      return { due: false, why: "ratelimit_backoff" };
    }

    const lastAttempt = this.lastAttemptAt.get(accountId) ?? 0;
    const elapsedSinceAttempt = lastAttempt > 0 ? now - lastAttempt : Number.POSITIVE_INFINITY;

    if (reason === "manual") {
      if (elapsedSinceAttempt < this.manualCooldownSecs) {
        return { due: false, why: "manual_cooldown" };
      }
      return { due: true, why: "manual_active" };
    }

    const interval = normalizeAgyActiveRefreshSecs(intervalSecs);
    if (interval === 0) return { due: false, why: "disabled" };

    if (now < backoff) return { due: false, why: "backoff" };

    const failed = this.failedActivity.get(accountId);
    if (failed && act <= failed.activityTs) {
      const maxAttempts = failed.status === "expired" ? 1 : this.maxFailRetriesPerActivity;
      if (failed.attempts >= maxAttempts) {
        return { due: false, why: "failed_settled" };
      }
    }

    if (elapsedSinceAttempt >= interval) {
      return { due: true, why: "active_interval" };
    }

    if (now - act >= this.settleDelaySecs && elapsedSinceAttempt >= this.manualCooldownSecs) {
      return { due: true, why: "idle_settle" };
    }

    return { due: false, why: "throttled" };
  }

  /**
   * Filters and prioritizes eligible candidates (most recently active first).
   */
  selectDueAccounts(candidates, { reason = "scheduled", intervalSecs = DEFAULT_AGY_ACTIVE_REFRESH_SECS, now = this.now() } = {}) {
    const due = [];
    for (const item of candidates) {
      const decision = this.shouldRefreshAccount({
        accountId: item.acc.id,
        activityTs: item.activityTs,
        lastObservedAt: item.lastObservedAt,
        t3CacheUpdatedAt: item.t3CacheUpdatedAt,
        reason,
        intervalSecs,
        now,
      });
      if (decision.due) {
        due.push({ ...item, why: decision.why });
      }
    }
    due.sort((a, b) => (b.activityTs || 0) - (a.activityTs || 0));
    return due;
  }

  /**
   * Runs one explicit user-triggered single-account official quota probe.
   * Refuses with HTTP 429 during rate-limit backoff, or HTTP 409 if any probe is queued/running
   * or this account is within the 60s manual cooldown.
   */
  runSingleManual(accountId, probeFn, { activityTs = 0 } = {}) {
    const now = this.now();
    if (this.inFlightAccountId || this.batchRunning || this.pendingCount > 0) {
      return Promise.reject(Object.assign(new Error("官方額度查詢進行中，請稍候再試"), { code: 409 }));
    }
    const backoff = this.backoffUntil.get(accountId) ?? 0;
    const bStatus = this.backoffStatus.get(accountId) ?? "";
    if (now < backoff && bStatus === "cooldown") {
      const waitSecs = Math.max(1, Math.ceil(backoff - now));
      return Promise.reject(
        Object.assign(new Error(`官方額度查詢暫時受限（429），請約 ${waitSecs} 秒後再試`), {
          code: 429,
          retryAfterSecs: waitSecs,
        }),
      );
    }
    const lastAttempt = this.lastAttemptAt.get(accountId) ?? 0;
    if (lastAttempt > 0 && now - lastAttempt < this.manualCooldownSecs) {
      return Promise.reject(Object.assign(new Error("官方額度查詢剛完成，請稍候再試"), { code: 409 }));
    }

    this.inFlightAccountId = accountId;
    this.lastAttemptAt.set(accountId, now);
    this.pendingCount += 1;

    const execute = async () => {
      try {
        const result = await probeFn();
        if (result?.ok) {
          this._recordSuccess(accountId);
        } else {
          this._recordFailure(accountId, result?.status || "error", this.now(), activityTs);
        }
        return result;
      } catch (err) {
        this._recordFailure(accountId, err?.quotaStatus || "error", this.now(), activityTs);
        throw err;
      } finally {
        this.inFlightAccountId = null;
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      }
    };

    const next = this._queue.then(execute, execute);
    this._queue = next.then(() => {}, () => {});
    return next;
  }

  /**
   * Runs a serialized batch of active accounts with inter-account jitter and circuit-breaking.
   * - `scheduled`: returns immediately if any probe/batch is already queued or running (non-overlapping).
   * - `manual` (smart refresh button): awaits any active serialized work, then processes remaining due accounts.
   */
  runBatch(getCandidates, probeFn, {
    reason = "scheduled",
    intervalSecs = DEFAULT_AGY_ACTIVE_REFRESH_SECS,
    onAccountUpdated = null,
  } = {}) {
    if (reason === "scheduled" && (this.batchRunning || this.inFlightAccountId || this.pendingCount > 0)) {
      return Promise.resolve({ updated: [], skippedBusy: true, circuitBroken: false });
    }

    this.pendingCount += 1;
    const execute = async () => {
      this.batchRunning = true;
      const updated = [];
      let circuitBroken = false;
      try {
        const initialNow = this.now();
        const initialDue = this.selectDueAccounts(getCandidates(), { reason, intervalSecs, now: initialNow });
        if (!initialDue.length) {
          return { updated, skippedBusy: false, circuitBroken: false };
        }

        let attemptedCount = 0;
        for (const item of initialDue) {
          if (attemptedCount > 0) {
            const delayMs = this._jitterMs();
            if (delayMs > 0) await this.sleep(delayMs);
          }

          // Re-check eligibility right before probing (guards against concurrent manual probes or profile changes).
          const latestMap = new Map(getCandidates().map((c) => [c.acc.id, c]));
          const fresh = latestMap.get(item.acc.id);
          if (!fresh) continue;

          const ts = this.now();
          const recheck = this.shouldRefreshAccount({
            accountId: fresh.acc.id,
            activityTs: fresh.activityTs,
            lastObservedAt: fresh.lastObservedAt,
            t3CacheUpdatedAt: fresh.t3CacheUpdatedAt,
            reason,
            intervalSecs,
            now: ts,
          });
          if (!recheck.due) continue;

          attemptedCount += 1;
          this.inFlightAccountId = fresh.acc.id;
          this.lastAttemptAt.set(fresh.acc.id, ts);
          try {
            const res = await probeFn(fresh.acc, fresh);
            if (res?.ok) {
              this._recordSuccess(fresh.acc.id);
              updated.push(fresh.acc.id);
              this.log(`agy activity refresh ok id=${fresh.acc.id} why=${recheck.why}`);
              if (onAccountUpdated) await onAccountUpdated(fresh.acc, res);
            } else {
              const status = res?.status || "error";
              const backoffSecs = this._recordFailure(fresh.acc.id, status, this.now(), fresh.activityTs);
              this.log(`agy activity refresh ${status} id=${fresh.acc.id} backoff=${backoffSecs}s err=${res?.error || ""}`);
              if (status === "cooldown") {
                circuitBroken = true;
                break;
              }
            }
          } catch (err) {
            const backoffSecs = this._recordFailure(fresh.acc.id, err?.quotaStatus || "error", this.now(), fresh.activityTs);
            this.log(`agy activity refresh error id=${fresh.acc.id} backoff=${backoffSecs}s err=${err?.message || err}`);
          } finally {
            this.inFlightAccountId = null;
          }
        }
        return { updated, skippedBusy: false, circuitBroken };
      } finally {
        this.batchRunning = false;
        this.pendingCount = Math.max(0, this.pendingCount - 1);
      }
    };

    const next = this._queue.then(execute, execute);
    this._queue = next.then(() => {}, () => {});
    return next;
  }
}
