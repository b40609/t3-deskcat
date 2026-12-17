//! Last-known-good quota cache + unified per-account rate-limit & error backoff.
//!
//! Every provider (Claude, Antigravity, Codex) shares this cache so:
//! * every successful fetch is persisted to disk and shown immediately on restart;
//! * deliberate throttle skips (within the safe refresh interval, no error) return
//!   the cached numbers with `status = "ok"` and their true `updated_at`, never
//!   triggering false "Data may be out of date" warnings;
//! * rate-limit responses (HTTP 429 / 503) honor `Retry-After` and apply exponential
//!   backoff (2 -> 4 -> 8 -> 16 -> 30 min), showing `status = "stale"` with the
//!   remaining cooldown so neither background ticks nor rapid clicks keep tripping
//!   the server-side limit;
//! * transient network / 5xx errors apply a shorter backoff (1 -> 2 -> 5 min) for
//!   background polls while still allowing explicit manual retries;
//! * locally expired credentials keep their last-known numbers marked `"expired"`
//!   without burning network attempts or blocking instant recovery once refreshed.

use crate::models::{AccountQuota, ProviderKind};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::PathBuf;

const RATELIMIT_BASE_SECS: i64 = 120;
const RATELIMIT_MAX_SECS: i64 = 1800;
const ERROR_BASE_SECS: i64 = 60;
const ERROR_MAX_SECS: i64 = 300;
/// Antigravity observations older than this are history (same limit as `providers::antigravity`).
const ANTIGRAVITY_MAX_OBSERVATION_AGE_SECS: i64 = 24 * 3600;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Backoff {
    pub next_allowed_at: i64,
    pub strikes: u32,
    /// True for HTTP 429 / 503 rate limits (strictly respected even on manual refresh).
    /// False for transient network / 5xx errors (skipped automatically, retryable manually).
    #[serde(default = "default_true")]
    pub is_rate_limit: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Default, Serialize, Deserialize)]
pub struct QuotaCache {
    /// Last successful result per account id.
    pub last_good: HashMap<String, AccountQuota>,
    #[serde(default)]
    pub backoff: HashMap<String, Backoff>,
    #[serde(default)]
    pub last_attempt: HashMap<String, i64>,
    #[serde(default)]
    pub last_error: HashMap<String, String>,
    #[serde(default)]
    pub last_expired: HashMap<String, String>,
    /// Subset of `last_expired` whose token simply lapsed from disuse ("idle"),
    /// as opposed to a sign-in the server rejected.
    #[serde(default)]
    pub last_idle: HashSet<String>,
    /// One-time migration: Antigravity accounts marked expired before "idle" existed
    /// are re-checked once so a lapsed token shows as idle instead.
    #[serde(default)]
    idle_migrated: bool,
    #[serde(skip)]
    dirty: bool,
}

fn cache_path() -> Option<PathBuf> {
    dirs::config_dir().map(|d| d.join("t3-deskcat").join("quota_cache.json"))
}

impl QuotaCache {
    pub fn load() -> Self {
        let mut cache: Self = cache_path()
            .and_then(|p| fs::read_to_string(p).ok())
            .and_then(|raw| serde_json::from_str(&raw).ok())
            .unwrap_or_default();
        cache.migrate_idle();
        cache
    }

    fn migrate_idle(&mut self) {
        if self.idle_migrated {
            return;
        }
        // T3 Antigravity instances ("ag:antigravity", "ag:antigravity_*"); the agy CLI ("ag:agy")
        // and legacy files keep their state.
        self.last_expired
            .retain(|id, _| !id.starts_with("ag:antigravity"));
        self.idle_migrated = true;
        self.dirty = true;
    }

    pub fn save(&mut self) {
        if !self.dirty {
            return;
        }
        let Some(path) = cache_path() else { return };
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        if let Ok(body) = serde_json::to_string(self) {
            let tmp = path.with_extension("json.tmp");
            if fs::write(&tmp, body).is_ok() && fs::rename(&tmp, &path).is_ok() {
                self.dirty = false;
            }
        }
    }

    /// Remaining backoff seconds for diagnostics / UI, if currently active.
    pub fn backoff_remaining(&self, id: &str, now: i64) -> Option<(i64, bool)> {
        let b = self.backoff.get(id)?;
        (b.next_allowed_at > now).then_some((b.next_allowed_at - now, b.is_rate_limit))
    }

    /// Timestamp of the last successful fetch for this account, if any.
    pub fn last_good_updated_at(&self, id: &str) -> Option<i64> {
        self.last_good.get(id).map(|a| a.updated_at)
    }

    /// True if this account has a window < 100% whose reset timestamp has passed
    /// since the cached snapshot was fetched.
    pub fn has_passed_reset(&self, id: &str, now: i64) -> bool {
        let Some(cached) = self.last_good.get(id) else {
            return false;
        };
        cached
            .primary_windows
            .iter()
            .chain(cached.extra_windows.iter())
            .any(|w| {
                w.remaining_percent < 100
                    && w.reset_at.is_some_and(|r| r <= now && r > cached.updated_at)
            })
    }

    /// True when the account was last recorded as expired (no point re-hitting the
    /// network until the credential file actually changes or the user forces a refresh).
    pub fn is_known_expired(&self, id: &str) -> bool {
        self.last_expired.contains_key(id)
    }

    /// Clear local expired state (e.g. when a credential file's mtime changed).
    pub fn clear_expired(&mut self, id: &str) {
        let had_idle = self.last_idle.remove(id);
        if self.last_expired.remove(id).is_some() || had_idle {
            self.dirty = true;
        }
    }

    /// Drop any previously cached `last_good` quota snapshot for an account whose
    /// authoritative local cache no longer has fresh limits (e.g. T3 Antigravity).
    pub fn clear_last_good(&mut self, id: &str) {
        if self.last_good.remove(id).is_some() {
            self.dirty = true;
        }
    }

    /// True when the account was recorded as expired/revoked (not merely idle).
    pub fn is_known_revoked(&self, id: &str) -> bool {
        self.last_expired.contains_key(id) && !self.last_idle.contains(id)
    }

    /// Drops all cached state for accounts absent from `keep_ids`.
    pub fn prune(&mut self, keep_ids: &HashSet<String>) -> bool {
        let before = self.last_good.len()
            + self.backoff.len()
            + self.last_attempt.len()
            + self.last_error.len()
            + self.last_expired.len()
            + self.last_idle.len();
        self.last_good.retain(|id, _| keep_ids.contains(id));
        self.backoff.retain(|id, _| keep_ids.contains(id));
        self.last_attempt.retain(|id, _| keep_ids.contains(id));
        self.last_error.retain(|id, _| keep_ids.contains(id));
        self.last_expired.retain(|id, _| keep_ids.contains(id));
        self.last_idle.retain(|id| keep_ids.contains(id));
        let after = self.last_good.len()
            + self.backoff.len()
            + self.last_attempt.len()
            + self.last_error.len()
            + self.last_expired.len()
            + self.last_idle.len();
        if after != before {
            self.dirty = true;
            true
        } else {
            false
        }
    }

    /// "expired" or "idle": the status to keep showing for a known-expired account.
    fn expired_status(&self, id: &str) -> &'static str {
        if self.last_idle.contains(id) { "idle" } else { "expired" }
    }

    /// Whether we are allowed to hit the network for this account right now.
    ///
    /// * Rate-limit backoffs (429 / 503) are always respected.
    /// * Non-rate-limit error backoffs can be bypassed when `allow_retry_errors` is true
    ///   (manual refresh).
    /// * `min_interval` applies to every account with a recorded `last_attempt`, even
    ///   when `last_good` is empty, preventing uncached error loops from hammering APIs.
    pub fn may_fetch(
        &self,
        id: &str,
        now: i64,
        min_interval: i64,
        allow_retry_errors: bool,
    ) -> bool {
        if let Some(b) = self.backoff.get(id) {
            if now < b.next_allowed_at {
                if b.is_rate_limit || !allow_retry_errors {
                    return false;
                }
            }
        }
        match self.last_attempt.get(id) {
            Some(last) => now - last >= min_interval,
            None => true,
        }
    }

    pub fn note_attempt(&mut self, id: &str, now: i64) {
        self.last_attempt.insert(id.to_string(), now);
        self.dirty = true;
    }

    /// Merge a fresh fetch result with the cache and return what should be displayed.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn reconcile(&mut self, fresh: AccountQuota, now: i64) -> AccountQuota {
        self.reconcile_outcome(fresh, None, now)
    }

    /// Merge a fresh fetch result with optional server `Retry-After` duration.
    pub fn reconcile_outcome(
        &mut self,
        fresh: AccountQuota,
        retry_after_secs: Option<i64>,
        now: i64,
    ) -> AccountQuota {
        self.dirty = true;
        match fresh.status.as_str() {
            "ok" => {
                self.backoff.remove(&fresh.id);
                self.last_error.remove(&fresh.id);
                self.last_expired.remove(&fresh.id);
                self.last_idle.remove(&fresh.id);
                // Anchor `last_attempt` to at least `fresh.updated_at` so a fresh zero-network
                // local read (`.claude.json` / Codex `.jsonl`) also satisfies the refresh interval
                // instead of triggering a redundant HTTP call on the very next 30 s tick.
                if fresh.updated_at > 0 {
                    self.last_attempt
                        .entry(fresh.id.clone())
                        .and_modify(|prev| {
                            if fresh.updated_at > *prev {
                                *prev = fresh.updated_at;
                            }
                        })
                        .or_insert(fresh.updated_at);
                }
                self.last_good.insert(fresh.id.clone(), fresh.clone());
                fresh
            }
            // Expired / revoked credentials: drop `last_good` so stale quotas never resurface or roll over to 100%.
            "expired" => {
                self.backoff.remove(&fresh.id);
                self.last_error.remove(&fresh.id);
                self.last_good.remove(&fresh.id);
                self.last_idle.remove(&fresh.id);
                let note = fresh.error.clone().unwrap_or_else(|| crate::tr!("憑證已過期"));
                self.last_expired.insert(fresh.id.clone(), note.clone());
                let mut f = fresh;
                f.primary_windows.clear();
                f.extra_windows.clear();
                f.effective_remaining = 0;
                f.error = Some(note);
                f
            }
            // Idle (lapsed) token: keep showing the last-known numbers marked idle.
            "idle" => {
                self.backoff.remove(&fresh.id);
                self.last_error.remove(&fresh.id);
                let note = fresh.error.clone();
                if let Some(ref msg) = note {
                    self.last_expired.insert(fresh.id.clone(), msg.clone());
                } else {
                    self.last_expired.insert(fresh.id.clone(), crate::tr!("憑證已過期"));
                }
                self.last_idle.insert(fresh.id.clone());
                match self.cached_view_with_status(&fresh, now, "idle", note) {
                    Some(last) => last,
                    None => fresh,
                }
            }
            "cooldown" => {
                let was_revoked = self.is_known_revoked(&fresh.id) && !self.last_good.contains_key(&fresh.id);
                let b = self.backoff.entry(fresh.id.clone()).or_default();
                if !b.is_rate_limit {
                    b.strikes = 0;
                    b.is_rate_limit = true;
                }
                b.strikes = (b.strikes + 1).min(10);
                let exp_wait = (RATELIMIT_BASE_SECS << (b.strikes - 1).min(6)).min(RATELIMIT_MAX_SECS);
                let wait = retry_after_secs
                    .filter(|s| *s > 0)
                    .map(|s| s.max(exp_wait).min(RATELIMIT_MAX_SECS))
                    .unwrap_or(exp_wait);
                b.next_allowed_at = now + wait;
                let mins = (wait + 59) / 60;
                let note = Some(crate::tr!(
                    "429 冷卻，{m} 分後重試",
                    m = mins.max(1)
                ));
                if let Some(ref msg) = note {
                    self.last_error.insert(fresh.id.clone(), msg.clone());
                }
                if was_revoked {
                    let mut f = fresh;
                    f.status = "expired".to_string();
                    f.primary_windows.clear();
                    f.extra_windows.clear();
                    f.effective_remaining = 0;
                    f.error = self.last_expired.get(&f.id).cloned();
                    return f;
                }
                self.last_expired.remove(&fresh.id);
                self.last_idle.remove(&fresh.id);
                let mut f = fresh;
                f.error = note.clone();
                self.cached_view_with_status(&f, now, "stale", note).unwrap_or(f)
            }
            _ => {
                let was_revoked = self.is_known_revoked(&fresh.id) && !self.last_good.contains_key(&fresh.id);
                let b = self.backoff.entry(fresh.id.clone()).or_default();
                if b.is_rate_limit && b.next_allowed_at <= now {
                    b.strikes = 0;
                }
                b.is_rate_limit = false;
                b.strikes = (b.strikes + 1).min(6);
                let wait = (ERROR_BASE_SECS << (b.strikes - 1).min(4)).min(ERROR_MAX_SECS);
                b.next_allowed_at = now + wait;
                let note = fresh.error.clone();
                if let Some(ref msg) = note {
                    self.last_error.insert(fresh.id.clone(), msg.clone());
                }
                if was_revoked {
                    let mut f = fresh;
                    f.status = "expired".to_string();
                    f.primary_windows.clear();
                    f.extra_windows.clear();
                    f.effective_remaining = 0;
                    f.error = self.last_expired.get(&f.id).cloned();
                    return f;
                }
                self.last_expired.remove(&fresh.id);
                self.last_idle.remove(&fresh.id);
                self.cached_view_with_status(&fresh, now, "stale", note)
                    .unwrap_or(fresh)
            }
        }
    }

    /// Result for an account we deliberately did not fetch this round.
    ///
    /// * If the account is in backoff (429 or transient error), returns `"stale"` with
    ///   an explicit reason and remaining wait time.
    /// * If the account is known-expired (credential unchanged), keeps `"expired"`.
    /// * If skipped purely due to the healthy refresh interval (no error, no backoff),
    ///   returns `"ok"` with the cached numbers and their true `updated_at` so UI
    ///   surfaces never cry "Data may be out of date" during normal throttling.
    pub fn skipped(&self, id: &str, fallback: AccountQuota, now: i64) -> AccountQuota {
        let mut f = fallback;
        f.id = id.to_string();

        if let Some(exp_msg) = self.last_expired.get(id) {
            let note = Some(exp_msg.clone());
            let status = self.expired_status(id);
            f.status = status.to_string();
            f.error = note.clone();
            if status == "expired" {
                f.primary_windows.clear();
                f.extra_windows.clear();
                f.effective_remaining = 0;
                return f;
            }
            return self
                .cached_view_with_status(&f, now, status, note)
                .unwrap_or(f);
        }

        if let Some(b) = self.backoff.get(id).filter(|b| b.next_allowed_at > now) {
            let mins = ((b.next_allowed_at - now) + 59) / 60;
            let note = if b.is_rate_limit {
                Some(crate::tr!(
                    "429 冷卻，{m} 分後重試",
                    m = mins.max(1)
                ))
            } else {
                self.last_error
                    .get(id)
                    .cloned()
                    .or_else(|| Some(crate::tr!("連線失敗，{m} 分後重試", m = mins.max(1))))
            };
            f.status = if b.is_rate_limit {
                "cooldown".to_string()
            } else {
                "error".to_string()
            };
            f.error = note.clone();
            return self
                .cached_view_with_status(&f, now, "stale", note)
                .unwrap_or(f);
        }

        if let Some(cached) = self.cached_view_with_status(&f, now, "ok", None) {
            return cached;
        }
        f
    }

    fn cached_view_with_status(
        &self,
        current: &AccountQuota,
        now: i64,
        status: &str,
        note: Option<String>,
    ) -> Option<AccountQuota> {
        let cached = self.last_good.get(&current.id)?;
        let mut acc = cached.clone();
        // Keep the live display name / plan if we have them.
        acc.name = current.name.clone();
        if current.plan.is_some() {
            acc.plan = current.plan.clone();
        }
        acc.status = status.to_string();
        acc.error = note;
        // updated_at stays at the time the cached data was actually fetched.

        // Any window whose reset time has passed is full again (all providers, including Antigravity).
        rollover_passed_resets(&mut acc, now);

        // Antigravity observations older than a day stay marked as stale history.
        if acc.provider == ProviderKind::Antigravity
            && now - acc.updated_at > ANTIGRAVITY_MAX_OBSERVATION_AGE_SECS
            && acc.status == "ok"
        {
            acc.status = "stale".into();
            acc.error = Some(crate::tr!("顯示上次記錄的額度"));
        }
        Some(acc)
    }
}

pub(crate) fn rollover_passed_resets(acc: &mut AccountQuota, now: i64) {
    let mut changed = false;
    for w in acc.primary_windows.iter_mut().chain(acc.extra_windows.iter_mut()) {
        if let Some(r) = w.reset_at {
            if r <= now {
                w.remaining_percent = 100;
                w.reset_at = None;
                changed = true;
            }
        }
    }
    if changed {
        let min = acc
            .primary_windows
            .iter()
            .filter(|w| !w.label.contains(' '))
            .map(|w| w.remaining_percent)
            .min()
            .or_else(|| acc.primary_windows.iter().map(|w| w.remaining_percent).min());
        if let Some(min) = min {
            acc.effective_remaining = min;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ProviderKind, QuotaWindow};

    fn acc(status: &str, pct: i32, reset_at: Option<i64>) -> AccountQuota {
        AccountQuota {
            id: "claude:a".into(),
            provider: ProviderKind::Claude,
            name: "A".into(),
            plan: Some("Pro".into()),
            effective_remaining: pct,
            primary_windows: vec![QuotaWindow {
                id: None,
                label: "5h".into(),
                remaining_percent: pct,
                reset_at,
            }],
            extra_windows: vec![],
            status: status.into(),
            error: None,
            updated_at: 1000,
        }
    }

    #[test]
    fn rate_limit_keeps_last_good_numbers() {
        let mut c = QuotaCache::default();
        c.reconcile(acc("ok", 64, None), 1000);
        // two 429s in a row must still show 64%, not 0%
        let a = c.reconcile(acc("cooldown", 0, None), 1100);
        let b = c.reconcile(acc("cooldown", 0, None), 1400);
        assert_eq!(a.effective_remaining, 64);
        assert_eq!(b.effective_remaining, 64);
        assert_eq!(b.status, "stale");
        assert!(b.error.is_some());
        assert_eq!(b.updated_at, 1000);
    }

    #[test]
    fn backoff_honors_retry_after_and_resets_on_success() {
        let mut c = QuotaCache::default();
        // retry_after=0 (Anthropic bug) still enforces base backoff of 120s
        c.reconcile_outcome(acc("cooldown", 0, None), Some(0), 0);
        assert_eq!(c.backoff["claude:a"].next_allowed_at, 120);
        assert!(c.backoff["claude:a"].is_rate_limit);
        assert!(!c.may_fetch("claude:a", 100, 0, true));

        // Larger server Retry-After (600s > 240s exp) is respected
        c.reconcile_outcome(acc("cooldown", 0, None), Some(600), 200);
        assert_eq!(c.backoff["claude:a"].next_allowed_at, 800);
        assert!(!c.may_fetch("claude:a", 799, 0, true));
        assert!(c.may_fetch("claude:a", 800, 0, false));

        c.reconcile_outcome(acc("ok", 50, None), None, 900);
        assert!(c.backoff.get("claude:a").is_none());
    }

    #[test]
    fn healthy_throttle_skip_returns_ok_not_stale() {
        let mut c = QuotaCache::default();
        c.note_attempt("claude:a", 1000);
        c.reconcile(acc("ok", 82, None), 1000);
        assert!(!c.may_fetch("claude:a", 1060, 180, false));
        let shown = c.skipped("claude:a", acc("error", 0, None), 1060);
        assert_eq!(shown.status, "ok");
        assert!(shown.error.is_none());
        assert_eq!(shown.effective_remaining, 82);
        assert_eq!(shown.updated_at, 1000);
    }

    #[test]
    fn uncached_account_still_respects_min_interval_and_error_backoff() {
        let mut c = QuotaCache::default();
        c.note_attempt("claude:new", 1000);
        assert!(!c.may_fetch("claude:new", 1010, 60, false));
        assert!(c.may_fetch("claude:new", 1060, 60, false));

        // Transient error backs off for background polls, but manual refresh may retry
        let mut err = acc("error", 0, None);
        err.id = "claude:new".into();
        err.error = Some("連線失敗".into());
        c.reconcile_outcome(err, None, 1060);
        assert!(!c.may_fetch("claude:new", 1090, 0, false));
        assert!(c.may_fetch("claude:new", 1090, 0, true));
    }

    #[test]
    fn passed_reset_window_shows_full_for_probed_providers() {
        let mut c = QuotaCache::default();
        c.reconcile(acc("ok", 10, Some(2000)), 1000);
        assert!(c.has_passed_reset("claude:a", 2500));
        let s = c.reconcile(acc("error", 0, None), 2500);
        assert_eq!(s.effective_remaining, 100);
    }

    #[test]
    fn antigravity_cached_view_rolls_over_passed_reset_to_full() {
        let mut c = QuotaCache::default();
        let mut ag = acc("ok", 10, Some(2000));
        ag.id = "ag:a".into();
        ag.provider = ProviderKind::Antigravity;
        c.reconcile(ag.clone(), 1000);

        // Before the reset a throttled skip still shows the fresh observation.
        let before = c.skipped("ag:a", ag.clone(), 1500);
        assert_eq!(before.status, "ok");

        // After the reset: window rolls over to 100% and reset_at clears; status stays ok.
        let after = c.skipped("ag:a", ag.clone(), 2500);
        assert_eq!(after.status, "ok");
        assert_eq!(after.error, None);
        assert_eq!(after.effective_remaining, 100);
        assert_eq!(after.primary_windows[0].remaining_percent, 100);
        assert_eq!(after.primary_windows[0].reset_at, None);
        assert_eq!(after.updated_at, 1000);

        let mut err = ag.clone();
        err.status = "error".into();
        err.effective_remaining = 0;
        let s = c.reconcile(err, 2500);
        assert_eq!(s.effective_remaining, 100);
        assert_eq!(s.status, "stale");

        // Older than a day without any reset time is history too.
        let mut weekly = ag;
        weekly.primary_windows[0].reset_at = None;
        c.reconcile(weekly.clone(), 1000);
        assert_eq!(c.skipped("ag:a", weekly, 1000 + 2 * 86_400).status, "stale");
    }

    #[test]
    fn migration_rechecks_old_antigravity_expired_entries_once() {
        let mut c = QuotaCache::default();
        c.last_expired.insert("ag:antigravity_ryan".into(), "old".into());
        c.last_expired.insert("ag:agy".into(), "cli".into());
        c.last_expired.insert("claude:a".into(), "x".into());
        c.migrate_idle();
        assert!(!c.is_known_expired("ag:antigravity_ryan"));
        assert!(c.is_known_expired("ag:agy"));
        assert!(c.is_known_expired("claude:a"));
        // Runs once only.
        c.last_expired.insert("ag:antigravity_ryan".into(), "new".into());
        c.migrate_idle();
        assert!(c.is_known_expired("ag:antigravity_ryan"));
    }

    #[test]
    fn idle_keeps_last_known_numbers_and_status_until_credentials_change() {
        let mut c = QuotaCache::default();
        c.reconcile(acc("ok", 60, Some(5000)), 1000);
        let mut fresh = acc("idle", 0, None);
        fresh.primary_windows.clear();
        fresh.error = Some("idle".into());
        let shown = c.reconcile(fresh, 1100);
        assert_eq!(shown.status, "idle");
        assert_eq!(shown.effective_remaining, 60);
        assert!(c.is_known_expired("claude:a"));

        // Skipped rounds keep "idle", never "expired".
        let sk = c.skipped("claude:a", acc("ok", 0, None), 1200);
        assert_eq!(sk.status, "idle");
        assert_eq!(sk.effective_remaining, 60);
        // The window reset while idle -> shown as full.
        let later = c.skipped("claude:a", acc("ok", 0, None), 6000);
        assert_eq!(later.effective_remaining, 100);

        // A real auth failure afterwards turns it into "expired" and drops last_good.
        let mut rejected = acc("expired", 0, None);
        rejected.primary_windows.clear();
        let exp = c.reconcile(rejected, 1300);
        assert_eq!(exp.status, "expired");
        assert!(exp.primary_windows.is_empty());
        assert_eq!(c.skipped("claude:a", acc("ok", 0, None), 1400).status, "expired");
        assert!(c.skipped("claude:a", acc("ok", 0, None), 1400).primary_windows.is_empty());

        // A credential change clears both.
        c.clear_expired("claude:a");
        assert!(!c.is_known_expired("claude:a"));
        assert!(c.last_idle.is_empty());
    }

    #[test]
    fn expired_drops_last_good_and_never_rolls_over_to_full() {
        let mut c = QuotaCache::default();
        c.reconcile(acc("ok", 80, Some(5000)), 1000);
        let mut fresh = acc("expired", 0, None);
        fresh.primary_windows.clear();
        fresh.error = Some("憑證已過期".into());
        let e = c.reconcile(fresh.clone(), 1100);
        assert_eq!(e.status, "expired");
        assert_eq!(e.effective_remaining, 0);
        assert!(e.primary_windows.is_empty());
        assert_eq!(e.error.as_deref(), Some("憑證已過期"));
        assert!(!c.last_good.contains_key("claude:a"));

        // Skipping while still expired keeps status="expired" with empty windows.
        let sk = c.skipped("claude:a", acc("ok", 0, None), 1200);
        assert_eq!(sk.status, "expired");
        assert_eq!(sk.effective_remaining, 0);
        assert!(sk.primary_windows.is_empty());

        // Even after the old reset passes, expired never fabricates 100%.
        let later = c.reconcile(fresh.clone(), 6000);
        assert_eq!(later.effective_remaining, 0);
        assert!(later.primary_windows.is_empty());

        // A transient offline error on a known-revoked account does not resurrect it as `error`.
        let mut net_err = acc("error", 0, None);
        net_err.primary_windows.clear();
        net_err.error = Some("offline".into());
        let still_exp = c.reconcile(net_err, 6100);
        assert_eq!(still_exp.status, "expired");
        assert!(still_exp.primary_windows.is_empty());

        // Pruning drops entries not in keep_ids.
        let keep: HashSet<String> = ["claude:other".to_string()].into_iter().collect();
        assert!(c.prune(&keep));
        assert!(!c.is_known_expired("claude:a"));
        assert!(!c.prune(&keep));
    }

    #[test]
    fn clear_last_good_prevents_stale_numbers_from_shadowing_idle_local_usage() {
        let mut c = QuotaCache::default();
        c.reconcile(acc("ok", 64, Some(5000)), 1000);
        c.clear_last_good("claude:a");
        let mut idle = acc("idle", 0, None);
        idle.primary_windows.clear();
        idle.error = Some("無官方額度（本機統計）".into());
        let out = c.reconcile(idle, 9000);
        assert_eq!(out.status, "idle");
        assert!(out.primary_windows.is_empty());
        assert_eq!(out.effective_remaining, 0);
    }

    #[test]
    fn fresh_local_observation_satisfies_interval_without_redundant_http() {
        let mut c = QuotaCache::default();
        // Local `.claude.json` observed at t=1000 (no note_attempt called beforehand)
        c.reconcile(acc("ok", 89, None), 1000);
        // 30 s later: still within 300 s interval -> must NOT hit the network
        assert!(!c.may_fetch("claude:a", 1030, 300, false));
        // 300 s later: interval elapsed -> allowed to fetch
        assert!(c.may_fetch("claude:a", 1300, 300, false));
    }
}
