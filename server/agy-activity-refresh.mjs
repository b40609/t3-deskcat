// Activity-driven, throttled official Antigravity (`agy -p /usage`) refresher.
//
// Core invariants:
// - Never probes idle accounts: an account is only eligible when local transcript activity
//   (`activityTs`) is strictly newer than its latest quota observation (`lastObservedAt`).
// - Never runs when T3's own local cache already covers the latest activity (`t3CacheUpdatedAt >= activityTs`).
// - Strictly serialized globally (at most 1 `agy` subprocess at a time), with 2–3s jitter between accounts.
// - Per-account interval throttling (default 180s, user-configurable 60–3600s or 0=disabled),
//   plus a single settle refresh 60s after activity stops (guarded by 60s minimum spacing).
// - Exponential backoff on error/rate-limit, and immediate batch circuit-break on 429/cooldown.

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
    now = () => Math.floor(Date.now() / 1000),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    random = Math.random,
    log = () => {},
    jitterRangeMs = [AGY_INTER_ACCOUNT_MIN_MS, AGY_INTER_ACCOUNT_MAX_MS],
    settleDelaySecs = AGY_SETTLE_DELAY_SECS,
    manualCooldownSecs = AGY_MANUAL_COOLDOWN_SECS,
  } = {}) {
    this.now = now;
    this.sleep = sleep;
    this.random = random;
    this.log = log;
    this.jitterRangeMs = jitterRangeMs;
    this.settleDelaySecs = settleDelaySecs;
    this.manualCooldownSecs = manualCooldownSecs;

    this.inFlightAccountId = null;
    this.batchRunning = false;
    this._queue = Promise.resolve();
    this.lastAttemptAt = new Map();
    this.backoffUntil = new Map();
    this.failStreak = new Map();
  }

  isBusy(accountId = null) {
    if (!this.inFlightAccountId) return false;
    return accountId ? this.inFlightAccountId === accountId : true;
  }

  clearAccount(accountId) {
    this.lastAttemptAt.delete(accountId);
    this.backoffUntil.delete(accountId);
    this.failStreak.delete(accountId);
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
  }

  _recordFailure(accountId, status, ts) {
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

    if (act <= 0) return { due: false, why: "no_activity" };
    if (t3 >= act) return { due: false, why: "t3_cache_fresh" };
    if (act <= obs) return { due: false, why: "no_new_activity" };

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

    const backoff = this.backoffUntil.get(accountId) ?? 0;
    if (now < backoff) return { due: false, why: "backoff" };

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
   * Refuses with HTTP 409 if any official probe is currently running or this account is within cooldown.
   */
  async runSingleManual(accountId, probeFn) {
    const now = this.now();
    const lastAttempt = this.lastAttemptAt.get(accountId) ?? 0;
    if (this.inFlightAccountId || this.batchRunning || (lastAttempt > 0 && now - lastAttempt < this.manualCooldownSecs)) {
      throw Object.assign(new Error("官方額度查詢進行中或剛完成，請稍候再試"), { code: 409 });
    }
    this.inFlightAccountId = accountId;
    this.lastAttemptAt.set(accountId, now);
    try {
      const result = await probeFn();
      if (result?.ok) {
        this._recordSuccess(accountId);
      } else {
        this._recordFailure(accountId, result?.status || "error", this.now());
      }
      return result;
    } catch (err) {
      this._recordFailure(accountId, err?.quotaStatus || "error", this.now());
      throw err;
    } finally {
      this.inFlightAccountId = null;
    }
  }

  /**
   * Runs a serialized batch of active accounts with inter-account jitter and circuit-breaking.
   * - `scheduled`: returns immediately if a batch is already running (non-overlapping).
   * - `manual` (smart refresh button): awaits any active serialized work, then processes remaining due accounts.
   */
  runBatch(getCandidates, probeFn, {
    reason = "scheduled",
    intervalSecs = DEFAULT_AGY_ACTIVE_REFRESH_SECS,
    onAccountUpdated = null,
  } = {}) {
    if (reason === "scheduled" && (this.batchRunning || this.inFlightAccountId)) {
      return Promise.resolve({ updated: [], skippedBusy: true, circuitBroken: false });
    }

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
              const backoffSecs = this._recordFailure(fresh.acc.id, status, this.now());
              this.log(`agy activity refresh ${status} id=${fresh.acc.id} backoff=${backoffSecs}s err=${res?.error || ""}`);
              if (status === "cooldown") {
                circuitBroken = true;
                break;
              }
            }
          } catch (err) {
            const backoffSecs = this._recordFailure(fresh.acc.id, err?.quotaStatus || "error", this.now());
            this.log(`agy activity refresh error id=${fresh.acc.id} backoff=${backoffSecs}s err=${err?.message || err}`);
          } finally {
            this.inFlightAccountId = null;
          }
        }
        return { updated, skippedBusy: false, circuitBroken };
      } finally {
        this.batchRunning = false;
      }
    };

    const next = this._queue.then(execute, execute);
    this._queue = next.then(() => {}, () => {});
    return next;
  }
}
