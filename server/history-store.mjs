// 24-hour usage history per account with 24-hour quarantine for inactive accounts
// (JSON-compatible with history.json, mirrors src-tauri/src/history.rs).
// Moved out of server/index.mjs so lifecycle/TTL rules can be unit-tested without starting
// the web server; `path` and `write` are injected by the caller.

import { existsSync, readFileSync } from "node:fs";

export const BUCKET_SECS = 300;
export const HISTORY_KEEP_SECS = 24 * 3600;
export const QUARANTINE_TTL_SECS = 24 * 3600;
const MAX_FUTURE_SKEW_SECS = 300;

function isPlain(v) {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

function accountIdOf(key) {
  const sep = key.indexOf("|");
  return sep >= 0 ? key.slice(0, sep) : key;
}

function normCanonicalId(v) {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  return trimmed ? trimmed : null;
}

function sanitizeSeries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const pt of raw) {
    if (Array.isArray(pt) && pt.length >= 2 && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
      out.push([pt[0], pt[1]]);
    }
  }
  return out;
}

function sanitizeSamplesMap(raw) {
  const out = {};
  if (!isPlain(raw)) return out;
  for (const [key, series] of Object.entries(raw)) {
    const clean = sanitizeSeries(series);
    if (clean.length) out[key] = clean;
  }
  return out;
}

function pruneSeries(series, now) {
  const out = [];
  for (const [t, v] of series) {
    if (now - t <= HISTORY_KEEP_SECS) out.push([t, v]);
  }
  return out;
}

function mergeSeries(older, newer, now) {
  const tagged = [];
  for (const [t, v] of pruneSeries(older ?? [], now)) tagged.push([t, v, 0]);
  for (const [t, v] of pruneSeries(newer ?? [], now)) tagged.push([t, v, 1]);
  if (!tagged.length) return [];
  tagged.sort((a, b) => a[0] - b[0] || a[2] - b[2]);
  const out = [];
  for (const [ts, val] of tagged) {
    const last = out[out.length - 1];
    if (!last || ts - last[0] >= BUCKET_SECS) {
      out.push([ts, val]);
    } else {
      last[1] = val;
    }
  }
  return out;
}

function seriesEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1]) return false;
  }
  return true;
}

function identityMatches(quarantinedCid, liveCid) {
  if (quarantinedCid == null) return true;
  return liveCid !== null && quarantinedCid === liveCid;
}

export class HistoryStore {
  constructor({ path, write }) {
    this.path = path;
    this.write = write;
    this.samples = {};
    this.identities = {};
    this.quarantined = {};
    this.dirty = false;
    this._load();
  }

  _load() {
    if (!this.path || !existsSync(this.path)) return;
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf8"));
    } catch {
      return;
    }
    if (!isPlain(parsed)) return;
    this.samples = sanitizeSamplesMap(parsed.samples);
    if (isPlain(parsed.identities)) {
      for (const [accId, cid] of Object.entries(parsed.identities)) {
        const norm = normCanonicalId(cid);
        if (norm) this.identities[accId] = norm;
      }
    }
    if (isPlain(parsed.quarantined)) {
      for (const [accId, entry] of Object.entries(parsed.quarantined)) {
        if (!isPlain(entry)) continue;
        const quarantinedAt = Number(entry.quarantinedAt);
        if (!Number.isFinite(quarantinedAt) || quarantinedAt <= 0) continue;
        const samples = sanitizeSamplesMap(entry.samples);
        if (!Object.keys(samples).length) continue;
        const canonicalId = normCanonicalId(entry.canonicalId);
        this.quarantined[accId] = canonicalId
          ? { quarantinedAt, canonicalId, samples }
          : { quarantinedAt, samples };
      }
    }
  }

  record(key, ts, val) {
    const arr = (this.samples[key] ??= []);
    const last = arr[arr.length - 1];
    if (last && ts - last[0] < BUCKET_SECS) {
      if (last[1] !== val) {
        last[1] = val;
        this.dirty = true;
      }
    } else {
      arr.push([ts, val]);
      this.dirty = true;
    }
    const kept = pruneSeries(arr, ts);
    if (kept.length !== arr.length) {
      this.samples[key] = kept;
      this.dirty = true;
    }
  }

  _sweepQuarantined(now) {
    let changed = false;
    for (const [accId, entry] of Object.entries(this.quarantined)) {
      if (!Number.isFinite(entry.quarantinedAt) || entry.quarantinedAt <= 0) {
        delete this.quarantined[accId];
        changed = true;
        continue;
      }
      if (entry.quarantinedAt > now + MAX_FUTURE_SKEW_SECS) {
        entry.quarantinedAt = now;
        changed = true;
      }
      if (now - entry.quarantinedAt > QUARANTINE_TTL_SECS) {
        delete this.quarantined[accId];
        changed = true;
        continue;
      }
      for (const [key, series] of Object.entries(entry.samples)) {
        const kept = pruneSeries(series, now);
        if (kept.length === 0) {
          delete entry.samples[key];
          changed = true;
        } else if (kept.length !== series.length) {
          entry.samples[key] = kept;
          changed = true;
        }
      }
      if (!Object.keys(entry.samples).length) {
        delete this.quarantined[accId];
        changed = true;
      }
    }
    return changed;
  }

  prune(now) {
    let changed = false;
    for (const [key, series] of Object.entries(this.samples)) {
      const kept = pruneSeries(series, now);
      if (kept.length === 0) {
        delete this.samples[key];
        changed = true;
      } else if (kept.length !== series.length) {
        this.samples[key] = kept;
        changed = true;
      }
    }
    if (this._sweepQuarantined(now)) changed = true;
    if (changed) this.dirty = true;
    return changed;
  }

  /**
   * Reconciles active `samples` against the currently live valid accounts:
   * - Quarantined entries past `QUARANTINE_TTL_SECS` (or empty) are purged.
   * - Live accounts restore their quarantined samples only when identity matches
   *   (`accountId`, plus `canonicalId` when recorded); mismatched identities drop old history.
   * - Offline / disabled / logged-out / expired accounts are moved from `samples` into
   *   `quarantined` (without refreshing an existing `quarantinedAt` timestamp) so transient
   *   settings read failures or temporary logouts do not permanently wipe history, while
   *   never exposing quarantined samples in active `samples` or reviving invalid accounts.
   */
  reconcileAccounts(liveIdentities, now) {
    const live = liveIdentities instanceof Map ? liveIdentities : new Map(Object.entries(liveIdentities ?? {}));
    let changed = this._sweepQuarantined(now);

    // 1. Live accounts: detect hot identity swaps and restore matching quarantined history.
    for (const [accId, rawCid] of live.entries()) {
      const liveCid = normCanonicalId(rawCid);
      const prevCid = normCanonicalId(this.identities[accId]);
      if (prevCid && liveCid && prevCid !== liveCid) {
        for (const key of Object.keys(this.samples)) {
          if (accountIdOf(key) === accId) {
            delete this.samples[key];
            changed = true;
          }
        }
        if (Object.prototype.hasOwnProperty.call(this.quarantined, accId)) {
          delete this.quarantined[accId];
          changed = true;
        }
      }
      if (Object.prototype.hasOwnProperty.call(this.quarantined, accId)) {
        const entry = this.quarantined[accId];
        const qCid = normCanonicalId(entry.canonicalId);
        if (identityMatches(qCid, liveCid)) {
          for (const [key, oldSeries] of Object.entries(entry.samples)) {
            const merged = mergeSeries(oldSeries, this.samples[key], now);
            if (merged.length && !seriesEqual(this.samples[key], merged)) {
              this.samples[key] = merged;
            }
          }
        }
        delete this.quarantined[accId];
        changed = true;
      }
      if (liveCid !== null && this.identities[accId] !== liveCid) {
        this.identities[accId] = liveCid;
        changed = true;
      }
    }

    // 2. Inactive accounts: move active samples into quarantine without extending TTL.
    const grouped = new Map();
    for (const key of Object.keys(this.samples)) {
      const accId = accountIdOf(key);
      if (live.has(accId)) continue;
      const kept = pruneSeries(this.samples[key], now);
      delete this.samples[key];
      changed = true;
      if (!kept.length) continue;
      let bucket = grouped.get(accId);
      if (!bucket) {
        bucket = {};
        grouped.set(accId, bucket);
      }
      bucket[key] = kept;
    }

    for (const [accId, movedSamples] of grouped.entries()) {
      const knownCid = normCanonicalId(this.identities[accId]);
      if (Object.prototype.hasOwnProperty.call(this.identities, accId)) {
        delete this.identities[accId];
        changed = true;
      }
      const existing = this.quarantined[accId];
      if (existing) {
        const exCid = normCanonicalId(existing.canonicalId);
        if (identityMatches(exCid, knownCid)) {
          for (const [key, movedSeries] of Object.entries(movedSamples)) {
            const merged = mergeSeries(existing.samples[key], movedSeries, now);
            if (merged.length) existing.samples[key] = merged;
          }
          if (exCid == null && knownCid !== null) existing.canonicalId = knownCid;
        } else {
          this.quarantined[accId] = knownCid
            ? { quarantinedAt: now, canonicalId: knownCid, samples: movedSamples }
            : { quarantinedAt: now, samples: movedSamples };
        }
      } else {
        this.quarantined[accId] = knownCid
          ? { quarantinedAt: now, canonicalId: knownCid, samples: movedSamples }
          : { quarantinedAt: now, samples: movedSamples };
      }
    }

    // 3. Drop stale identity entries for inactive accounts that had no active samples to move.
    for (const accId of Object.keys(this.identities)) {
      if (!live.has(accId)) {
        delete this.identities[accId];
        changed = true;
      }
    }

    if (changed) this.dirty = true;
    return changed;
  }

  save() {
    if (!this.dirty || !this.path || !this.write) return;
    const payload = { samples: this.samples };
    if (Object.keys(this.identities).length) payload.identities = this.identities;
    if (Object.keys(this.quarantined).length) payload.quarantined = this.quarantined;
    this.write(this.path, payload);
    this.dirty = false;
  }
}
