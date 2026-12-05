use crate::models::{AccountPref, AppSettings};
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const RETRY_DELAYS_MS: &[u64] = &[20, 40, 80, 160, 320, 640];
const STALE_LOCK_MS: u64 = 10_000;
static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

pub fn config_path() -> Option<PathBuf> {
    dirs::config_dir().map(|dir| dir.join("t3-deskcat").join("settings.json"))
}

pub fn lock_path_for(settings_path: &Path) -> PathBuf {
    let mut os = settings_path.as_os_str().to_os_string();
    os.push(".lock");
    PathBuf::from(os)
}

/// Cross-process advisory lockfile guard (`settings.json.lock`), shared with Node `withFileLock`
/// so Node and Tauri never interleave read-merge-write on the shared `settings.json` (P2-3).
pub struct SettingsFileLock {
    path: PathBuf,
}

impl Drop for SettingsFileLock {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.path);
    }
}

fn is_transient_io_err(err: &std::io::Error) -> bool {
    if matches!(err.kind(), ErrorKind::PermissionDenied | ErrorKind::WouldBlock | ErrorKind::Interrupted) {
        return true;
    }
    // Windows ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
    matches!(err.raw_os_error(), Some(5 | 32 | 33))
}

pub fn acquire_file_lock_at(
    lock_path: &Path,
    delays_ms: &[u64],
    stale_ms: u64,
) -> Result<SettingsFileLock, String> {
    if let Some(parent) = lock_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create settings directory: {err}"))?;
    }
    let mut reclaim_os = lock_path.as_os_str().to_os_string();
    reclaim_os.push(".reclaim");
    let reclaim_path = PathBuf::from(reclaim_os);

    let create_lock = |p: &Path| -> std::io::Result<()> {
        let mut f = OpenOptions::new().write(true).create_new(true).open(p)?;
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let _ = write!(f, r#"{{"pid":{},"ts":{}}}"#, std::process::id(), ts);
        Ok(())
    };
    let is_stale = |p: &Path, limit_ms: u64| -> bool {
        fs::metadata(p)
            .ok()
            .and_then(|m| m.modified().ok())
            .and_then(|m| SystemTime::now().duration_since(m).ok())
            .is_some_and(|age| age >= Duration::from_millis(limit_ms))
    };

    let mut attempts = 0usize;
    loop {
        attempts += 1;
        match create_lock(lock_path) {
            Ok(()) => return Ok(SettingsFileLock { path: lock_path.to_path_buf() }),
            Err(err) if err.kind() == ErrorKind::AlreadyExists => {
                if is_stale(lock_path, stale_ms) {
                    // Serialize stale-lock reclamation through a dedicated reclaim lockfile (matches Node).
                    match create_lock(&reclaim_path) {
                        Ok(()) => {
                            let _reclaim_guard = SettingsFileLock { path: reclaim_path.clone() };
                            if is_stale(lock_path, stale_ms) {
                                let _ = fs::remove_file(lock_path);
                                if create_lock(lock_path).is_ok() {
                                    return Ok(SettingsFileLock { path: lock_path.to_path_buf() });
                                }
                            }
                        }
                        Err(r_err) if r_err.kind() == ErrorKind::AlreadyExists => {
                            if is_stale(&reclaim_path, stale_ms.saturating_mul(2).max(1000)) {
                                let _ = fs::remove_file(&reclaim_path);
                            }
                        }
                        Err(_) => {}
                    }
                }
                if attempts > delays_ms.len() {
                    return Err(format!("settings.json is temporarily locked ({})", lock_path.display()));
                }
                std::thread::sleep(Duration::from_millis(delays_ms[attempts - 1]));
            }
            Err(err) if is_transient_io_err(&err) && attempts <= delays_ms.len() => {
                std::thread::sleep(Duration::from_millis(delays_ms[attempts - 1]));
            }
            Err(err) => return Err(format!("Failed to acquire settings lock: {err}")),
        }
    }
}

pub fn acquire_settings_lock() -> Result<SettingsFileLock, String> {
    let path = config_path().ok_or_else(|| "Unable to resolve config directory".to_string())?;
    acquire_file_lock_at(&lock_path_for(&path), RETRY_DELAYS_MS, STALE_LOCK_MS)
}

pub fn load_settings_from(path: &Path) -> Option<AppSettings> {
    let raw = fs::read_to_string(path).ok()?;
    let mut parsed: AppSettings = serde_json::from_str(&raw).ok()?;
    sanitize(&mut parsed);
    Some(parsed)
}

pub fn load_settings_if_exists() -> Option<AppSettings> {
    let path = config_path()?;
    load_settings_from(&path)
}

pub fn load_settings() -> AppSettings {
    load_settings_if_exists().unwrap_or_default()
}

pub fn save_settings_to_unlocked(path: &Path, settings: &AppSettings) -> Result<(), String> {
    let mut clean = settings.clone();
    sanitize(&mut clean);

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("Failed to create settings directory: {err}"))?;
    }
    let body = serde_json::to_string_pretty(&clean)
        .map_err(|err| format!("Failed to serialize settings: {err}"))?;
    // Unique temp path per write + fsync + bounded retry on transient Windows locks, never leaving strays.
    let seq = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let mut tmp_os = path.as_os_str().to_os_string();
    tmp_os.push(format!(".{}.{}.tmp", std::process::id(), seq));
    let tmp = PathBuf::from(tmp_os);

    let mut attempts = 0usize;
    loop {
        attempts += 1;
        let write_res = (|| -> std::io::Result<()> {
            let mut f = fs::File::create(&tmp)?;
            f.write_all(body.as_bytes())?;
            f.sync_all()?;
            drop(f);
            fs::rename(&tmp, path)
        })();
        match write_res {
            Ok(()) => return Ok(()),
            Err(err) if is_transient_io_err(&err) && attempts <= RETRY_DELAYS_MS.len() => {
                std::thread::sleep(Duration::from_millis(RETRY_DELAYS_MS[attempts - 1]));
            }
            Err(err) => {
                let _ = fs::remove_file(&tmp);
                return Err(format!("Failed to replace settings: {err}"));
            }
        }
    }
}

pub fn save_settings_unlocked(settings: &AppSettings) -> Result<(), String> {
    let path = config_path().ok_or_else(|| "Unable to resolve config directory".to_string())?;
    save_settings_to_unlocked(&path, settings)
}

pub fn save_settings(settings: &AppSettings) -> Result<(), String> {
    let _lock = acquire_settings_lock()?;
    save_settings_unlocked(settings)
}

pub fn sanitize(s: &mut AppSettings) {
    s.pet_size = s.pet_size.clamp(48, 128);
    s.sleeping_threshold = s.sleeping_threshold.clamp(0, 90);
    s.working_threshold = s.working_threshold.clamp(s.sleeping_threshold + 1, 99);
    s.refresh_interval_secs = s.refresh_interval_secs.clamp(30, 3600);
    s.ui_scale = s.ui_scale.clamp(80, 125);
    if !matches!(s.appearance.as_str(), "system" | "light" | "dark") {
        s.appearance = "dark".to_string();
    }
    if !matches!(s.usage_display.as_str(), "used" | "remaining") {
        s.usage_display = "used".to_string();
    }
    if !matches!(s.reset_format.as_str(), "absolute" | "relative") {
        s.reset_format = "absolute".to_string();
    }
    if !matches!(s.language.as_str(), "system" | "en" | "zh-TW" | "zh-CN" | "ja" | "ko") {
        s.language = "system".to_string();
    }
    if !matches!(s.pace_tick.as_str(), "on" | "ahead" | "off") {
        s.pace_tick = "ahead".to_string();
    }
    s.quiet_start_min %= 24 * 60;
    s.quiet_end_min %= 24 * 60;
    if !matches!(s.pet_anim_speed.as_str(), "slow" | "normal" | "fast") {
        s.pet_anim_speed = "normal".to_string();
    }
    s.pet_opacity = s.pet_opacity.clamp(30, 100);
    if !matches!(s.pet_click_action.as_str(), "single" | "double") {
        s.pet_click_action = "single".to_string();
    }
    if !matches!(
        s.panel_position.as_str(),
        "pet" | "remember" | "top_right" | "bottom_right" | "top_left" | "bottom_left" | "center"
    ) {
        s.panel_position = "pet".to_string();
    }
    if !matches!(s.panel_layout.as_str(), "classic" | "dense") {
        s.panel_layout = "classic".to_string();
    }
    if !matches!(s.panel_theme.as_str(), "glass" | "ios" | "default") {
        s.panel_theme = "glass".to_string();
    }
    s.panel_opacity = s.panel_opacity.clamp(0, 100);
    s.panel_width = s.panel_width.map(|w| w.clamp(320, 680));
    s.panel_height = s.panel_height.map(|h| h.clamp(420, 1080));
    s.hotkey = s.hotkey.trim().to_string();
    s.drawer_hotkey = s.drawer_hotkey.trim().to_string();
    s.claude_min_interval_secs = s.claude_min_interval_secs.clamp(60, 1800);
    if s.mobile_port < 1024 {
        s.mobile_port = 8765;
    }
    if !matches!(s.tray_style.as_str(), "number" | "ring" | "icon") {
        s.tray_style = "number".to_string();
    }
    s.picks_strategy = crate::ranking::normalize_strategy(&s.picks_strategy).to_string();
    if !crate::ranking::SCOPES.contains(&s.picks_scope.as_str()) {
        s.picks_scope = "per_provider".to_string();
    }
    if !matches!(s.picks_provider.as_str(), "all" | "antigravity" | "claude" | "codex") {
        s.picks_provider = "all".to_string();
    }
    s.picks_count = s.picks_count.clamp(1, 4);
    s.hud_count = s.hud_count.clamp(1, 4);
    if !matches!(s.hud_layout.as_str(), "vertical" | "horizontal") {
        s.hud_layout = "vertical".to_string();
    }
    s.hud_strategy = crate::ranking::normalize_strategy(&s.hud_strategy).to_string();
    if !crate::ranking::SCOPES.contains(&s.hud_scope.as_str()) {
        s.hud_scope = "global".to_string();
    }
    {
        let mut seen_p = std::collections::HashSet::new();
        s.picks_pinned_ids.retain(|id| !id.trim().is_empty() && seen_p.insert(id.clone()));
        let mut seen_h = std::collections::HashSet::new();
        s.hud_pinned_ids.retain(|id| !id.trim().is_empty() && seen_h.insert(id.clone()));
    }
    for p in s.account_prefs.values_mut() {
        if let Some(a) = p.alias.as_mut() {
            *a = a.trim().chars().take(40).collect();
        }
        if p.alias.as_deref() == Some("") {
            p.alias = None;
        }
        p.notify_threshold = p.notify_threshold.map(|t| t.clamp(1, 90));
        if p.avatar.as_ref().is_some_and(|a| !a.starts_with("data:image/") || a.len() > 300_000) {
            p.avatar = None;
        }
    }
    // Drop prefs that carry no information.
    s.account_prefs.retain(|_, p| *p != AccountPref::default());
    let mut seen = std::collections::HashSet::new();
    s.account_order.retain(|id| seen.insert(id.clone()));
    if !matches!(
        s.account_sort.as_str(),
        "smart" | "manual" | "remaining_desc" | "remaining_asc" | "soonest_reset" | "name"
    ) {
        s.account_sort = "smart".to_string();
    }
    let mut seen_ign = std::collections::HashSet::new();
    s.ignored_accounts.retain(|id| !id.trim().is_empty() && seen_ign.insert(id.clone()));
}

/// Settings a phone may never change, whatever it sends (mirrors Node `DESKTOP_ONLY_KEYS`):
/// start with Windows, hotkeys, window/pet geometry, the HUD, account folders, ignored
/// accounts, the phone server itself, custom pet images, and every field this build does not
/// model (`extra`, e.g. the web edition's `agyActiveRefreshSecs`).
pub fn keep_desktop_only(next: &mut AppSettings, cur: &AppSettings) {
    next.launch_at_startup = cur.launch_at_startup;
    next.show_pet = cur.show_pet;
    next.hotkey = cur.hotkey.clone();
    next.drawer_hotkey = cur.drawer_hotkey.clone();
    next.pet_privacy_mask = cur.pet_privacy_mask;
    next.panel_position = cur.panel_position.clone();
    next.panel_pinned = cur.panel_pinned;
    next.panel_x = cur.panel_x;
    next.panel_y = cur.panel_y;
    next.panel_width = cur.panel_width;
    next.panel_height = cur.panel_height;
    next.pet_x = cur.pet_x;
    next.pet_y = cur.pet_y;
    next.hud_count = cur.hud_count;
    next.hud_layout = cur.hud_layout.clone();
    next.hud_strategy = cur.hud_strategy.clone();
    next.hud_scope = cur.hud_scope.clone();
    next.hud_pin_active = cur.hud_pin_active;
    next.hud_pinned_ids = cur.hud_pinned_ids.clone();
    next.extra_account_dirs = cur.extra_account_dirs.clone();
    next.ignored_accounts = cur.ignored_accounts.clone();
    next.mobile_enabled = cur.mobile_enabled;
    next.mobile_port = cur.mobile_port;
    next.custom_image_working = cur.custom_image_working.clone();
    next.custom_image_sweating = cur.custom_image_sweating.clone();
    next.custom_image_sleeping = cur.custom_image_sleeping.clone();
    next.extra = cur.extra.clone();
}

/// Applies a phone's partial settings patch (P2-3): only keys the current settings already have
/// are accepted (unknown junk is ignored), top-level values replace, and `accountPrefs` merges per
/// account id (`null` removes that account's prefs). Desktop-only keys still need
/// `keep_desktop_only` afterwards.
pub fn apply_patch(
    cur: &AppSettings,
    patch: &serde_json::Map<String, serde_json::Value>,
) -> Result<AppSettings, String> {
    let mut base = serde_json::to_value(cur).map_err(|e| e.to_string())?;
    let obj = base.as_object_mut().ok_or_else(|| "settings are not an object".to_string())?;
    for (k, v) in patch {
        if !obj.contains_key(k) {
            continue;
        }
        if k == "accountPrefs" {
            let Some(incoming) = v.as_object() else { continue };
            if let Some(prefs) = obj.get_mut(k).and_then(|p| p.as_object_mut()) {
                for (id, pref) in incoming {
                    if pref.is_null() {
                        prefs.remove(id);
                    } else if pref.is_object() {
                        prefs.insert(id.clone(), pref.clone());
                    }
                }
            }
        } else {
            obj.insert(k.clone(), v.clone());
        }
    }
    let mut next: AppSettings =
        serde_json::from_value(base).map_err(|e| format!("invalid settings patch: {e}"))?;
    sanitize(&mut next);
    Ok(next)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quiet_hours_wrap_midnight() {
        let mut s = AppSettings::default();
        s.quiet_hours_enabled = true;
        s.quiet_start_min = 23 * 60;
        s.quiet_end_min = 9 * 60;
        assert!(s.in_quiet_hours(23 * 60 + 30));
        assert!(s.in_quiet_hours(3 * 60));
        assert!(!s.in_quiet_hours(9 * 60));
        assert!(!s.in_quiet_hours(14 * 60));
        s.quiet_start_min = 13 * 60;
        s.quiet_end_min = 14 * 60;
        assert!(s.in_quiet_hours(13 * 60 + 5));
        assert!(!s.in_quiet_hours(12 * 60));
    }

    #[test]
    fn old_settings_file_gets_new_defaults() {
        let raw = r#"{"petSize":64,"workingThreshold":70,"sleepingThreshold":20,"scoreMode":"max_avg",
            "refreshIntervalSecs":120,"notifyEnabled":true,"notifyLowThreshold":20,"showHistory":true,
            "showAntigravityExtra":false,"launchAtStartup":false,"petX":null,"petY":null}"#;
        let s: AppSettings = serde_json::from_str(raw).unwrap();
        assert_eq!(s.hotkey, "Ctrl+Alt+Q");
        assert_eq!(s.panel_layout, "classic");
        assert_eq!(s.panel_theme, "glass");
        assert_eq!(s.panel_opacity, 45);
        assert!(!s.panel_pinned);
        assert!(s.panel_x.is_none() && s.panel_width.is_none());
        assert_eq!(s.claude_min_interval_secs, 90);
        assert!(s.notify_on_reset && s.show_pet && s.pet_snap_edge);
        assert!(!s.show_usage_stats);
        assert!(s.account_prefs.is_empty());
    }

    #[test]
    fn sanitize_drops_empty_prefs_and_trims_alias() {
        let mut s = AppSettings::default();
        s.account_prefs.insert("a".into(), AccountPref { alias: Some("  ".into()), ..Default::default() });
        s.account_prefs.insert("b".into(), AccountPref { alias: Some(" Kai ".into()), ..Default::default() });
        sanitize(&mut s);
        assert!(!s.account_prefs.contains_key("a"));
        assert_eq!(s.account_prefs["b"].alias.as_deref(), Some("Kai"));
    }

    #[test]
    fn sanitize_clamps_and_validates_all_fields() {
        let mut s = AppSettings {
            pet_size: 10,
            sleeping_threshold: 95,
            working_threshold: 10,
            refresh_interval_secs: 5,
            ui_scale: 200,
            appearance: "neon".into(),
            usage_display: "percent".into(),
            reset_format: "epoch".into(),
            language: "fr".into(),
            pace_tick: "always".into(),
            quiet_start_min: 1500,
            quiet_end_min: 2000,
            pet_anim_speed: "turbo".into(),
            pet_opacity: 5,
            pet_click_action: "triple".into(),
            panel_position: "floating".into(),
            panel_layout: "grid".into(),
            panel_theme: "vaporwave".into(),
            panel_opacity: 150,
            panel_width: Some(120),
            panel_height: Some(2500),
            hotkey: "  Ctrl+Alt+K  ".into(),
            claude_min_interval_secs: 10,
            mobile_port: 80,
            tray_style: "rainbow".into(),
            account_order: vec!["a".into(), "b".into(), "a".into()],
            ..Default::default()
        };
        s.account_prefs.insert(
            "x".into(),
            AccountPref {
                alias: Some("x".repeat(60)),
                notify_threshold: Some(0),
                avatar: Some("https://evil.invalid/x.png".into()),
                ..Default::default()
            },
        );
        sanitize(&mut s);
        assert_eq!(s.pet_size, 48);
        assert_eq!(s.sleeping_threshold, 90);
        assert_eq!(s.working_threshold, 91);
        assert_eq!(s.refresh_interval_secs, 30);
        assert_eq!(s.ui_scale, 125);
        assert_eq!(s.appearance, "dark");
        assert_eq!(s.usage_display, "used");
        assert_eq!(s.reset_format, "absolute");
        assert_eq!(s.language, "system");
        assert_eq!(s.pace_tick, "ahead");
        assert_eq!(s.quiet_start_min, 60);
        assert_eq!(s.quiet_end_min, 560);
        assert_eq!(s.pet_anim_speed, "normal");
        assert_eq!(s.pet_opacity, 30);
        assert_eq!(s.pet_click_action, "single");
        assert_eq!(s.panel_position, "pet");
        assert_eq!(s.panel_layout, "classic");
        assert_eq!(s.panel_theme, "glass");
        assert_eq!(s.panel_opacity, 100);
        assert_eq!(s.panel_width, Some(320));
        assert_eq!(s.panel_height, Some(1080));
        assert_eq!(s.hotkey, "Ctrl+Alt+K");
        assert_eq!(s.claude_min_interval_secs, 60);
        assert_eq!(s.mobile_port, 8765);
        assert_eq!(s.tray_style, "number");
        assert_eq!(s.account_order, vec!["a", "b"]);
        assert_eq!(s.account_prefs["x"].alias.as_ref().unwrap().chars().count(), 40);
        assert_eq!(s.account_prefs["x"].notify_threshold, Some(1));
        assert!(s.account_prefs["x"].avatar.is_none());
    }

    #[test]
    fn removed_muse_theme_falls_back_to_hud_gauge_without_losing_settings() {
        use crate::models::PetTheme;

        let raw = r#"{"petSize":80,"workingThreshold":65,"sleepingThreshold":15,"scoreMode":"all_avg",
            "refreshIntervalSecs":180,"notifyEnabled":false,"showAntigravityExtra":true,
            "launchAtStartup":false,"petX":100,"petY":200,"petTheme":"desk_cat","language":"en"}"#;
        let mut parsed: AppSettings = serde_json::from_str(raw).unwrap();
        sanitize(&mut parsed);
        assert_eq!(parsed.pet_theme, PetTheme::HudGauge);
        assert_eq!(parsed.pet_size, 80);
        assert_eq!(parsed.language, "en");
        assert_eq!(parsed.pet_x, Some(100));

        let muse_raw = raw.replace("\"desk_cat\"", "\"muse\"");
        let muse_parsed: AppSettings = serde_json::from_str(&muse_raw).unwrap();
        assert_eq!(muse_parsed.pet_theme, PetTheme::HudGauge);

        let null_raw = raw.replace("\"desk_cat\"", "null");
        let null_parsed: AppSettings = serde_json::from_str(&null_raw).unwrap();
        assert_eq!(null_parsed.pet_theme, PetTheme::HudGauge);

        let custom_raw = raw.replace("\"desk_cat\"", "\"custom\"");
        let custom_parsed: AppSettings = serde_json::from_str(&custom_raw).unwrap();
        assert_eq!(custom_parsed.pet_theme, PetTheme::Custom);
    }

    /// P2-7: the Node web edition shares settings.json; fields Tauri does not model (e.g.
    /// `agyActiveRefreshSecs`) must survive a Tauri load -> save round trip.
    #[test]
    fn unknown_node_fields_survive_a_tauri_round_trip() {
        let mut v = serde_json::to_value(AppSettings::default()).unwrap();
        let obj = v.as_object_mut().unwrap();
        obj.insert("agyActiveRefreshSecs".into(), serde_json::json!(300));
        obj.insert("futureNodeFlag".into(), serde_json::json!({"nested": [1, 2]}));
        let parsed: AppSettings = serde_json::from_value(v).unwrap();
        assert_eq!(parsed.extra.get("agyActiveRefreshSecs"), Some(&serde_json::json!(300)));
        let mut clean = parsed.clone();
        sanitize(&mut clean);
        let out = serde_json::to_value(&clean).unwrap();
        assert_eq!(out["agyActiveRefreshSecs"], serde_json::json!(300));
        assert_eq!(out["futureNodeFlag"], serde_json::json!({"nested": [1, 2]}));
        // Known fields are never duplicated into `extra`.
        assert!(!clean.extra.contains_key("petSize"));
        assert!(out["petSize"].is_number());
    }

    #[test]
    fn remote_patch_only_touches_sent_keys_and_merges_prefs_per_account() {
        let mut cur = AppSettings::default();
        cur.account_sort = "name".into();
        cur.language = "zh-TW".into();
        cur.account_prefs.insert("a".into(), AccountPref { alias: Some("Work".into()), ..Default::default() });
        cur.account_prefs.insert("b".into(), AccountPref { hidden: true, ..Default::default() });
        cur.extra.insert("agyActiveRefreshSecs".into(), serde_json::json!(300));

        // A stale phone changes only the language: the desktop's fresh accountSort must survive.
        let patch = serde_json::json!({
            "language": "en",
            "accountPrefs": { "c": { "alias": "New" }, "b": null },
            "bogusKey": 1
        });
        let next = apply_patch(&cur, patch.as_object().unwrap()).unwrap();
        assert_eq!(next.language, "en");
        assert_eq!(next.account_sort, "name", "keys the patch did not name stay as they are");
        assert_eq!(next.account_prefs["a"].alias.as_deref(), Some("Work"), "untouched account kept");
        assert!(!next.account_prefs.contains_key("b"), "null removes that account's prefs");
        assert_eq!(next.account_prefs["c"].alias.as_deref(), Some("New"));
        assert!(!next.extra.contains_key("bogusKey"), "unknown junk is ignored");
        assert_eq!(next.extra.get("agyActiveRefreshSecs"), Some(&serde_json::json!(300)));

        let bad = serde_json::json!({ "petSize": "huge" });
        assert!(apply_patch(&cur, bad.as_object().unwrap()).is_err(), "wrong types are rejected (400)");
    }

    #[test]
    fn phone_can_never_change_desktop_only_keys_including_ignored_accounts() {
        let mut cur = AppSettings::default();
        cur.ignored_accounts = vec!["ag:old".into()];
        cur.hotkey = "Ctrl+Alt+Q".into();
        cur.mobile_port = 8765;
        cur.extra.insert("agyActiveRefreshSecs".into(), serde_json::json!(300));
        let mut next = cur.clone();
        next.ignored_accounts = vec![];
        next.hotkey = "Ctrl+X".into();
        next.mobile_port = 9999;
        next.extra.insert("agyActiveRefreshSecs".into(), serde_json::json!(60));
        next.extra.insert("injected".into(), serde_json::json!(true));
        next.language = "ja".into();
        keep_desktop_only(&mut next, &cur);
        assert_eq!(next.ignored_accounts, vec!["ag:old".to_string()]);
        assert_eq!(next.hotkey, "Ctrl+Alt+Q");
        assert_eq!(next.mobile_port, 8765);
        assert_eq!(next.extra, cur.extra);
        assert_eq!(next.language, "ja", "phone-editable keys still apply");
    }

    #[test]
    fn cross_process_lockfile_blocks_concurrent_writer_and_reclaims_stale_locks() {
        let dir = std::env::temp_dir().join(format!(
            "deskcat-settings-lock-test-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let settings_path = dir.join("settings.json");
        let lock_path = lock_path_for(&settings_path);
        assert!(
            lock_path.file_name().unwrap().to_str().unwrap() == "settings.json.lock",
            "must match Node's settings.json.lock"
        );

        // Fresh lock held by another writer blocks a second acquire until timeout.
        {
            let _held = acquire_file_lock_at(&lock_path, &[5, 10], 10_000).unwrap();
            assert!(lock_path.exists());
            let busy = acquire_file_lock_at(&lock_path, &[5, 10], 10_000);
            assert!(busy.is_err(), "active lock must block concurrent writer");
        }
        assert!(!lock_path.exists(), "Drop must remove lockfile");

        // Stale lockfile (stale_ms = 0) is reclaimed automatically and save leaves zero stray tmp files.
        fs::write(&lock_path, r#"{"pid":999999,"ts":0}"#).unwrap();
        {
            let _reclaimed = acquire_file_lock_at(&lock_path, &[5], 0).unwrap();
            let s = AppSettings { language: "en".into(), ..Default::default() };
            save_settings_to_unlocked(&settings_path, &s).unwrap();
        }
        assert!(!lock_path.exists());
        let loaded = load_settings_from(&settings_path).unwrap();
        assert_eq!(loaded.language, "en");
        let strays: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().ends_with(".tmp"))
            .collect();
        assert!(strays.is_empty(), "no stray .tmp files left behind");
        let _ = fs::remove_dir_all(&dir);
    }
}
