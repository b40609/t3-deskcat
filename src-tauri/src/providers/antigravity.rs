//! Antigravity quota for T3 Code instances, read from T3 Code's own provider cache.
//!
//! T3 Code already checks every signed-in Antigravity instance's limits and stores the
//! result in `~/.t3/caches/<instance>.json`. DeskCat only reads that file and keeps
//! nothing but its top-level `usageLimits`:
//!
//! - zero network calls, zero `agy` subprocesses, zero OAuth refreshes for T3 accounts;
//! - every other field of the cache (notably `auth`) is dropped right after JSON parsing
//!   and never logged, copied, decoded or returned;
//! - DeskCat never opens, copies or rewrites any Antigravity OAuth credential file.
//!
//! T3 Code paused Antigravity limits on 2026-11-25 (PR #43026) and restored them on
//! 2026-12-03 via the official `agy usage --json` subcommand (agy >= 1.5.22). An instance
//! without `usageLimits.windows` is reported as `idle`, never as 0% or 100%. Any window
//! whose reset time has passed automatically rolls over to 100%; observations older than
//! `MAX_CACHE_AGE_SECS` stay as `stale` history with their observation time.

use crate::models::{AccountQuota, ProviderKind, QuotaWindow};
use crate::providers::FetchOutcome;
use chrono::Utc;
use serde_json::Value;
use std::path::{Path, PathBuf};

/// Epoch-zero (`1970-01-01T00:00:00Z`) and pre-2000 values are sentinel timestamps for full pools.
const MIN_VALID_RESET_TS: i64 = 946_684_800; // 2000-01-01T00:00:00Z
/// Cached limits older than this are history, not a current quota.
const MAX_CACHE_AGE_SECS: i64 = 24 * 3600;

/// Reads one T3 Antigravity instance's quota from `~/.t3/caches/<instance>.json`.
/// Local file read only (`FetchOutcome::local`).
pub async fn fetch_antigravity_quota(id: String, name: String, cache_path: &Path) -> FetchOutcome {
    let now = Utc::now().timestamp();
    let raw = tokio::fs::read_to_string(cache_path).await.ok();
    FetchOutcome::local(quota_from_cache_text(id, name, raw.as_deref(), now))
}

/// Non-secret auth state extracted from a T3 Antigravity cache file (`~/.t3/caches/<id>.json`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum T3CacheAuthState {
    Missing,
    Unknown,
    LoggedOut,
    Expired,
    Valid,
}

fn is_signed_out_status(s: &str) -> bool {
    matches!(
        s,
        "unauthenticated"
            | "not_authenticated"
            | "not-authenticated"
            | "signed_out"
            | "signed-out"
            | "logged_out"
            | "logged-out"
            | "disconnected"
            | "none"
    )
}

fn is_expired_status(s: &str) -> bool {
    matches!(s, "expired" | "invalid" | "invalid_grant" | "token_expired" | "revoked")
}

fn classify_t3_cache_auth(doc: &Value) -> T3CacheAuthState {
    let Some(obj) = doc.as_object() else {
        return T3CacheAuthState::Valid;
    };
    if let Some(auth) = obj.get("auth") {
        if auth.is_null() {
            return T3CacheAuthState::LoggedOut;
        }
        if let Some(st) = auth.get("status").and_then(Value::as_str) {
            let norm = st.trim().to_ascii_lowercase();
            if is_signed_out_status(&norm) {
                return T3CacheAuthState::LoggedOut;
            }
            if is_expired_status(&norm) {
                return T3CacheAuthState::Expired;
            }
        }
    }
    if let Some(lim) = obj.get("usageLimits").and_then(Value::as_object) {
        let has_windows = lim
            .get("windows")
            .and_then(Value::as_array)
            .is_some_and(|w| !w.is_empty());
        if !has_windows {
            if let Some(unavail) = lim.get("unavailable").and_then(Value::as_object) {
                let reason = unavail
                    .get("reason")
                    .and_then(Value::as_str)
                    .map(|s| s.trim().to_ascii_lowercase())
                    .unwrap_or_default();
                if is_signed_out_status(&reason) || reason == "auth_required" {
                    return T3CacheAuthState::LoggedOut;
                }
                if is_expired_status(&reason) {
                    return T3CacheAuthState::Expired;
                }
                // `unsupported` means T3 does not expose limits for this instance (not signed out).
                if reason.is_empty() {
                    let msg = unavail
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_ascii_lowercase();
                    if msg.contains("sign in")
                        || msg.contains("log in")
                        || msg.contains("not logged in")
                        || msg.contains("not signed in")
                        || msg.contains("unauthenticated")
                        || msg.contains("authentication required")
                        || msg.contains("未登入")
                        || msg.contains("請先登入")
                    {
                        return T3CacheAuthState::LoggedOut;
                    }
                    if msg.contains("token expired")
                        || msg.contains("credential expired")
                        || msg.contains("invalid_grant")
                        || msg.contains("授權過期")
                        || msg.contains("憑證過期")
                    {
                        return T3CacheAuthState::Expired;
                    }
                }
            }
        }
    }
    T3CacheAuthState::Valid
}

/// Non-secret file-level auth check for a T3 Antigravity cache file.
pub(crate) fn inspect_t3_cache_auth(cache_path: &Path) -> T3CacheAuthState {
    let raw = match std::fs::read_to_string(cache_path) {
        Ok(s) => s,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return T3CacheAuthState::Missing,
        Err(_) => return T3CacheAuthState::Unknown,
    };
    let Ok(doc) = serde_json::from_str::<Value>(&raw) else {
        return T3CacheAuthState::Unknown;
    };
    drop(raw);
    let state = classify_t3_cache_auth(&doc);
    drop(doc);
    state
}

/// True when T3's cache explicitly marks this Antigravity instance as logged out or expired.
pub(crate) fn is_t3_cache_auth_invalid(cache_path: &Path) -> bool {
    matches!(
        inspect_t3_cache_auth(cache_path),
        T3CacheAuthState::LoggedOut | T3CacheAuthState::Expired
    )
}

/// Keeps only the top-level `usageLimits` object of a T3 provider cache document.
/// Everything else (`auth`, `models`, ...) is dropped before any further processing.
pub(crate) fn extract_usage_limits(raw: &str) -> Option<Value> {
    let mut doc: Value = serde_json::from_str(raw).ok()?;
    let limits = doc.as_object_mut()?.remove("usageLimits")?;
    drop(doc);
    limits.is_object().then_some(limits)
}

/// Returns the Unix-seconds `checkedAt` timestamp of a valid T3 Antigravity cache file
/// containing at least one usable quota window, or `None` when missing, undated, future
/// (`> now + 60`), empty, or signed out / expired. Local file read only (strict parity with Node `readT3CacheUpdatedAt`).
pub(crate) fn read_t3_cache_updated_at(cache_path: &Path, now: i64) -> Option<i64> {
    let raw = std::fs::read_to_string(cache_path).ok()?;
    if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
        if classify_t3_cache_auth(&doc) != T3CacheAuthState::Valid {
            return None;
        }
    }
    let limits = extract_usage_limits(&raw)?;
    let checked_at = limits
        .get("checkedAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp())?;
    if checked_at <= 0 || checked_at > now + 60 {
        return None;
    }
    let (primary, extra) = parse_t3_windows(&limits, now);
    (!primary.is_empty() || !extra.is_empty()).then_some(checked_at)
}

/// True when a T3 provider cache file contains fresh (`<= MAX_CACHE_AGE_SECS`) non-empty
/// `usageLimits.windows` with a valid non-future `checkedAt`. Used by discovery to decide
/// whether T3 currently supplies live Antigravity quotas or standalone `agy` CLI should coexist.
pub(crate) fn cache_has_fresh_limits(cache_path: &Path, now: i64) -> bool {
    read_t3_cache_updated_at(cache_path, now).is_some_and(|ts| now - ts <= MAX_CACHE_AGE_SECS)
}

/// Read the local snapshot emitted by the official interactive CLI status line only.
pub(crate) fn read_observation(id: &str, name: &str, now: i64) -> Option<AccountQuota> {
    let config_dir = dirs::config_dir()?.join("t3-deskcat");
    let path = observation_path(&config_dir, id)?;
    read_t3_observation(&path, id, name, now)
}

pub(crate) fn observation_path(config_dir: &Path, id: &str) -> Option<PathBuf> {
    let slug = id.strip_prefix("ag:")?;
    if slug.is_empty()
        || slug.len() > 120
        || !slug.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return None;
    }
    let lower = slug.to_ascii_lowercase();
    if matches!(lower.as_str(), "con" | "prn" | "aux" | "nul")
        || (lower.len() == 4
            && (lower.starts_with("com") || lower.starts_with("lpt"))
            && lower.as_bytes()[3].is_ascii_digit())
    {
        return None;
    }
    Some(config_dir.join("agy-observations").join(format!("agy-{slug}.json")))
}

pub(crate) fn read_t3_observation(path: &Path, id: &str, name: &str, now: i64) -> Option<AccountQuota> {
    let raw = std::fs::read_to_string(path).ok()?;
    if let Ok(doc) = serde_json::from_str::<Value>(&raw) {
        if classify_t3_cache_auth(&doc) != T3CacheAuthState::Valid {
            return None;
        }
    }
    let limits = extract_usage_limits(&raw)?;
    let updated_at = limits.get("checkedAt")?.as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())?.timestamp();
    if updated_at > now + 60 {
        return None;
    }
    // Roll over any window past its reset to 100%.
    let (primary, extra) = parse_t3_windows(&limits, now);
    let basis = if primary.is_empty() { &extra } else { &primary };
    let effective_remaining = basis.iter().map(|w| w.remaining_percent).min()?;
    let stale = limits.get("incomplete").and_then(Value::as_bool) == Some(true)
        || now - updated_at > MAX_CACHE_AGE_SECS;
    Some(AccountQuota {
        id: id.into(), name: name.into(), provider: ProviderKind::Antigravity, plan: None,
        effective_remaining, primary_windows: primary, extra_windows: extra,
        status: if stale { "stale" } else { "ok" }.into(),
        error: stale.then(|| crate::tr!("顯示上次記錄的額度")), updated_at,
    })
}

pub(crate) fn quota_from_cache_text(
    id: String,
    name: String,
    raw: Option<&str>,
    now: i64,
) -> AccountQuota {
    if let Some(text) = raw {
        if let Ok(doc) = serde_json::from_str::<Value>(text) {
            let auth_state = classify_t3_cache_auth(&doc);
            if matches!(auth_state, T3CacheAuthState::LoggedOut | T3CacheAuthState::Expired) {
                let msg = doc
                    .pointer("/usageLimits/unavailable/message")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.chars().take(200).collect::<String>())
                    .unwrap_or_else(|| {
                        if auth_state == T3CacheAuthState::LoggedOut {
                            crate::tr!("尚未登入 Antigravity")
                        } else {
                            crate::tr!("授權過期，請重登")
                        }
                    });
                return error_account(id, name, now, "expired", msg);
            }
        }
    }
    let limits = raw.and_then(extract_usage_limits);
    match limits {
        Some(limits) => quota_from_usage_limits(id, name, &limits, now),
        None => error_account(id, name, now, "idle", no_cache_message(None)),
    }
}

fn no_cache_message(detail: Option<&str>) -> String {
    let base = crate::tr!("無官方額度（本機統計）");
    match detail.map(str::trim).filter(|s| !s.is_empty()) {
        Some(d) => format!("{base}：{d}"),
        None => base,
    }
}

/// Converts T3's `usageLimits` (`{ checkedAt, windows: [{ id, usedPercent, resetsAt }], unavailable }`)
/// into DeskCat windows. Known ids: `gemini-5h` / `gemini-weekly` (Gemini Models),
/// `3p-5h` / `3p-weekly` (Claude & GPT), `gemini-argon-*` (Argon).
///
/// Windows past their reset roll over to 100%; checks older than a day become `stale` history.
/// Windows without an observation time cannot be dated and are not shown.
pub(crate) fn quota_from_usage_limits(id: String, name: String, limits: &Value, now: i64) -> AccountQuota {
    let checked_at = limits
        .get("checkedAt")
        .and_then(Value::as_str)
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.timestamp());
    let (primary, extra) = parse_t3_windows(limits, now);
    let unavailable = limits
        .get("unavailable")
        .and_then(|u| u.get("message"))
        .and_then(Value::as_str);
    if primary.is_empty() && extra.is_empty() {
        if let Some(ts) = checked_at.filter(|&ts| now - ts > MAX_CACHE_AGE_SECS) {
            let day = chrono::DateTime::from_timestamp(ts, 0)
                .map(|d| d.format("%Y-%m-%d").to_string())
                .unwrap_or_default();
            let detail = crate::tr!("最後一筆快取是 {day}，已過期", day = day);
            return error_account(id, name, ts, "idle", no_cache_message(Some(&detail)));
        }
        return error_account(id, name, checked_at.unwrap_or(now), "idle", no_cache_message(unavailable));
    }
    let Some(updated_at) = checked_at.filter(|&ts| ts <= now + 60) else {
        return error_account(id, name, now, "idle", no_cache_message(unavailable));
    };
    let effective = primary
        .iter()
        .map(|w| w.remaining_percent)
        .min()
        .or_else(|| extra.iter().map(|w| w.remaining_percent).min())
        .unwrap_or(0);
    let stale = now - updated_at > MAX_CACHE_AGE_SECS;
    AccountQuota {
        id,
        provider: ProviderKind::Antigravity,
        name,
        plan: None,
        effective_remaining: effective,
        primary_windows: primary,
        extra_windows: extra,
        status: if stale { "stale" } else { "ok" }.to_string(),
        error: stale.then(|| crate::tr!("顯示上次記錄的額度")),
        updated_at,
    }
}

/// Parses T3 windows; any window whose reset time has passed rolls over to 100% (`reset_at: None`).
pub(crate) fn parse_t3_windows(limits: &Value, now: i64) -> (Vec<QuotaWindow>, Vec<QuotaWindow>) {
    let mut gemini_5h: Option<QuotaWindow> = None;
    let mut gemini_wk: Option<QuotaWindow> = None;
    let mut extras: Vec<QuotaWindow> = Vec::new();
    let Some(windows) = limits.get("windows").and_then(Value::as_array) else {
        return (Vec::new(), Vec::new());
    };
    for w in windows {
        let Some(raw_id) = w.get("id").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) else {
            continue;
        };
        let wid = raw_id.to_ascii_lowercase();
        let Some(used) = w
            .get("usedPercent")
            .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))
            .filter(|f| f.is_finite())
        else {
            continue;
        };
        let is_weekly = wid.ends_with("-weekly");
        let is_5h = wid.ends_with("-5h");
        if !is_weekly && !is_5h {
            continue;
        }
        let mut remaining = (100.0 - used).round().clamp(0.0, 100.0) as i32;
        let mut reset_at = w
            .get("resetsAt")
            .and_then(Value::as_str)
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
            .map(|d| d.timestamp())
            .filter(|&ts| ts >= MIN_VALID_RESET_TS);
        if reset_at.is_some_and(|r| r <= now) {
            remaining = 100;
            reset_at = None;
        }
        let win_tag = if is_weekly { "Wk" } else { "5h" };
        let window = |label: String| QuotaWindow {
            id: Some(raw_id.to_string()),
            label,
            remaining_percent: remaining,
            reset_at,
        };
        if wid.contains("argon") {
            extras.push(window(format!("Argon {win_tag}")));
        } else if wid.starts_with("3p") {
            extras.push(window(format!("3P {win_tag}")));
        } else if wid.starts_with("gemini") {
            let slot = if is_weekly { &mut gemini_wk } else { &mut gemini_5h };
            if slot.is_none() {
                *slot = Some(window(win_tag.to_string()));
            }
        }
    }
    let primary: Vec<QuotaWindow> = [gemini_5h, gemini_wk].into_iter().flatten().collect();
    (primary, extras)
}

/// Accepts both the `agy -p /usage` report (`name`, `id`, `remaining_fraction`, `reset_time`)
/// and camelCase equivalents (`displayName`, `bucketId`, `remainingFraction`, `resetTime`).
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) fn parse_quota_groups(raw: &Value) -> (Vec<QuotaWindow>, Vec<QuotaWindow>) {
    parse_quota_groups_at(raw, None)
}

pub(crate) fn parse_quota_groups_at(
    raw: &Value,
    now: Option<i64>,
) -> (Vec<QuotaWindow>, Vec<QuotaWindow>) {
    fn field<'a>(v: &'a Value, camel: &str, snake: &str) -> Option<&'a Value> {
        v.get(camel).or_else(|| v.get(snake))
    }
    let mut gemini_5h: Option<QuotaWindow> = None;
    let mut gemini_wk: Option<QuotaWindow> = None;
    let mut extras: Vec<QuotaWindow> = Vec::new();

    let Some(groups) = raw.get("groups").and_then(Value::as_array) else {
        return (Vec::new(), Vec::new());
    };

    for grp in groups {
        let group_name = field(grp, "displayName", "name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_ascii_lowercase();
        let Some(buckets) = grp.get("buckets").and_then(Value::as_array) else {
            continue;
        };

        for bucket in buckets {
            let bucket_id = field(bucket, "bucketId", "id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let window = bucket
                .get("window")
                .and_then(Value::as_str)
                .unwrap_or("");
            let is_weekly = window == "weekly" || bucket_id.ends_with("weekly");
            let is_5h = window == "5h" || bucket_id.ends_with("5h");
            if !is_weekly && !is_5h {
                continue;
            }

            let disabled = bucket
                .get("disabled")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let remaining = if disabled {
                0
            } else {
                field(bucket, "remainingFraction", "remaining_fraction")
                    .and_then(|v| v.as_f64().or_else(|| v.as_str()?.parse::<f64>().ok()))
                    .filter(|f| f.is_finite())
                    .map(|f| (f * 100.0).round().clamp(0.0, 100.0) as i32)
                    .unwrap_or(0)
            };

            let window_secs = if is_weekly { 7 * 86_400 } else { 5 * 3_600 };
            let reset_at = field(bucket, "resetTime", "reset_time")
                .and_then(Value::as_str)
                .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
                .map(|dt| dt.timestamp())
                .filter(|&ts| ts >= MIN_VALID_RESET_TS)
                .filter(|&ts| {
                    // Omit rolling full-window sentinel timestamps on untouched 100% pools.
                    if remaining == 100 {
                        if let Some(cur) = now {
                            if (ts - cur - window_secs).abs() <= 60 {
                                return false;
                            }
                        }
                    }
                    true
                });

            let win_tag = if is_weekly { "Wk" } else { "5h" };
            let span_slug = if is_weekly { "weekly" } else { "5h" };
            let raw_id = field(bucket, "bucketId", "id")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);

            if group_name.contains("argon") || bucket_id.contains("argon") {
                extras.push(QuotaWindow {
                    id: Some(raw_id.unwrap_or_else(|| format!("gemini-argon-{span_slug}"))),
                    label: format!("Argon {win_tag}"),
                    remaining_percent: remaining,
                    reset_at,
                });
            } else if group_name.contains("claude")
                || group_name.contains("gpt")
                || bucket_id.starts_with("3p")
            {
                extras.push(QuotaWindow {
                    id: Some(raw_id.unwrap_or_else(|| format!("3p-{span_slug}"))),
                    label: format!("3P {win_tag}"),
                    remaining_percent: remaining,
                    reset_at,
                });
            } else if group_name.contains("gemini") || bucket_id.starts_with("gemini") {
                let w = QuotaWindow {
                    id: Some(raw_id.unwrap_or_else(|| format!("gemini-{span_slug}"))),
                    label: win_tag.to_string(),
                    remaining_percent: remaining,
                    reset_at,
                };
                if is_weekly {
                    if gemini_wk.is_none() {
                        gemini_wk = Some(w);
                    }
                } else if gemini_5h.is_none() {
                    gemini_5h = Some(w);
                }
            }
        }
    }

    let mut primary = Vec::new();
    if let Some(w) = gemini_5h {
        primary.push(w);
    }
    if let Some(w) = gemini_wk {
        primary.push(w);
    }

    (primary, extras)
}

fn error_account(
    id: String,
    name: String,
    now: i64,
    status: &str,
    msg: String,
) -> AccountQuota {
    AccountQuota {
        id,
        provider: ProviderKind::Antigravity,
        name,
        plan: None,
        effective_remaining: 0,
        primary_windows: Vec::new(),
        extra_windows: Vec::new(),
        status: status.to_string(),
        error: Some(msg),
        updated_at: now,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parse_quota_groups_supports_agy_shapes_and_filters_sentinels() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-27T02:36:39Z")
            .unwrap()
            .timestamp();
        let agy = json!({
            "groups": [
                {
                    "name": "Gemini Models",
                    "buckets": [
                        { "id": "gemini-5h", "window": "5h", "remaining_fraction": 0.924, "reset_time": "2026-11-27T05:00:00Z" },
                        { "id": "gemini-weekly", "window": "weekly", "remaining_fraction": 1.0, "reset_time": "2026-12-04T02:36:39Z" }
                    ]
                },
                {
                    "name": "Argon",
                    "buckets": [
                        { "id": "gemini-argon-5h", "window": "5h", "remaining_fraction": 1.0, "reset_time": "1970-01-01T00:00:00Z" },
                        { "id": "gemini-argon-weekly", "window": "weekly", "remaining_fraction": "0.55" }
                    ]
                },
                {
                    "name": "Claude and GPT models",
                    "buckets": [
                        { "id": "3p-5h", "window": "5h", "remaining_fraction": 0.9, "disabled": true },
                        { "id": "3p-weekly", "window": "weekly", "remaining_fraction": 0.41, "reset_time": "2026-12-02T07:11:09Z" }
                    ]
                }
            ]
        });
        let (primary, extra) = parse_quota_groups_at(&agy, Some(now));
        assert_eq!(primary.len(), 2);
        assert_eq!((primary[0].label.as_str(), primary[0].remaining_percent), ("5h", 92));
        assert!(primary[0].reset_at.is_some());
        assert_eq!((primary[1].label.as_str(), primary[1].remaining_percent), ("Wk", 100));
        assert_eq!(primary[1].reset_at, None);

        assert_eq!(extra.len(), 4);
        assert_eq!((extra[0].label.as_str(), extra[0].remaining_percent, extra[0].reset_at), ("Argon 5h", 100, None));
        assert_eq!((extra[1].label.as_str(), extra[1].remaining_percent), ("Argon Wk", 55));
        assert_eq!((extra[2].label.as_str(), extra[2].remaining_percent), ("3P 5h", 0));
        assert_eq!((extra[3].label.as_str(), extra[3].remaining_percent), ("3P Wk", 41));
        assert!(extra[3].reset_at.is_some());

        let (p3, e3) = parse_quota_groups(&json!({}));
        assert!(p3.is_empty() && e3.is_empty());
    }


    fn ts(s: &str) -> i64 {
        chrono::DateTime::parse_from_rfc3339(s).unwrap().timestamp()
    }

    #[test]
    fn t3_cache_multi_bucket_windows() {
        let now = ts("2026-11-23T02:00:00Z");
        let raw = json!({
            "displayName": "Antigravity 1",
            "usageLimits": {
                "checkedAt": "2026-11-23T01:31:50.516Z",
                "windows": [
                    { "id": "3p-5h", "kind": "session", "usedPercent": 0, "windowDurationMins": 300 },
                    { "id": "gemini-5h", "kind": "session", "usedPercent": 7.6, "resetsAt": "2026-11-23T05:00:00Z" },
                    { "id": "3p-weekly", "kind": "weekly", "usedPercent": 58.95184, "resetsAt": "2026-11-26T08:43:31.000Z" },
                    { "id": "gemini-argon-wtu-weekly", "usedPercent": 0 },
                    { "id": "gemini-weekly", "usedPercent": 11.468875, "resetsAt": "2026-11-28T16:17:21.000Z" }
                ]
            }
        })
        .to_string();
        let q = quota_from_cache_text("ag:a1".into(), "A1".into(), Some(&raw), now);
        assert_eq!(q.status, "ok");
        assert_eq!(q.error, None);
        assert_eq!(q.updated_at, ts("2026-11-23T01:31:50.516Z"));
        let p: Vec<_> = q.primary_windows.iter().map(|w| (w.label.as_str(), w.remaining_percent)).collect();
        assert_eq!(p, vec![("5h", 92), ("Wk", 89)]);
        assert_eq!(q.primary_windows[1].reset_at, Some(ts("2026-11-28T16:17:21Z")));
        let e: Vec<_> = q.extra_windows.iter().map(|w| (w.label.as_str(), w.remaining_percent)).collect();
        assert_eq!(e, vec![("3P 5h", 100), ("3P Wk", 41), ("Argon Wk", 100)]);
        assert_eq!(q.effective_remaining, 89);
    }

    #[test]
    fn t3_cache_missing_fields_are_skipped_and_passed_resets_roll_over_to_full() {
        let now = ts("2026-12-01T00:00:00Z");
        let raw = json!({
            "usageLimits": {
                "checkedAt": "2026-11-30T23:00:00Z",
                "windows": [
                    { "id": "gemini-5h" },
                    { "usedPercent": 40 },
                    { "id": "reported-quota", "usedPercent": 10 },
                    { "id": "gemini-weekly", "usedPercent": "30", "resetsAt": "2026-11-28T16:17:21Z" },
                    { "id": "3p-weekly", "usedPercent": 120, "resetsAt": "1970-01-01T00:00:00Z" }
                ]
            }
        })
        .to_string();
        let q = quota_from_cache_text("ag:a".into(), "A".into(), Some(&raw), now);
        // gemini-weekly's reset is in the past -> rolled over to 100%, account stays ok.
        assert_eq!(q.status, "ok");
        assert_eq!(q.error, None);
        assert_eq!(q.primary_windows.len(), 1);
        assert_eq!(
            (q.primary_windows[0].label.as_str(), q.primary_windows[0].remaining_percent, q.primary_windows[0].reset_at),
            ("Wk", 100, None)
        );
        assert_eq!(q.effective_remaining, 100);
        // Over-100% usage clamps to 0; epoch-zero reset is dropped.
        assert_eq!((q.extra_windows[0].remaining_percent, q.extra_windows[0].reset_at), (0, None));
        assert_eq!(q.updated_at, ts("2026-11-30T23:00:00Z"));
    }

    #[test]
    fn t3_cache_rolls_over_passed_5h_window_and_skips_undated_numbers() {
        let now = ts("2026-12-01T00:00:00Z");
        let windows = json!([
            { "id": "gemini-5h", "usedPercent": 60, "resetsAt": "2026-11-30T22:00:00Z" },
            { "id": "gemini-weekly", "usedPercent": 76, "resetsAt": "2026-12-05T00:00:00Z" }
        ]);
        let dated = json!({ "usageLimits": { "checkedAt": "2026-11-30T20:00:00Z", "windows": windows } }).to_string();
        let q = quota_from_cache_text("ag:a".into(), "A".into(), Some(&dated), now);
        assert_eq!(q.status, "ok");
        assert_eq!(q.primary_windows[0].remaining_percent, 100);
        assert_eq!(q.primary_windows[0].reset_at, None);
        assert_eq!(q.primary_windows[1].remaining_percent, 24);
        assert_eq!(q.effective_remaining, 24);
        for raw in [
            json!({ "usageLimits": { "windows": windows } }).to_string(),
            json!({ "usageLimits": { "checkedAt": "2026-12-02T00:00:00Z", "windows": windows } }).to_string(),
        ] {
            let undated = quota_from_cache_text("ag:a".into(), "A".into(), Some(&raw), now);
            assert_eq!(undated.status, "idle");
            assert!(undated.primary_windows.is_empty());
        }
    }

    #[test]
    fn t3_cache_auth_fields_are_never_read_or_leaked() {
        let raw = json!({
            "auth": { "status": "authenticated", "email": "secret-user@example.com", "accessToken": "ya29.SECRET-ACCESS", "refreshToken": "1//SECRET-REFRESH" },
            "token": { "access_token": "ya29.SECRET2" },
            "usageLimits": {
                "checkedAt": "2026-11-23T01:31:50Z",
                "windows": [{ "id": "gemini-weekly", "usedPercent": 50, "auth": "SECRET-NESTED-IGNORED" }]
            }
        })
        .to_string();
        let limits = extract_usage_limits(&raw).unwrap();
        let only = limits.as_object().unwrap();
        assert!(only.keys().all(|k| k == "checkedAt" || k == "windows"));
        let q = quota_from_cache_text("ag:a".into(), "A".into(), Some(&raw), ts("2026-11-23T02:00:00Z"));
        let out = serde_json::to_string(&q).unwrap();
        for secret in ["SECRET", "secret-user", "ya29", "1//", "authenticated"] {
            assert!(!out.contains(secret), "{secret} leaked: {out}");
        }
        assert_eq!(q.primary_windows[0].remaining_percent, 50);
    }

    #[test]
    fn t3_cache_empty_or_missing_is_idle_not_zero_or_full() {
        let now = ts("2026-12-01T00:00:00Z");
        let cases: Vec<Option<String>> = vec![
            None,                                   // file missing
            Some("{ truncated".into()),             // partial write
            Some(json!({ "displayName": "x" }).to_string()), // never checked in T3
            Some(json!({ "usageLimits": { "checkedAt": "2026-11-20T03:14:08Z", "windows": [],
                "unavailable": { "reason": "unsupported", "message": "Sign in with Google to see Antigravity limits." } } }).to_string()),
        ];
        for (i, raw) in cases.iter().enumerate() {
            let q = quota_from_cache_text("ag:a".into(), "A".into(), raw.as_deref(), now);
            assert_eq!(q.status, "idle", "case {i}");
            assert!(q.primary_windows.is_empty() && q.extra_windows.is_empty(), "case {i}");
            let msg = q.error.unwrap();
            assert!(msg.contains("無官方額度"), "case {i}: {msg}");
        }
        // Fresh "unavailable" note is passed through; once older than a day it is history.
        let fresh = quota_from_cache_text("ag:a".into(), "A".into(), cases[3].as_deref(), ts("2026-11-20T04:00:00Z"));
        assert!(fresh.error.unwrap().contains("Sign in with Google"));
        let old = quota_from_cache_text("ag:a".into(), "A".into(), cases[3].as_deref(), now);
        assert!(old.error.unwrap().contains("2026-11-20"));
    }

    #[test]
    fn t3_cache_older_than_a_day_is_stale_history_with_source_time() {
        let raw = json!({ "usageLimits": { "checkedAt": "2026-11-23T01:31:50Z",
            "windows": [{ "id": "gemini-weekly", "usedPercent": 11.5, "resetsAt": "2026-12-05T16:17:21Z" }] } })
        .to_string();
        let q = quota_from_cache_text("ag:a".into(), "A".into(), Some(&raw), ts("2026-12-01T00:00:00Z"));
        assert_eq!(q.status, "stale");
        assert_eq!(q.updated_at, ts("2026-11-23T01:31:50Z"));
        assert_eq!(q.primary_windows[0].remaining_percent, 89);
        assert_eq!(q.primary_windows[0].reset_at, Some(ts("2026-12-05T16:17:21Z")));
    }

    #[tokio::test]
    async fn fetch_reads_cache_file_locally() {
        let dir = std::env::temp_dir().join(format!("deskcat-t3cache-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("antigravity_x.json");
        let checked = chrono::Utc::now().to_rfc3339();
        std::fs::write(&path, json!({ "usageLimits": { "checkedAt": checked, "windows": [{ "id": "gemini-5h", "usedPercent": 25 }] } }).to_string()).unwrap();
        let out = fetch_antigravity_quota("ag:x".into(), "X".into(), &path).await;
        assert!(!out.network_hit);
        assert_eq!(out.quota.status, "ok");
        assert_eq!(out.quota.primary_windows[0].remaining_percent, 75);
        let now = ts("2026-12-01T00:00:00Z");
        let incomplete = json!({ "usageLimits": {
            "checkedAt": "2026-12-01T00:00:00Z",
            "incomplete": true,
            "windows": [{ "id": "gemini-5h", "usedPercent": 100 }]
        } });
        std::fs::write(&path, incomplete.to_string()).unwrap();
        let observed = read_t3_observation(&path, "ag:x", "X", now).unwrap();
        assert_eq!(observed.status, "stale");
        assert_eq!(observed.effective_remaining, 0);
        assert_eq!(observed.updated_at, now);
        let missing = fetch_antigravity_quota("ag:y".into(), "Y".into(), &dir.join("nope.json")).await;
        assert_eq!(missing.quota.status, "idle");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cache_has_fresh_limits_rejects_missing_stale_undated_and_future_caches() {
        let now = ts("2026-12-01T00:00:00Z");
        let dir = std::env::temp_dir().join(format!("deskcat-t3fresh-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let fresh = dir.join("fresh.json");
        std::fs::write(
            &fresh,
            json!({ "usageLimits": { "checkedAt": "2026-11-30T23:50:00Z", "windows": [{ "id": "gemini-5h", "usedPercent": 10 }] } }).to_string(),
        )
        .unwrap();
        assert_eq!(read_t3_cache_updated_at(&fresh, now), Some(ts("2026-11-30T23:50:00Z")));
        assert!(cache_has_fresh_limits(&fresh, now));

        let stale = dir.join("stale.json");
        std::fs::write(
            &stale,
            json!({ "usageLimits": { "checkedAt": "2026-11-29T23:00:00Z", "windows": [{ "id": "gemini-5h", "usedPercent": 10 }] } }).to_string(),
        )
        .unwrap();
        assert_eq!(read_t3_cache_updated_at(&stale, now), Some(ts("2026-11-29T23:00:00Z")));
        assert!(!cache_has_fresh_limits(&stale, now));

        let undated = dir.join("undated.json");
        std::fs::write(
            &undated,
            json!({ "usageLimits": { "windows": [{ "id": "gemini-5h", "usedPercent": 10 }] } }).to_string(),
        )
        .unwrap();
        assert_eq!(read_t3_cache_updated_at(&undated, now), None);
        assert!(!cache_has_fresh_limits(&undated, now));

        let future = dir.join("future.json");
        std::fs::write(
            &future,
            json!({ "usageLimits": { "checkedAt": "2026-12-01T00:05:00Z", "windows": [{ "id": "gemini-5h", "usedPercent": 10 }] } }).to_string(),
        )
        .unwrap();
        assert_eq!(read_t3_cache_updated_at(&future, now), None);
        assert!(!cache_has_fresh_limits(&future, now));

        let empty = dir.join("empty.json");
        std::fs::write(
            &empty,
            json!({ "usageLimits": { "checkedAt": "2026-11-30T23:50:00Z", "windows": [] } }).to_string(),
        )
        .unwrap();
        assert_eq!(read_t3_cache_updated_at(&empty, now), None);
        assert!(!cache_has_fresh_limits(&empty, now));

        assert!(!cache_has_fresh_limits(&dir.join("missing.json"), now));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn provider_sources_never_reference_oauth_token_files() {
        let banned = ["antigravity-oauth", "-token"].concat();
        let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut stack = vec![root];
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).unwrap().flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else if p.extension().and_then(|e| e.to_str()) == Some("rs") {
                    let text = std::fs::read_to_string(&p).unwrap();
                    assert!(!text.contains(&banned), "{} references {banned}", p.display());
                }
            }
        }
    }
}
