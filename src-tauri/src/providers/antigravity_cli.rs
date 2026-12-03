//! Antigravity quota via the official `agy` CLI:
//! - Uses `agy usage --json` on agy >= 1.5.22 (dedicated read-only quota subcommand).
//! - Falls back to `agy -p /usage --output-format json` on older 1.1.11–1.5.21 releases.
//!
//! Supports both the single standalone `agy` sign-in AND per-account user-signed-in
//! DeskCat profile homes (`%APPDATA%\t3-deskcat\agy-profiles\<slug>`) with
//! `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` and a fail-closed isolation canary self-check.
//! DeskCat never opens, reads, copies or rewrites any OAuth token file; filename
//! existence checks only.

use crate::models::{AccountQuota, ProviderKind};
use crate::providers::FetchOutcome;
use chrono::Utc;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::AsyncReadExt;
use tokio::sync::Notify;

const PROBE_TIMEOUT: Duration = Duration::from_secs(30);
const CANARY_TIMEOUT: Duration = Duration::from_secs(10);
const VERSION_TIMEOUT: Duration = Duration::from_secs(5);
const PIPE_DRAIN_TIMEOUT: Duration = Duration::from_secs(2);
const LOGIN_LAUNCH_COOLDOWN: Duration = Duration::from_secs(5);
const MAX_OUTPUT_BYTES: usize = 512 * 1024;

/// Before agy 1.1.11, `/usage` in print mode ran as a billed model turn.
pub(crate) const MIN_STANDALONE_VERSION: (u64, u64, u64) = (1, 1, 11);
/// `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` isolation requires agy >= 1.5.16.
pub(crate) const MIN_ISOLATED_VERSION: (u64, u64, u64) = (1, 5, 16);
/// Dedicated read-only `agy usage --json` subcommand was introduced in agy 1.5.22.
pub(crate) const MIN_USAGE_SUBCOMMAND_VERSION: (u64, u64, u64) = (1, 5, 22);

pub(crate) fn supports_usage_subcommand(ver: (u64, u64, u64)) -> bool {
    ver >= MIN_USAGE_SUBCOMMAND_VERSION
}

pub(crate) fn usage_subprocess_args(ver: (u64, u64, u64)) -> &'static [&'static str] {
    if supports_usage_subcommand(ver) {
        &["usage", "--json"]
    } else {
        &["-p", "/usage", "--output-format", "json"]
    }
}
const INTERACTIVE_SIGN_IN_MARKERS: &[&str] = &[
    "authentication required",
    "please visit the url",
    "accounts.google.com/o/oauth2",
];

const ISOLATED_STRIP_ENV_KEYS: &[&str] = &[
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_CLOUD_QUOTA_PROJECT",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "GCLOUD_PROJECT",
    "CLOUDSDK_CORE_PROJECT",
    "AGY_ACP_CCPA_PROJECT",
    "AGY_ACP_ENABLE_OAUTH",
    "AGY_ACP_FORCE_FILE_STORAGE",
    "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
    "AGY_CLI_DISABLE_AUTO_UPDATE",
    "GEMINI_HOME",
    "BROWSER",
    "ELECTRON_RUN_AS_NODE",
    "CHROME_CRASHPAD_PIPE_NAME",
    "SSH_CONNECTION",
    "SSH_CLIENT",
    "SSH_TTY",
    "SSH_AUTH_SOCK",
    "HOME",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "XDG_CACHE_HOME",
    "XDG_STATE_HOME",
];

const SIGNED_OUT_PHRASES: &[&str] = &[
    "not logged into antigravity",
    "not logged in",
    "not signed in",
    "not authenticated",
    "not-authenticated",
    "unauthenticated",
    "run agy login",
    "please sign in",
    "please log in",
    "sign in to antigravity",
    "no credentials",
    "authentication required",
];

/// Probe execution mode for `agy -p /usage`.
#[derive(Debug, Clone)]
pub(crate) enum AgyProbeMode {
    /// Standalone `agy` CLI using the user's normal environment / OS keyring.
    Standalone,
    /// Per-account DeskCat profile home where the user signed in via official `agy`.
    ProfileHome(PathBuf),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CanaryState {
    Verified,
    Leaked,
}

fn isolation_canary_cache() -> &'static Mutex<HashMap<ExeFingerprint, CanaryState>> {
    static CACHE: OnceLock<Mutex<HashMap<ExeFingerprint, CanaryState>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_login_launch_map() -> &'static Mutex<HashMap<String, Instant>> {
    static MAP: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

static CANARY_SEQ: AtomicU64 = AtomicU64::new(1);

pub fn agy_profiles_root() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("DESKCAT_AGY_PROFILES_DIR") {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    dirs::config_dir().map(|d| d.join("t3-deskcat").join("agy-profiles"))
}

/// Deterministic, collision-free, path-traversal-safe slug for an account id
/// (strictly mirrors Node `profileSlugForAccount`).
pub fn profile_slug_for_account(account_id: &str) -> Option<String> {
    let raw = account_id.trim();
    if raw.is_empty() || raw == "ag:agy" {
        return None;
    }
    let stripped = raw.strip_prefix("ag:").unwrap_or(raw);
    if stripped.is_empty() || stripped == "." || stripped == ".." {
        return None;
    }
    let mut mapped = String::with_capacity(stripped.len());
    for ch in stripped.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            mapped.push(ch.to_ascii_lowercase());
        } else {
            mapped.push('_');
        }
    }
    let trimmed = mapped.trim_matches('.');
    let prefix: String = if trimmed.is_empty() {
        "acct".to_string()
    } else {
        trimmed.chars().take(48).collect()
    };
    let digest = Sha256::digest(raw.as_bytes());
    let mut hash10 = String::with_capacity(10);
    for b in &digest[..5] {
        use std::fmt::Write;
        let _ = write!(&mut hash10, "{b:02x}");
    }
    Some(format!("{prefix}-{hash10}"))
}

pub fn profile_home_for_account(account_id: &str) -> Option<PathBuf> {
    let slug = profile_slug_for_account(account_id)?;
    let root = agy_profiles_root()?;
    let full = root.join(&slug);
    if !full.starts_with(&root) || full == root {
        return None;
    }
    Some(full)
}

/// Filename-only check for whether a dedicated DeskCat `agy` profile home has signed in.
pub fn has_profile_signin(account_id: &str) -> bool {
    profile_home_for_account(account_id).is_some_and(|home| has_file_token(&home))
}

pub(crate) fn build_isolated_env(
    base_env: impl IntoIterator<Item = (OsString, OsString)>,
    profile_home: &Path,
) -> Vec<(OsString, OsString)> {
    let clean_home_str = {
        let s = profile_home.to_string_lossy();
        s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
    };
    let clean_home = PathBuf::from(&clean_home_str);
    let mut env: Vec<(OsString, OsString)> = base_env
        .into_iter()
        .filter(|(k, _)| {
            let upper = k.to_string_lossy().to_ascii_uppercase();
            !ISOLATED_STRIP_ENV_KEYS.contains(&upper.as_str())
        })
        .collect();
    env.push(("USERPROFILE".into(), clean_home_str.clone().into()));
    env.push(("HOME".into(), clean_home_str.clone().into()));
    env.push(("XDG_CONFIG_HOME".into(), clean_home.join(".config").into_os_string()));
    env.push(("XDG_DATA_HOME".into(), clean_home.join(".local").join("share").into_os_string()));
    env.push(("XDG_CACHE_HOME".into(), clean_home.join(".cache").into_os_string()));
    env.push(("XDG_STATE_HOME".into(), clean_home.join(".local").join("state").into_os_string()));
    env.push(("APPDATA".into(), clean_home.join("AppData").join("Roaming").into_os_string()));
    env.push(("LOCALAPPDATA".into(), clean_home.join("AppData").join("Local").into_os_string()));
    #[cfg(windows)]
    {
        let bytes = clean_home_str.as_bytes();
        if bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/')
        {
            env.push(("HOMEDRIVE".into(), clean_home_str[..2].into()));
            env.push(("HOMEPATH".into(), clean_home_str[2..].into()));
        }
    }
    env.push(("AGY_CLI_FORCE_FILE_TOKEN_STORAGE".into(), "1".into()));
    env.push(("AGY_CLI_DISABLE_AUTO_UPDATE".into(), "true".into()));
    env
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct ExeFingerprint {
    path: PathBuf,
    mtime_secs: u64,
    size: u64,
}

pub(crate) fn exe_fingerprint(exe: &Path) -> ExeFingerprint {
    let canonical = fs::canonicalize(exe).unwrap_or_else(|_| exe.to_path_buf());
    let meta = fs::metadata(&canonical).ok();
    let mtime_secs = meta
        .as_ref()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let size = meta.as_ref().map(|m| m.len()).unwrap_or(0);
    ExeFingerprint {
        path: canonical,
        mtime_secs,
        size,
    }
}

impl ExeFingerprint {
    fn as_key(&self) -> String {
        let raw = self.path.to_string_lossy();
        let norm = raw.strip_prefix(r"\\?\").unwrap_or(&raw);
        format!("{}|{}|{}", norm, self.mtime_secs, self.size)
    }
}

fn version_cache() -> &'static Mutex<HashMap<ExeFingerprint, (u64, u64, u64)>> {
    static CACHE: OnceLock<Mutex<HashMap<ExeFingerprint, (u64, u64, u64)>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn latch_file_path() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("DESKCAT_AGY_LATCH_FILE") {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return Some(PathBuf::from(trimmed));
        }
    }
    dirs::config_dir().map(|d| d.join("t3-deskcat").join("agy-cli-latched.json"))
}

fn load_latched_keys(path: &Path) -> HashSet<String> {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Vec<String>>(&raw).ok())
        .map(|list| list.into_iter().filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

fn save_latched_keys(path: &Path, keys: &HashSet<String>) {
    if let Some(parent) = path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let mut sorted: Vec<&String> = keys.iter().collect();
    sorted.sort();
    let Ok(json) = serde_json::to_string_pretty(&sorted) else {
        return;
    };
    let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    if fs::write(&tmp, json).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

fn latched_model_turn_exes() -> &'static Mutex<HashSet<String>> {
    static LATCH: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
    LATCH.get_or_init(|| {
        let initial = latch_file_path()
            .map(|p| load_latched_keys(&p))
            .unwrap_or_default();
        Mutex::new(initial)
    })
}

fn is_latched_model_turn(fp: &ExeFingerprint) -> bool {
    let key = fp.as_key();
    latched_model_turn_exes()
        .lock()
        .map(|set| set.contains(&key))
        .unwrap_or(false)
}

fn latch_model_turn(fp: ExeFingerprint) {
    let key = fp.as_key();
    if let Ok(mut set) = latched_model_turn_exes().lock() {
        if set.insert(key) {
            if let Some(path) = latch_file_path() {
                save_latched_keys(&path, &set);
            }
        }
    }
}

fn push_unique_exe(list: &mut Vec<PathBuf>, seen: &mut HashSet<String>, candidate: PathBuf) {
    if !candidate.is_file() {
        return;
    }
    let canon = fs::canonicalize(&candidate).unwrap_or_else(|_| candidate.clone());
    let mut key = canon.to_string_lossy().into_owned();
    if cfg!(windows) {
        key = key.to_ascii_lowercase();
    }
    if seen.insert(key) {
        list.push(candidate);
    }
}

/// Collects all candidate `agy` binaries (installed, PATH, T3-managed) in discovery order.
pub(crate) fn find_all_agy_candidates() -> Vec<PathBuf> {
    if let Ok(p) = std::env::var("ANTIGRAVITY_CLI_PATH") {
        let p = PathBuf::from(p.trim());
        // An explicit override is authoritative, even when it is wrong or empty.
        return if p.is_file() { vec![p] } else { Vec::new() };
    }
    let exe = agy_exe_name();
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    if let Some(local) = dirs::data_local_dir() {
        push_unique_exe(&mut out, &mut seen, local.join("agy").join("bin").join(exe));
    }
    if let Some(paths) = std::env::var_os("PATH") {
        for d in std::env::split_paths(&paths) {
            push_unique_exe(&mut out, &mut seen, d.join(exe));
        }
    }
    if let Some(t3) = find_t3_managed_agy() {
        push_unique_exe(&mut out, &mut seen, t3);
    }
    out
}

/// `ANTIGRAVITY_CLI_PATH`, the default install folder, `agy` on PATH, or T3's managed `agy`.
pub fn find_agy() -> Option<PathBuf> {
    find_all_agy_candidates().into_iter().next()
}

fn find_t3_managed_agy() -> Option<PathBuf> {
    let home = dirs::home_dir()?;
    let t3_home = std::env::var("T3CODE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| {
            let trimmed = s.trim();
            if trimmed == "~" {
                home.clone()
            } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
                home.join(rest)
            } else {
                PathBuf::from(trimmed)
            }
        })
        .unwrap_or_else(|| home.join(".t3"));
    let plat = if cfg!(windows) {
        if cfg!(target_arch = "aarch64") { "win32-arm64" } else { "win32-x64" }
    } else if cfg!(target_os = "macos") {
        if cfg!(target_arch = "aarch64") { "darwin-arm64" } else { "darwin-x64" }
    } else if cfg!(target_arch = "aarch64") {
        "linux-arm64"
    } else {
        "linux-x64"
    };
    let versions_dir = t3_home.join("tools").join("antigravity-acp").join(plat).join("versions");
    let exe = agy_exe_name();
    let mut best: Option<(std::time::SystemTime, PathBuf)> = None;
    for entry in fs::read_dir(versions_dir).ok()?.flatten() {
        if !entry.file_type().ok().is_some_and(|t| t.is_dir()) {
            continue;
        }
        let candidate = entry.path().join(exe);
        if let Ok(meta) = fs::metadata(&candidate) {
            if meta.is_file() {
                let mt = meta.modified().unwrap_or(UNIX_EPOCH);
                if best.as_ref().is_none_or(|(prev, _)| mt > *prev) {
                    best = Some((mt, candidate));
                }
            }
        }
    }
    best.map(|(_, p)| p)
}

fn agy_exe_name() -> &'static str {
    if cfg!(windows) {
        "agy.exe"
    } else {
        "agy"
    }
}

/// Whether agy has a stored sign-in. Checked first so a signed-out agy is never
/// started in the background (it would try to open a browser to sign in).
pub fn has_signin() -> bool {
    if force_file_token_storage(std::env::var("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").ok().as_deref()) {
        return dirs::home_dir().is_some_and(|home| has_file_token(&home));
    }
    has_keyring_signin() || dirs::home_dir().is_some_and(|home| has_file_token(&home))
}

fn force_file_token_storage(raw: Option<&str>) -> bool {
    raw.map(|v| v.trim().to_ascii_lowercase())
        .is_some_and(|v| !v.is_empty() && !matches!(v.as_str(), "0" | "false" | "no" | "off"))
}

/// agy's file token store lives in `~/.gemini/antigravity-cli/` as `*-oauth-token`.
/// Only file names are checked; contents are never read.
fn has_file_token(home: &Path) -> bool {
    let dir = home.join(".gemini").join("antigravity-cli");
    fs::read_dir(dir).is_ok_and(|rd| {
        rd.flatten().any(|e| {
            e.file_type().is_ok_and(|t| t.is_file())
                && e.file_name().to_string_lossy().ends_with("-oauth-token")
        })
    })
}

#[cfg(windows)]
fn has_keyring_signin() -> bool {
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };
    let target: Vec<u16> = "gemini:antigravity".encode_utf16().chain(Some(0)).collect();
    let mut cred: *mut CREDENTIALW = std::ptr::null_mut();
    // Existence check via CredReadW followed by immediate CredFree; credential bytes are never inspected or copied.
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred) } != 0;
    if ok && !cred.is_null() {
        unsafe { CredFree(cred as *const _) };
    }
    ok
}

#[cfg(not(windows))]
fn has_keyring_signin() -> bool {
    // macOS / Linux keyrings are not probed; assume signed in when agy is installed.
    true
}

/// Extracts the first `major.minor.patch` semver triple from `agy --version` output.
pub(crate) fn parse_semver(raw: &str) -> Option<(u64, u64, u64)> {
    let bytes = raw.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i].is_ascii_digit() && (i == 0 || !bytes[i - 1].is_ascii_digit()) {
            let start = i;
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            if i < bytes.len() && bytes[i] == b'.' {
                let maj_end = i;
                i += 1;
                let min_start = i;
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
                if i > min_start && i < bytes.len() && bytes[i] == b'.' {
                    let min_end = i;
                    i += 1;
                    let pat_start = i;
                    while i < bytes.len() && bytes[i].is_ascii_digit() {
                        i += 1;
                    }
                    if i > pat_start && (i == bytes.len() || !bytes[i].is_ascii_digit()) {
                        let major = raw[start..maj_end].parse::<u64>().ok()?;
                        let minor = raw[min_start..min_end].parse::<u64>().ok()?;
                        let patch = raw[pat_start..i].parse::<u64>().ok()?;
                        return Some((major, minor, patch));
                    }
                }
            }
            continue;
        }
        i += 1;
    }
    None
}

fn configure_command_env(cmd: &mut tokio::process::Command, mode: &AgyProbeMode) {
    match mode {
        AgyProbeMode::Standalone => {
            // Keep the user's normal home / keyring env, but suppress auto-updates and browsers.
            cmd.env_remove("BROWSER")
                .env_remove("ELECTRON_RUN_AS_NODE")
                .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true");
        }
        AgyProbeMode::ProfileHome(profile_home) => {
            cmd.env_clear();
            for (k, v) in build_isolated_env(std::env::vars_os(), profile_home) {
                cmd.env(k, v);
            }
        }
    }
}

/// Best-effort process-tree kill so grandchild language-server helpers do not linger
/// or keep directory/pipe handles open after timeout or early auth-abort.
async fn terminate_child_tree(child: &mut tokio::process::Child) {
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let mut tk = tokio::process::Command::new("taskkill");
        tk.args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = tokio::time::timeout(Duration::from_secs(2), tk.status()).await;
    }
    let _ = child.kill().await;
}

async fn check_agy_version(
    exe: &Path,
    fp: &ExeFingerprint,
    mode: &AgyProbeMode,
    work_dir: &Path,
) -> Result<(u64, u64, u64), String> {
    if let Ok(cache) = version_cache().lock() {
        if let Some(&ver) = cache.get(fp) {
            return Ok(ver);
        }
    }

    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg("--version")
        .current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_command_env(&mut cmd, mode);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let output = tokio::time::timeout(VERSION_TIMEOUT, cmd.output())
        .await
        .map_err(|_| crate::tr!("無法確認 agy CLI 版本，請稍後重試"))?
        .map_err(|err| crate::tr!("無法執行 agy：{err}", err = err))?;

    if !output.status.success() {
        return Err(crate::tr!("無法確認 agy CLI 版本，請稍後重試"));
    }
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    let ver = parse_semver(&combined)
        .ok_or_else(|| crate::tr!("無法確認 agy CLI 版本，請稍後重試"))?;

    if let Ok(mut cache) = version_cache().lock() {
        cache.insert(fp.clone(), ver);
    }
    Ok(ver)
}

struct SubprocessRun {
    stdout: String,
    stderr: String,
    auth_hit: bool,
    timed_out: bool,
}

async fn spawn_usage_subprocess(
    exe: &Path,
    mode: &AgyProbeMode,
    work_dir: &Path,
    ver: (u64, u64, u64),
) -> Result<SubprocessRun, String> {
    spawn_usage_subprocess_with_timeout(exe, mode, work_dir, ver, PROBE_TIMEOUT).await
}

async fn spawn_usage_subprocess_with_timeout(
    exe: &Path,
    mode: &AgyProbeMode,
    work_dir: &Path,
    ver: (u64, u64, u64),
    timeout: Duration,
) -> Result<SubprocessRun, String> {
    let mut cmd = tokio::process::Command::new(exe);
    match mode {
        AgyProbeMode::Standalone | AgyProbeMode::ProfileHome(_) => {
            cmd.args(usage_subprocess_args(ver));
        }
    }
    cmd.current_dir(work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_command_env(&mut cmd, mode);
    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|err| crate::tr!("無法執行 agy：{err}", err = err))?;

    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();
    let auth_hit = Arc::new(AtomicBool::new(false));
    let kill_notify = Arc::new(Notify::new());

    let stdout_task = {
        let hit = auth_hit.clone();
        let notify = kill_notify.clone();
        tokio::spawn(async move {
            match stdout_pipe {
                Some(r) => read_capped_stream(r, MAX_OUTPUT_BYTES, Some((hit, notify))).await,
                None => String::new(),
            }
        })
    };
    let stderr_task = {
        let hit = auth_hit.clone();
        let notify = kill_notify.clone();
        tokio::spawn(async move {
            match stderr_pipe {
                Some(r) => read_capped_stream(r, MAX_OUTPUT_BYTES, Some((hit, notify))).await,
                None => String::new(),
            }
        })
    };

    let mut timed_out = false;
    let wait_res = tokio::time::timeout(timeout, async {
        tokio::select! {
            _ = child.wait() => {}
            _ = kill_notify.notified() => {
                terminate_child_tree(&mut child).await;
            }
        }
    })
    .await;

    if wait_res.is_err() {
        timed_out = true;
        terminate_child_tree(&mut child).await;
    }

    let stdout = tokio::time::timeout(PIPE_DRAIN_TIMEOUT, stdout_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();
    let stderr = tokio::time::timeout(PIPE_DRAIN_TIMEOUT, stderr_task)
        .await
        .ok()
        .and_then(Result::ok)
        .unwrap_or_default();

    Ok(SubprocessRun {
        stdout,
        stderr,
        auth_hit: auth_hit.load(Ordering::SeqCst),
        timed_out,
    })
}

async fn read_capped_stream<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    max_bytes: usize,
    auth_hit: Option<(Arc<AtomicBool>, Arc<Notify>)>,
) -> String {
    let mut collected = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match reader.read(&mut chunk).await {
            Ok(0) => break,
            Ok(n) => {
                if collected.len() < max_bytes {
                    let take = n.min(max_bytes - collected.len());
                    collected.extend_from_slice(&chunk[..take]);
                }
                if let Some((ref hit, ref notify)) = auth_hit {
                    if !hit.load(Ordering::Relaxed) {
                        let text = String::from_utf8_lossy(&collected);
                        if contains_interactive_signin(&text) {
                            hit.store(true, Ordering::SeqCst);
                            notify.notify_one();
                        }
                    }
                }
            }
            Err(_) => break,
        }
    }
    String::from_utf8_lossy(&collected).into_owned()
}

fn contains_interactive_signin(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    INTERACTIVE_SIGN_IN_MARKERS.iter().any(|m| lower.contains(m))
}

fn output_looks_signed_out(text: &str) -> bool {
    if text.is_empty() {
        return false;
    }
    let lower = text.to_ascii_lowercase();
    if SIGNED_OUT_PHRASES.iter().any(|p| lower.contains(p)) {
        return true;
    }
    for line in text.lines() {
        if let Some(idx) = line.find("AGY_ERROR:") {
            let tail = line[idx + "AGY_ERROR:".len()..].trim();
            if let Ok(v) = serde_json::from_str::<Value>(tail) {
                let status_unauth = v
                    .get("status")
                    .and_then(Value::as_str)
                    .is_some_and(|s| s.eq_ignore_ascii_case("UNAUTHENTICATED"));
                let code_401 = v.get("error_code").and_then(Value::as_i64) == Some(401);
                if status_unauth || code_401 {
                    return true;
                }
            }
        }
    }
    false
}

/// Parses all JSON objects from stdout (supporting both NDJSON lines and a single JSON blob).
fn extract_json_objects(stdout: &str) -> Vec<Value> {
    let mut out = Vec::new();
    for line in stdout.lines() {
        let trimmed = line.trim();
        if trimmed.starts_with('{') {
            if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
                if v.is_object() {
                    out.push(v);
                }
            }
        }
    }
    if out.is_empty() {
        if let Some(start) = stdout.find('{') {
            if let Ok(v) = serde_json::from_str::<Value>(stdout[start..].trim()) {
                if v.is_object() {
                    out.push(v);
                }
            }
        }
    }
    out
}

/// True if stdout indicates `agy` executed `/usage` as an LLM model turn rather than a
/// local quota command (`num_turns > 0` or a non-empty `conversation_id`).
pub(crate) fn output_shows_model_turn(stdout: &str) -> bool {
    for v in extract_json_objects(stdout) {
        if v.get("num_turns")
            .and_then(|n| n.as_f64())
            .is_some_and(|n| n > 0.0)
        {
            return true;
        }
        if v.get("conversation_id")
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
        {
            return true;
        }
    }
    false
}

fn create_exclusive_canary_dir() -> Result<PathBuf, String> {
    let base = std::env::temp_dir();
    let pid = std::process::id();
    for attempt in 0..8u64 {
        let seq = CANARY_SEQ.fetch_add(1, Ordering::Relaxed);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let digest = Sha256::digest(format!("{pid}:{seq}:{nanos}:{attempt}").as_bytes());
        let mut tag = String::with_capacity(16);
        for b in &digest[..8] {
            use std::fmt::Write;
            let _ = write!(&mut tag, "{b:02x}");
        }
        let dir = base.join(format!("dc-agy-canary-{tag}"));
        match fs::create_dir(&dir) {
            Ok(()) => return Ok(dir),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("無法建立隔離自檢暫存目錄：{e}")),
        }
    }
    Err("無法建立隔離自檢暫存目錄".to_string())
}

async fn remove_dir_with_retries(dir: &Path) {
    for _ in 0..5 {
        match fs::remove_dir_all(dir) {
            Ok(()) => return,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
            Err(_) => tokio::time::sleep(Duration::from_millis(40)).await,
        }
    }
}

async fn ensure_isolated_canary(
    exe: &Path,
    fp: &ExeFingerprint,
    ver: (u64, u64, u64),
) -> Result<(), String> {
    if let Ok(cache) = isolation_canary_cache().lock() {
        match cache.get(fp) {
            Some(CanaryState::Verified) => return Ok(()),
            Some(CanaryState::Leaked) => {
                return Err(crate::tr!(
                    "agy 隔離自檢失敗：可能讀到系統金鑰圈，已停用隔離探測"
                ));
            }
            None => {}
        }
    }
    let canary_home = create_exclusive_canary_dir()?;
    let _ = fs::create_dir_all(canary_home.join("AppData").join("Roaming"));
    let _ = fs::create_dir_all(canary_home.join("AppData").join("Local"));
    let mode = AgyProbeMode::ProfileHome(canary_home.clone());
    let run =
        spawn_usage_subprocess_with_timeout(exe, &mode, &canary_home, ver, CANARY_TIMEOUT).await;
    remove_dir_with_retries(&canary_home).await;

    let run = run?;
    if output_shows_model_turn(&run.stdout) {
        latch_model_turn(fp.clone());
        return Err(crate::tr!(
            "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"
        ));
    }
    if parse_report_at(&run.stdout, None).is_ok() {
        if let Ok(mut cache) = isolation_canary_cache().lock() {
            cache.insert(fp.clone(), CanaryState::Leaked);
        }
        return Err(crate::tr!(
            "agy 隔離自檢失敗：可能讀到系統金鑰圈，已停用隔離探測"
        ));
    }
    if run.auth_hit
        || output_looks_signed_out(&run.stdout)
        || output_looks_signed_out(&run.stderr)
    {
        if let Ok(mut cache) = isolation_canary_cache().lock() {
            cache.insert(fp.clone(), CanaryState::Verified);
        }
        return Ok(());
    }
    Err(crate::tr!(
        "agy 隔離自檢未確認拒絕（可能逾時或無回應），稍後重試"
    ))
}

async fn resolve_validated_agy_exe(
    explicit_exe: Option<&Path>,
    isolated: bool,
    work_dir: &Path,
) -> Result<(PathBuf, ExeFingerprint, (u64, u64, u64)), String> {
    let min_ver = if isolated {
        MIN_ISOLATED_VERSION
    } else {
        MIN_STANDALONE_VERSION
    };
    let candidates: Vec<PathBuf> = if let Some(p) = explicit_exe {
        vec![p.to_path_buf()]
    } else {
        find_all_agy_candidates()
    };
    if candidates.is_empty() {
        return Err(crate::tr!(
            "找不到 agy CLI，請先安裝官方 agy CLI 或 T3 Code"
        ));
    }

    let mut last_err = crate::tr!("找不到 agy CLI，請先安裝官方 agy CLI 或 T3 Code");
    let check_mode = AgyProbeMode::Standalone;
    let mut eligible: Vec<(PathBuf, ExeFingerprint, (u64, u64, u64), usize)> = Vec::new();
    for (idx, exe) in candidates.into_iter().enumerate() {
        let fp = exe_fingerprint(&exe);
        if is_latched_model_turn(&fp) {
            last_err = crate::tr!("agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費");
            continue;
        }
        let ver = match check_agy_version(&exe, &fp, &check_mode, work_dir).await {
            Ok(v) => v,
            Err(msg) => {
                last_err = msg;
                continue;
            }
        };
        if ver < min_ver {
            let min_str = format!("{}.{}.{}", min_ver.0, min_ver.1, min_ver.2);
            last_err = crate::tr!(
                "agy CLI 版本過舊（需要 {min} 以上），無法安全讀取額度",
                min = min_str
            );
            continue;
        }
        eligible.push((exe, fp, ver, idx));
    }

    // Prefer binaries supporting `agy usage --json` (>= 1.5.22), then higher semver, then discovery order.
    eligible.sort_by(|a, b| {
        supports_usage_subcommand(b.2)
            .cmp(&supports_usage_subcommand(a.2))
            .then_with(|| b.2.cmp(&a.2))
            .then_with(|| a.3.cmp(&b.3))
    });

    for (exe, fp, ver, _) in eligible {
        if isolated {
            if let Err(msg) = ensure_isolated_canary(&exe, &fp, ver).await {
                last_err = msg;
                continue;
            }
        }
        return Ok((exe, fp, ver));
    }
    Err(last_err)
}

pub async fn fetch_antigravity_cli_quota(id: String, name: String, exe: &Path) -> FetchOutcome {
    let work = dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("t3-deskcat")
        .join("agy-probe");
    let _ = fs::create_dir_all(&work);
    let resolved_exe = match resolve_validated_agy_exe(None, false, &work).await {
        Ok((chosen, _, _)) => chosen,
        Err(_) => exe.to_path_buf(),
    };
    fetch_antigravity_cli_quota_with_mode(
        id,
        name,
        &resolved_exe,
        AgyProbeMode::Standalone,
        &work,
        Utc::now().timestamp(),
    )
    .await
}

pub async fn fetch_antigravity_profile_quota(
    id: String,
    name: String,
    exe: &Path,
    profile_home: &Path,
) -> FetchOutcome {
    let _ = fs::create_dir_all(profile_home.join("AppData").join("Roaming"));
    let _ = fs::create_dir_all(profile_home.join("AppData").join("Local"));
    let resolved_exe = match resolve_validated_agy_exe(None, true, profile_home).await {
        Ok((chosen, _, _)) => chosen,
        Err(_) => exe.to_path_buf(),
    };
    fetch_antigravity_cli_quota_with_mode(
        id,
        name,
        &resolved_exe,
        AgyProbeMode::ProfileHome(profile_home.to_path_buf()),
        profile_home,
        Utc::now().timestamp(),
    )
    .await
}

#[cfg(windows)]
fn locate_login_helper_script() -> Option<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("scripts").join("agy-login.ps1"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("scripts").join("agy-login.ps1"));
            if let Some(parent) = dir.parent() {
                candidates.push(parent.join("scripts").join("agy-login.ps1"));
            }
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

pub async fn launch_agy_profile_login(account_id: &str, display_name: &str) -> Result<(), String> {
    let is_native = account_id == "ag:agy";
    let p_home = if is_native {
        None
    } else {
        Some(
            profile_home_for_account(account_id)
                .ok_or_else(|| crate::tr!("不支援的帳號識別碼"))?,
        )
    };
    if let Ok(map) = last_login_launch_map().lock() {
        if let Some(prev) = map.get(account_id) {
            if prev.elapsed() < LOGIN_LAUNCH_COOLDOWN {
                return Err(crate::tr!(
                    "請稍候再試：此帳號的官方 agy 登入視窗剛開啟過"
                ));
            }
        }
    }

    let probe_work = dirs::config_dir()
        .unwrap_or_else(std::env::temp_dir)
        .join("t3-deskcat")
        .join("agy-probe");
    let _ = fs::create_dir_all(&probe_work);
    let (exe, _fp, _ver) = resolve_validated_agy_exe(None, !is_native, &probe_work).await?;

    if let Some(ref dir) = p_home {
        let _ = fs::create_dir_all(dir.join("AppData").join("Roaming"));
        let _ = fs::create_dir_all(dir.join("AppData").join("Local"));
    }

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;

        // Plaintext static script via -File (no -EncodedCommand, no -WindowStyle Hidden, no -ExecutionPolicy Bypass).
        let mut cmd = if let Some(script_path) = locate_login_helper_script() {
            let mut c = std::process::Command::new("powershell.exe");
            c.arg("-NoProfile").arg("-File").arg(script_path);
            c
        } else {
            let mut c = std::process::Command::new(&exe);
            c.args(["-p", "/usage"]);
            c
        };
        if let Some(ref dir) = p_home {
            cmd.current_dir(dir);
            cmd.env_clear();
            for (k, v) in build_isolated_env(std::env::vars_os(), dir) {
                cmd.env(k, v);
            }
            cmd.env("DESKCAT_LOGIN_HOME", dir);
        } else {
            cmd.env_remove("BROWSER")
                .env_remove("ELECTRON_RUN_AS_NODE")
                .env("AGY_CLI_DISABLE_AUTO_UPDATE", "true")
                .env("DESKCAT_LOGIN_HOME", "(系統預設環境)");
        }
        cmd.env("DESKCAT_LOGIN_EXE", &exe)
            .env(
                "DESKCAT_LOGIN_LABEL",
                display_name.chars().take(80).collect::<String>(),
            )
            .creation_flags(CREATE_NEW_CONSOLE);
        cmd.spawn()
            .map_err(|e| crate::tr!("無法開啟官方 agy 登入視窗：{err}", err = e))?;
        if let Ok(mut map) = last_login_launch_map().lock() {
            map.insert(account_id.to_string(), Instant::now());
        }
        Ok(())
    }
    #[cfg(not(windows))]
    {
        let _ = (exe, p_home, display_name);
        Err(crate::tr!("此平台請於終端機手動執行 agy 登入"))
    }
}

pub fn clear_agy_profile_login(account_id: &str) -> Result<(), String> {
    let dir = profile_home_for_account(account_id)
        .ok_or_else(|| crate::tr!("不支援清除此帳號的獨立設定目錄"))?;
    let config_dir = dirs::config_dir().map(|dir| dir.join("t3-deskcat"));
    let observation = config_dir
        .as_deref()
        .and_then(|dir| super::antigravity::observation_path(dir, account_id.trim()));
    clear_profile_login_files(&dir, observation.as_deref())
}

fn clear_profile_login_files(dir: &Path, observation: Option<&Path>) -> Result<(), String> {
    if let Err(error) = fs::remove_dir_all(dir) {
        if error.kind() != std::io::ErrorKind::NotFound {
            return Err(crate::tr!("無法移除獨立設定目錄：{err}", err = error));
        }
    }
    if let Some(path) = observation {
        let binding = path.with_extension("binding.json");
        for file in [path, binding.as_path()] {
            if let Err(error) = fs::remove_file(file) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    return Err(crate::tr!("無法移除此帳號的額度觀測資料：{err}", err = error));
                }
            }
        }
    }
    Ok(())
}

pub(crate) async fn fetch_antigravity_cli_quota_with_mode(
    id: String,
    name: String,
    exe: &Path,
    mode: AgyProbeMode,
    work_dir: &Path,
    now: i64,
) -> FetchOutcome {
    let fp = exe_fingerprint(exe);
    if is_latched_model_turn(&fp) {
        return FetchOutcome::local(error(
            id,
            name,
            now,
            "error",
            crate::tr!("agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"),
        ));
    }

    let isolated = matches!(mode, AgyProbeMode::ProfileHome(_));
    let min_ver = if isolated {
        MIN_ISOLATED_VERSION
    } else {
        MIN_STANDALONE_VERSION
    };

    let ver = match check_agy_version(exe, &fp, &mode, work_dir).await {
        Ok(v) => v,
        Err(msg) => return FetchOutcome::local(error(id, name, now, "error", msg)),
    };
    if ver < min_ver {
        let min_str = format!("{}.{}.{}", min_ver.0, min_ver.1, min_ver.2);
        return FetchOutcome::local(error(
            id,
            name,
            now,
            "error",
            crate::tr!(
                "agy CLI 版本過舊（需要 {min} 以上），無法安全讀取額度",
                min = min_str
            ),
        ));
    }

    if isolated {
        if let Err(msg) = ensure_isolated_canary(exe, &fp, ver).await {
            return FetchOutcome::local(error(id, name, now, "error", msg));
        }
    }

    let run = match spawn_usage_subprocess(exe, &mode, work_dir, ver).await {
        Ok(r) => r,
        Err(msg) => return FetchOutcome::network(error(id, name, now, "error", msg)),
    };

    if output_shows_model_turn(&run.stdout) {
        latch_model_turn(fp);
        return FetchOutcome::network(error(
            id,
            name,
            now,
            "error",
            crate::tr!("agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"),
        ));
    }

    let expired_msg = if isolated {
        crate::tr!("憑證已過期：請點擊「登入 agy」重新授權此帳號")
    } else {
        crate::tr!("憑證已過期：請在終端機執行 agy 重新登入")
    };

    if run.auth_hit {
        return FetchOutcome::network(error(id, name, now, "expired", expired_msg));
    }

    if run.timed_out {
        return FetchOutcome::network(error(id, name, now, "error", crate::tr!("agy 回應逾時")));
    }

    // Parse SUCCESS first so benign stderr warnings (e.g. plugin auth noise) never override a valid report.
    match parse_report_at(&run.stdout, Some(now)) {
        Ok((primary, extra)) => {
            let effective = primary
                .iter()
                .map(|w| w.remaining_percent)
                .min()
                .or_else(|| extra.iter().map(|w| w.remaining_percent).min())
                .unwrap_or(0);
            FetchOutcome::network(AccountQuota {
                id,
                provider: ProviderKind::Antigravity,
                name,
                plan: None,
                effective_remaining: effective,
                primary_windows: primary,
                extra_windows: extra,
                status: "ok".to_string(),
                error: None,
                updated_at: now,
            })
        }
        Err(msg) => {
            // Only classify errors when no valid SUCCESS report was produced.
            if output_looks_signed_out(&msg)
                || output_looks_signed_out(&run.stdout)
                || output_looks_signed_out(&run.stderr)
            {
                return FetchOutcome::network(error(
                    id,
                    name,
                    now,
                    "expired",
                    expired_msg,
                ));
            }
            let lower_msg = msg.to_ascii_lowercase();
            if lower_msg.contains("429")
                || lower_msg.contains("rate limit")
                || lower_msg.contains("resource_exhausted")
            {
                FetchOutcome::rate_limited(error(id, name, now, "cooldown", msg), None)
            } else {
                FetchOutcome::network(error(id, name, now, "error", msg))
            }
        }
    }
}

type Windows = (Vec<crate::models::QuotaWindow>, Vec<crate::models::QuotaWindow>);

#[cfg_attr(not(test), allow(dead_code))]
fn parse_report(stdout: &str) -> Result<Windows, String> {
    parse_report_at(stdout, None)
}

fn parse_report_at(stdout: &str, now: Option<i64>) -> Result<Windows, String> {
    let objs = extract_json_objects(stdout);
    if objs.is_empty() {
        return if stdout.contains('{') {
            Err(crate::tr!("agy 用量報告格式無法解析：{e}", e = "invalid JSON"))
        } else {
            Err(crate::tr!("agy 沒有輸出用量報告"))
        };
    }

    // Prefer a SUCCESS usage envelope if multiple JSON lines were emitted.
    let mut last_err: Option<String> = None;
    for v in &objs {
        if v.get("status").and_then(Value::as_str) == Some("SUCCESS") {
            let Some(data) = v.pointer("/command/data") else {
                last_err = Some(crate::tr!("agy 用量報告缺少資料"));
                continue;
            };
            let (primary, extra) = super::antigravity::parse_quota_groups_at(data, now);
            if primary.is_empty() && extra.is_empty() {
                last_err = Some(crate::tr!("agy 用量報告沒有可用的額度"));
                continue;
            }
            return Ok((primary, extra));
        }
        let detail = v
            .get("error")
            .or_else(|| v.get("response"))
            .and_then(Value::as_str)
            .unwrap_or("agy 回報失敗，請在終端機執行 agy 確認已登入");
        last_err = Some(detail.chars().take(200).collect());
    }

    Err(last_err.unwrap_or_else(|| crate::tr!("agy 沒有輸出用量報告")))
}

fn error(id: String, name: String, now: i64, status: &str, msg: String) -> AccountQuota {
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

    // Shape of `agy -p /usage --output-format json` from agy 1.5.13+ (2026-11).
    const SAMPLE: &str = r#"{"conversation_id":"","status":"SUCCESS","response":"...","num_turns":0,"command":{"name":"usage","data":{"groups":[
      {"name":"Gemini Models","buckets":[
        {"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.535,"reset_time":"2026-11-25T01:11:01Z"},
        {"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.96,"reset_time":"2026-11-20T13:37:30Z"}]},
      {"name":"Claude and GPT models","buckets":[
        {"id":"3p-weekly","window":"weekly","remaining_fraction":1,"reset_time":"1970-01-01T00:00:00Z"},
        {"id":"3p-5h","window":"5h","remaining_fraction":1,"reset_time":"2026-11-20T14:32:17Z"}]}]}}}"#;

    #[test]
    fn parses_agy_usage_report_and_filters_epoch_zero_reset() {
        let (primary, extra) = parse_report(SAMPLE).unwrap();
        let p: Vec<(String, i32)> = primary
            .iter()
            .map(|w| (w.label.clone(), w.remaining_percent))
            .collect();
        assert_eq!(p, vec![("5h".into(), 96), ("Wk".into(), 54)]);
        assert_eq!(extra.len(), 2);
        assert!(extra.iter().all(|w| w.label.starts_with("3P ") && w.remaining_percent == 100));
        assert!(primary[0].reset_at.is_some());
        assert_eq!(extra[0].reset_at, None);
        assert!(extra[1].reset_at.is_some());
    }

    #[test]
    fn parses_semver_variants() {
        assert_eq!(parse_semver("1.5.18\n"), Some((1, 5, 18)));
        assert_eq!(parse_semver("v1.5.16"), Some((1, 5, 16)));
        assert_eq!(parse_semver("agy_acp_server_1.5.12-beta.1"), Some((1, 5, 12)));
        assert_eq!(parse_semver("Antigravity CLI 1.1.11"), Some((1, 1, 11)));
        assert_eq!(parse_semver("not a version"), None);
    }

    #[test]
    fn selects_usage_subcommand_at_1_5_22_and_above() {
        assert!(!supports_usage_subcommand((1, 5, 21)));
        assert!(supports_usage_subcommand((1, 5, 22)));
        assert!(supports_usage_subcommand((1, 6, 0)));
        assert_eq!(
            usage_subprocess_args((1, 5, 16)),
            &["-p", "/usage", "--output-format", "json"]
        );
        assert_eq!(usage_subprocess_args((1, 5, 22)), &["usage", "--json"]);
    }

    #[test]
    fn detects_model_turn_fallback() {
        assert!(!output_shows_model_turn(SAMPLE));
        assert!(output_shows_model_turn(
            r#"{"conversation_id":"abc-123","num_turns":0,"status":"SUCCESS"}"#
        ));
        assert!(output_shows_model_turn(
            r#"{"conversation_id":"","num_turns":1,"status":"SUCCESS"}"#
        ));
    }

    #[test]
    fn file_token_storage_flag_and_detection() {
        assert!(force_file_token_storage(Some("1")));
        assert!(force_file_token_storage(Some("true")));
        assert!(!force_file_token_storage(Some("0")));
        assert!(!force_file_token_storage(Some(" false ")));
        assert!(!force_file_token_storage(Some("")));
        assert!(!force_file_token_storage(None));

        let tmp = std::env::temp_dir().join(format!("dc-agy-filetoken-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let dir = tmp.join(".gemini").join("antigravity-cli");
        fs::create_dir_all(dir.join("brain")).unwrap();
        fs::write(dir.join("settings.json"), "{}").unwrap();
        assert!(!has_file_token(&tmp));
        fs::write(dir.join("cli-oauth-token"), "{}").unwrap();
        assert!(has_file_token(&tmp));
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn clearing_profile_removes_observation_and_allows_new_binding() {
        use std::io::Write;
        use std::process::Command;

        let config_dir = std::env::temp_dir().join(format!(
            "deskcat-agy-clear-{}-{}",
            std::process::id(),
            SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_nanos()
        ));
        let id = "ag:test_profile";
        let profile = config_dir.join("agy-profiles").join(profile_slug_for_account(id).unwrap());
        fs::create_dir_all(&profile).unwrap();
        let path = super::super::antigravity::observation_path(&config_dir, id).unwrap();
        let binding = path.with_extension("binding.json");
        let hook = Path::new(env!("CARGO_MANIFEST_DIR")).join("../scripts/agy-quota-statusline.mjs");
        let write_observation = |email: &str, remaining: f64| {
            let mut child = Command::new("node")
                .arg(&hook)
                .env("DESKCAT_AGY_OBSERVATION_ID", id)
                .env("DESKCAT_AGY_OBSERVATION_DIR", &config_dir)
                .env_remove("DESKCAT_AGY_OBSERVATION_EMAIL")
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("start the status-line hook");
            let payload = serde_json::json!({
                "product": "antigravity",
                "email": email,
                "quota": {"gemini-5h": {"remaining_fraction": remaining}}
            });
            child.stdin.take().unwrap().write_all(payload.to_string().as_bytes()).unwrap();
            let output = child.wait_with_output().unwrap();
            assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
            assert!(output.stdout.is_empty(), "{}", String::from_utf8_lossy(&output.stdout));
        };
        let read_observation = || {
            super::super::antigravity::read_t3_observation(&path, id, "Sample", Utc::now().timestamp())
        };

        write_observation("first@example.test", 0.5);
        let original_binding = fs::read(&binding).unwrap();
        assert_eq!(read_observation().unwrap().effective_remaining, 50);

        clear_profile_login_files(&profile, Some(&path)).unwrap();
        assert!(!profile.exists());
        assert!(!path.exists());
        assert!(!binding.exists());
        assert!(read_observation().is_none());
        clear_profile_login_files(&profile, Some(&path)).unwrap();

        fs::create_dir_all(&profile).unwrap();
        write_observation("second@example.test", 0.2);
        assert_ne!(fs::read(&binding).unwrap(), original_binding);
        assert_eq!(read_observation().unwrap().effective_remaining, 20);
        fs::remove_dir_all(config_dir).unwrap();
    }

    #[test]
    fn reports_failure() {
        assert!(parse_report(r#"{"status":"ERROR","error":"not signed in"}"#).is_err());
        assert!(parse_report("").is_err());
        assert!(output_looks_signed_out("Authentication required. Please visit the URL"));
        assert!(output_looks_signed_out(r#"AGY_ERROR: {"status":"UNAUTHENTICATED","error_code":401}"#));
    }

    #[test]
    fn latch_keys_persist_and_reload() {
        let tmp = std::env::temp_dir().join(format!("dc-agy-latch-{}.json", std::process::id()));
        let _ = fs::remove_file(&tmp);
        let fp = ExeFingerprint {
            path: PathBuf::from(r"\\?\C:\Tools\agy.exe"),
            mtime_secs: 1_700_000_000,
            size: 42_000,
        };
        assert_eq!(fp.as_key(), r"C:\Tools\agy.exe|1700000000|42000");
        let mut keys = HashSet::new();
        keys.insert(fp.as_key());
        save_latched_keys(&tmp, &keys);
        let loaded = load_latched_keys(&tmp);
        assert!(loaded.contains(&fp.as_key()));
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn profile_slug_and_isolated_env_are_safe() {
        // Shared cross-language test vectors — must match server/antigravity-cli.test.mjs character-for-character.
        let vectors = [
            ("ag:antigravity_ryan", "antigravity_ryan-815b74e36a"),
            ("ag:a b", "a_b-2a4e809af4"),
            ("ag:a  b", "a__b-e6472c1763"),
            ("ag:a_b", "a_b-0a7e1cf4e2"),
            ("ag:Ryan", "ryan-793094f574"),
            ("ag:ryan", "ryan-08f31530ef"),
            ("ag:中文", "__-dd8e6aceb7"),
            ("ag:CON", "con-c6480f37f8"),
            ("ag:../a/b", "_a_b-44bf19f202"),
        ];
        for (input, expected) in vectors {
            assert_eq!(
                profile_slug_for_account(input).as_deref(),
                Some(expected),
                "slug mismatch for {input}"
            );
        }
        assert_eq!(profile_slug_for_account("ag:agy"), None);
        assert_eq!(profile_slug_for_account(""), None);
        assert_eq!(profile_slug_for_account(".."), None);
        assert_eq!(profile_slug_for_account("ag:.."), None);

        let fake_home = PathBuf::from(r"C:\Temp\dc-profile-test");
        let base = vec![
            (OsString::from("PATH"), OsString::from("C:\\Windows")),
            (OsString::from("GEMINI_HOME"), OsString::from("C:\\Leak")),
            (OsString::from("GEMINI_API_KEY"), OsString::from("secret")),
            (OsString::from("BROWSER"), OsString::from("chrome")),
        ];
        let iso = build_isolated_env(base, &fake_home);
        let map: HashMap<String, String> = iso
            .into_iter()
            .map(|(k, v)| (k.to_string_lossy().to_ascii_uppercase(), v.to_string_lossy().into_owned()))
            .collect();
        assert_eq!(map.get("AGY_CLI_FORCE_FILE_TOKEN_STORAGE").map(String::as_str), Some("1"));
        assert_eq!(map.get("USERPROFILE").map(String::as_str), Some(r"C:\Temp\dc-profile-test"));
        assert!(!map.contains_key("GEMINI_HOME"));
        assert!(!map.contains_key("GEMINI_API_KEY"));
        assert!(!map.contains_key("BROWSER"));
    }
}
