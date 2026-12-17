//! 24-hour usage history per account, for the sparkline and forecasts in the panel.
//!
//! One sample (timestamp, effective remaining %) at most every 5 minutes per
//! account; within that bucket the value is updated in place. Inactive accounts
//! (transient settings read failures, logout, expiry, disable, ignore) are moved
//! into `quarantined` for 24 hours instead of being permanently deleted, and are
//! restored only when the same identity returns as a live valid account.
//! Persisted to `%APPDATA%\t3-deskcat\history.json` (JSON-compatible with Node
//! `server/history-store.mjs`).

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};

const BUCKET_SECS: i64 = 300;
const KEEP_SECS: i64 = 24 * 3600;
const QUARANTINE_TTL_SECS: i64 = 24 * 3600;
const MAX_FUTURE_SKEW_SECS: i64 = 300;

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinedHistory {
    pub quarantined_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_id: Option<String>,
    #[serde(default)]
    pub samples: HashMap<String, Vec<(i64, i32)>>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct History {
    #[serde(default)]
    pub samples: HashMap<String, Vec<(i64, i32)>>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub identities: HashMap<String, String>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub quarantined: HashMap<String, QuarantinedHistory>,
    #[serde(skip)]
    dirty: bool,
}

fn history_path() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("t3-deskcat").join("history.json"))
}

fn account_id_of(key: &str) -> &str {
    key.split_once('|').map(|(id, _)| id).unwrap_or(key)
}

fn norm_canonical_id(raw: Option<&str>) -> Option<String> {
    raw.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn identity_matches(quarantined_cid: Option<&str>, live_cid: Option<&str>) -> bool {
    match quarantined_cid {
        None => true,
        Some(q) => live_cid == Some(q),
    }
}

fn prune_series(series: &[(i64, i32)], now: i64) -> Vec<(i64, i32)> {
    series
        .iter()
        .copied()
        .filter(|(t, _)| now.saturating_sub(*t) <= KEEP_SECS)
        .collect()
}

fn merge_series(older: &[(i64, i32)], newer: &[(i64, i32)], now: i64) -> Vec<(i64, i32)> {
    let mut tagged: Vec<(i64, u8, i32)> = Vec::with_capacity(older.len() + newer.len());
    for (t, v) in older {
        if now.saturating_sub(*t) <= KEEP_SECS {
            tagged.push((*t, 0, *v));
        }
    }
    for (t, v) in newer {
        if now.saturating_sub(*t) <= KEEP_SECS {
            tagged.push((*t, 1, *v));
        }
    }
    if tagged.is_empty() {
        return Vec::new();
    }
    tagged.sort_by_key(|&(t, rank, _)| (t, rank));
    let mut out: Vec<(i64, i32)> = Vec::with_capacity(tagged.len());
    for (ts, _, val) in tagged {
        match out.last_mut() {
            Some(last) if ts.saturating_sub(last.0) < BUCKET_SECS => {
                last.1 = val;
            }
            _ => out.push((ts, val)),
        }
    }
    out
}

impl History {
    pub fn load() -> Self {
        history_path()
            .map(|p| Self::load_from(&p))
            .unwrap_or_default()
    }

    pub fn load_from(path: &Path) -> Self {
        let mut parsed: Self = fs::read_to_string(path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        parsed.sanitize_loaded();
        parsed
    }

    fn sanitize_loaded(&mut self) {
        self.samples.retain(|_, s| !s.is_empty());
        let clean_ids: HashMap<String, String> = self
            .identities
            .drain()
            .filter_map(|(k, v)| norm_canonical_id(Some(&v)).map(|nv| (k, nv)))
            .collect();
        self.identities = clean_ids;
        self.quarantined.retain(|_, entry| {
            entry.canonical_id = norm_canonical_id(entry.canonical_id.as_deref());
            entry.samples.retain(|_, s| !s.is_empty());
            entry.quarantined_at > 0 && !entry.samples.is_empty()
        });
    }

    pub fn save(&mut self) {
        let Some(path) = history_path() else { return };
        self.save_to(&path);
    }

    pub fn save_to(&mut self, path: &Path) {
        if !self.dirty {
            return;
        }
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(body) = serde_json::to_string(self) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, body).is_ok() && fs::rename(&tmp, path).is_ok() {
                self.dirty = false;
            }
        }
    }

    pub fn record(&mut self, id: &str, ts: i64, value: i32) {
        let series = self.samples.entry(id.to_string()).or_default();
        let before_len = series.len();
        let mut changed = false;
        match series.last_mut() {
            // Same 5-minute bucket: keep the timestamp, update the value.
            Some(last) if ts.saturating_sub(last.0) < BUCKET_SECS => {
                if last.1 != value {
                    last.1 = value;
                    changed = true;
                }
            }
            _ => {
                series.push((ts, value));
                changed = true;
            }
        }
        series.retain(|(t, _)| ts.saturating_sub(*t) <= KEEP_SECS);
        if changed || series.len() != before_len {
            self.dirty = true;
        }
    }

    fn sweep_quarantined(&mut self, now: i64) -> bool {
        let mut changed = false;
        let keys: Vec<String> = self.quarantined.keys().cloned().collect();
        for acc_id in keys {
            let drop_entry = if let Some(entry) = self.quarantined.get_mut(&acc_id) {
                if entry.quarantined_at <= 0 {
                    changed = true;
                    true
                } else {
                    if entry.quarantined_at > now.saturating_add(MAX_FUTURE_SKEW_SECS) {
                        entry.quarantined_at = now;
                        changed = true;
                    }
                    if now.saturating_sub(entry.quarantined_at) > QUARANTINE_TTL_SECS {
                        changed = true;
                        true
                    } else {
                        for series in entry.samples.values_mut() {
                            let before = series.len();
                            series.retain(|(t, _)| now.saturating_sub(*t) <= KEEP_SECS);
                            if series.len() != before {
                                changed = true;
                            }
                        }
                        let before_keys = entry.samples.len();
                        entry.samples.retain(|_, s| !s.is_empty());
                        if entry.samples.len() != before_keys {
                            changed = true;
                        }
                        if entry.samples.is_empty() {
                            changed = true;
                            true
                        } else {
                            false
                        }
                    }
                }
            } else {
                false
            };
            if drop_entry {
                self.quarantined.remove(&acc_id);
            }
        }
        changed
    }

    pub fn prune(&mut self, now: i64) {
        let mut removed = false;
        for series in self.samples.values_mut() {
            let before = series.len();
            series.retain(|(t, _)| now.saturating_sub(*t) <= KEEP_SECS);
            if series.len() != before {
                removed = true;
            }
        }
        let before = self.samples.len();
        self.samples.retain(|_, s| !s.is_empty());
        let swept = self.sweep_quarantined(now);
        if removed || self.samples.len() != before || swept {
            self.dirty = true;
        }
    }

    /// Reconciles active `samples` against currently live valid accounts:
    /// - Purges quarantined entries past `QUARANTINE_TTL_SECS` (or empty).
    /// - Restores quarantined samples for live accounts only when identity matches
    ///   (`accountId`, plus `canonicalId` when recorded); mismatched identities drop old history.
    /// - Moves inactive accounts out of `samples` into `quarantined` without extending an
    ///   existing `quarantined_at` timestamp, keeping active `samples` free of offline data
    ///   and preventing transient settings read failures or logouts from wiping history.
    pub fn reconcile_accounts(
        &mut self,
        live_identities: &HashMap<String, Option<String>>,
        now: i64,
    ) -> bool {
        let mut changed = self.sweep_quarantined(now);

        // 1. Live accounts: detect hot identity swaps and restore matching quarantined history.
        for (acc_id, raw_cid) in live_identities {
            let live_cid = norm_canonical_id(raw_cid.as_deref());
            let prev_cid = norm_canonical_id(self.identities.get(acc_id).map(String::as_str));
            if let (Some(p), Some(l)) = (prev_cid.as_deref(), live_cid.as_deref()) {
                if p != l {
                    let before = self.samples.len();
                    self.samples.retain(|k, _| account_id_of(k) != acc_id);
                    if self.samples.len() != before {
                        changed = true;
                    }
                    if self.quarantined.remove(acc_id).is_some() {
                        changed = true;
                    }
                }
            }
            if let Some(entry) = self.quarantined.remove(acc_id) {
                changed = true;
                let q_cid = norm_canonical_id(entry.canonical_id.as_deref());
                if identity_matches(q_cid.as_deref(), live_cid.as_deref()) {
                    for (key, old_series) in entry.samples {
                        let cur = self.samples.get(&key).map(Vec::as_slice).unwrap_or(&[]);
                        let merged = merge_series(&old_series, cur, now);
                        if !merged.is_empty() {
                            self.samples.insert(key, merged);
                        }
                    }
                }
            }
            if let Some(l) = live_cid {
                if self.identities.get(acc_id).map(String::as_str) != Some(l.as_str()) {
                    self.identities.insert(acc_id.clone(), l);
                    changed = true;
                }
            }
        }

        // 2. Inactive accounts: move active samples into quarantine without extending TTL.
        let inactive_keys: Vec<String> = self
            .samples
            .keys()
            .filter(|k| !live_identities.contains_key(account_id_of(k)))
            .cloned()
            .collect();
        let mut grouped: HashMap<String, HashMap<String, Vec<(i64, i32)>>> = HashMap::new();
        for key in inactive_keys {
            if let Some(series) = self.samples.remove(&key) {
                changed = true;
                let kept = prune_series(&series, now);
                if !kept.is_empty() {
                    let acc_id = account_id_of(&key).to_string();
                    grouped.entry(acc_id).or_default().insert(key, kept);
                }
            }
        }

        for (acc_id, moved_samples) in grouped {
            let known_cid = norm_canonical_id(self.identities.remove(&acc_id).as_deref());
            if known_cid.is_some() {
                changed = true;
            }
            if let Some(existing) = self.quarantined.get_mut(&acc_id) {
                let ex_cid = norm_canonical_id(existing.canonical_id.as_deref());
                if identity_matches(ex_cid.as_deref(), known_cid.as_deref()) {
                    for (key, moved_series) in moved_samples {
                        let cur = existing.samples.get(&key).map(Vec::as_slice).unwrap_or(&[]);
                        let merged = merge_series(cur, &moved_series, now);
                        if !merged.is_empty() {
                            existing.samples.insert(key, merged);
                        }
                    }
                    if ex_cid.is_none() && known_cid.is_some() {
                        existing.canonical_id = known_cid;
                    }
                } else {
                    *existing = QuarantinedHistory {
                        quarantined_at: now,
                        canonical_id: known_cid,
                        samples: moved_samples,
                    };
                }
            } else {
                self.quarantined.insert(
                    acc_id,
                    QuarantinedHistory {
                        quarantined_at: now,
                        canonical_id: known_cid,
                        samples: moved_samples,
                    },
                );
            }
        }

        // 3. Drop stale identity entries for inactive accounts that had no active samples.
        let before_ids = self.identities.len();
        self.identities.retain(|id, _| live_identities.contains_key(id));
        if self.identities.len() != before_ids {
            changed = true;
        }

        if changed {
            self.dirty = true;
        }
        changed
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn tmp_history_path(tag: &str) -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        std::env::temp_dir()
            .join(format!("deskcat-history-test-{tag}-{nanos}"))
            .join("history.json")
    }

    fn live_map(pairs: &[(&str, Option<&str>)]) -> HashMap<String, Option<String>> {
        pairs
            .iter()
            .map(|(k, v)| ((*k).to_string(), v.map(str::to_string)))
            .collect()
    }

    #[test]
    fn buckets_and_prunes() {
        let mut h = History::default();
        h.record("a", 0, 90);
        h.record("a", 120, 80); // same bucket -> updated
        h.record("a", 240, 70);
        assert_eq!(h.samples["a"], vec![(0, 70)]);
        h.record("a", 360, 60); // new bucket
        assert_eq!(h.samples["a"].len(), 2);
        h.record("a", 361 + KEEP_SECS, 50); // first two fall out of 24h
        assert_eq!(h.samples["a"], vec![(361 + KEEP_SECS, 50)]);
    }

    #[test]
    fn quarantines_and_restores_same_identity_across_restart() {
        let path = tmp_history_path("restore");
        let dir = path.parent().unwrap().to_path_buf();
        let t0 = 1_700_000_000;

        let mut h = History::default();
        h.reconcile_accounts(&live_map(&[("ag:a", Some("ag:path:aaa"))]), t0);
        h.record("ag:a", t0, 80);
        h.record("ag:a|5h", t0, 75);
        h.save_to(&path);

        // Simulated transient logout / settings read failure: live set drops ag:a.
        let mut h2 = History::load_from(&path);
        h2.reconcile_accounts(&live_map(&[]), t0 + 100);
        assert!(!h2.samples.contains_key("ag:a"));
        assert!(!h2.samples.contains_key("ag:a|5h"));
        assert_eq!(h2.quarantined["ag:a"].quarantined_at, t0 + 100);
        assert_eq!(h2.quarantined["ag:a"].canonical_id.as_deref(), Some("ag:path:aaa"));
        h2.save_to(&path);

        // Restart while still offline: stays quarantined and out of active samples.
        let mut h3 = History::load_from(&path);
        assert!(!h3.samples.contains_key("ag:a"));
        assert_eq!(h3.quarantined["ag:a"].samples["ag:a"], vec![(t0, 80)]);

        // Same identity returns with a fresh reading; even if recorded before reconcile, merge keeps both.
        h3.record("ag:a", t0 + 600, 55);
        h3.reconcile_accounts(&live_map(&[("ag:a", Some("ag:path:aaa"))]), t0 + 600);
        assert!(!h3.quarantined.contains_key("ag:a"));
        assert_eq!(h3.samples["ag:a"], vec![(t0, 80), (t0 + 600, 55)]);
        assert_eq!(h3.samples["ag:a|5h"], vec![(t0, 75)]);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_restore_when_canonical_id_changes() {
        let t0 = 1_700_000_000;
        let mut h = History::default();
        h.reconcile_accounts(&live_map(&[("claude:kai", Some("claude:path:old"))]), t0);
        h.record("claude:kai", t0, 90);
        h.reconcile_accounts(&live_map(&[]), t0 + 60);
        assert!(h.quarantined.contains_key("claude:kai"));

        // Different canonical_id under the same account id must NOT inherit old history.
        h.reconcile_accounts(&live_map(&[("claude:kai", Some("claude:path:new"))]), t0 + 120);
        assert!(!h.quarantined.contains_key("claude:kai"));
        assert!(!h.samples.contains_key("claude:kai"));
        assert_eq!(h.identities.get("claude:kai").map(String::as_str), Some("claude:path:new"));

        // Hot swap without going offline also clears stale samples for the previous identity.
        h.record("claude:kai", t0 + 120, 40);
        h.reconcile_accounts(&live_map(&[("claude:kai", Some("claude:path:third"))]), t0 + 180);
        assert!(!h.samples.contains_key("claude:kai"));
    }

    #[test]
    fn expires_quarantined_entries_after_24h_ttl_without_refreshing_clock() {
        let t0 = 1_700_000_000;
        let mut h = History::default();
        h.reconcile_accounts(&live_map(&[("ag:a", Some("ag:path:aaa"))]), t0);
        h.record("ag:a", t0, 80);

        // Quarantined at t0 + 10.
        let q_at = t0 + 10;
        h.reconcile_accounts(&live_map(&[]), q_at);
        assert_eq!(h.quarantined["ag:a"].quarantined_at, q_at);

        // Repeated offline refreshes must NOT extend quarantined_at.
        h.reconcile_accounts(&live_map(&[]), q_at + 3600);
        assert_eq!(h.quarantined["ag:a"].quarantined_at, q_at);

        // Exactly at 24h TTL (using a sample placed at q_at so the sample itself is still within 24h).
        h.quarantined.get_mut("ag:a").unwrap().samples.insert("ag:a".into(), vec![(q_at, 80)]);
        h.reconcile_accounts(&live_map(&[]), q_at + QUARANTINE_TTL_SECS);
        assert!(h.quarantined.contains_key("ag:a"));

        // 1 second past 24h TTL: purged permanently, even if the account returns afterwards.
        h.reconcile_accounts(&live_map(&[]), q_at + QUARANTINE_TTL_SECS + 1);
        assert!(!h.quarantined.contains_key("ag:a"));
        h.reconcile_accounts(&live_map(&[("ag:a", Some("ag:path:aaa"))]), q_at + QUARANTINE_TTL_SECS + 2);
        assert!(!h.samples.contains_key("ag:a"));
    }

    #[test]
    fn loads_legacy_history_and_matches_node_json_schema() {
        let path = tmp_history_path("legacy");
        let dir = path.parent().unwrap().to_path_buf();
        fs::create_dir_all(&dir).unwrap();
        let t0 = 1_700_000_000;
        fs::write(&path, format!(r#"{{"samples":{{"claude:kai":[[{t0},50]]}}}}"#)).unwrap();

        let mut h = History::load_from(&path);
        assert!(h.quarantined.is_empty());
        // Offline before identity was ever recorded -> quarantined without canonicalId.
        h.reconcile_accounts(&live_map(&[]), t0 + 30);
        h.save_to(&path);
        let raw = fs::read_to_string(&path).unwrap();
        let json: serde_json::Value = serde_json::from_str(&raw).unwrap();
        assert_eq!(json["quarantined"]["claude:kai"]["quarantinedAt"], t0 + 30);
        assert!(json["quarantined"]["claude:kai"].get("canonicalId").is_none());
        assert!(json.get("identities").is_none());

        // Same accountId returns -> restored and identity recorded.
        h.reconcile_accounts(&live_map(&[("claude:kai", Some("claude:path:k1"))]), t0 + 60);
        assert_eq!(h.samples["claude:kai"], vec![(t0, 50)]);
        assert_eq!(h.identities.get("claude:kai").map(String::as_str), Some("claude:path:k1"));
        h.save_to(&path);
        let raw2 = fs::read_to_string(&path).unwrap();
        let json2: serde_json::Value = serde_json::from_str(&raw2).unwrap();
        assert!(json2.get("quarantined").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn clamps_far_future_quarantine_timestamp_and_merges_same_bucket() {
        let t0 = 1_700_000_000;
        let mut h = History::default();
        h.quarantined.insert(
            "ag:a".into(),
            QuarantinedHistory {
                quarantined_at: t0 + 999_999,
                canonical_id: Some("ag:path:a".into()),
                samples: HashMap::from([("ag:a".into(), vec![(t0, 70)])]),
            },
        );
        h.reconcile_accounts(&live_map(&[]), t0 + 10);
        assert_eq!(h.quarantined["ag:a"].quarantined_at, t0 + 10);

        // Same 5-minute bucket update prefers newer live value while keeping bucket anchor.
        h.record("ag:a", t0 + 100, 55);
        h.reconcile_accounts(&live_map(&[("ag:a", Some("ag:path:a"))]), t0 + 100);
        assert_eq!(h.samples["ag:a"], vec![(t0, 55)]);
    }
}
