//! Account discovery. Works without T3 Code:
//!
//! - Claude Code: `CLAUDE_CONFIG_DIR`, `~/.claude`, and sibling profile dirs such as
//!   `~/.claude-work` (the `CLAUDE_CONFIG_DIR` multi-account convention), each with a
//!   `.credentials.json`.
//! - Codex: `CODEX_HOME`, `~/.config/codex`, `~/.codex`, and `~/.codex-*` with `auth.json`.
//! - Antigravity: token files T3 Code keeps per instance; otherwise the official `agy`
//!   CLI's own sign-in, queried through `agy -p /usage` (see `antigravity_cli`).
//! - Extra folders listed in settings (`extraAccountDirs`), classified by their contents.
//!
//! T3 Code (`~/.t3/userdata/settings.json`) is just one more source: when present it
//! adds its instances and their display names. Nothing is written anywhere.

use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

/// How DeskCat discovered an account. Used by external consumers (via `quota_v1.json`)
/// so non-T3 setups (native CLIs, standalone desktop tools, extra dirs) are first-class.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SourceKind {
    T3,
    NativeCli,
    ExtraDir,
    /// Kept for the `quota_v1.json` contract; no discovery path produces it anymore.
    #[allow(dead_code)]
    Legacy,
}

impl SourceKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::T3 => "t3",
            Self::NativeCli => "native_cli",
            Self::ExtraDir => "extra_dir",
            Self::Legacy => "legacy",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccountOrigin {
    pub source_kind: SourceKind,
    pub t3_instance_id: Option<String>,
}

impl AccountOrigin {
    pub fn t3(instance_id: impl Into<String>) -> Self {
        Self {
            source_kind: SourceKind::T3,
            t3_instance_id: Some(instance_id.into()),
        }
    }
    pub fn native_cli() -> Self {
        Self {
            source_kind: SourceKind::NativeCli,
            t3_instance_id: None,
        }
    }
    pub fn extra_dir() -> Self {
        Self {
            source_kind: SourceKind::ExtraDir,
            t3_instance_id: None,
        }
    }
    #[allow(dead_code)]
    pub fn legacy() -> Self {
        Self {
            source_kind: SourceKind::Legacy,
            t3_instance_id: None,
        }
    }
}

/// Recent activity window for auto-coexisting standalone `agy` CLI alongside T3 Antigravity.
const AGY_COEXIST_ACTIVITY_SECS: u64 = 7 * 24 * 3600;

#[derive(Debug, Clone)]
pub enum DiscoveredAccount {
    Claude {
        id: String,
        name: String,
        credentials_path: PathBuf,
        origin: AccountOrigin,
    },
    /// A T3 Code Antigravity instance. Quota comes only from the top-level `usageLimits`
    /// of T3's own provider cache `~/.t3/caches/<instance>.json` (read-only); DeskCat
    /// never opens, copies or rewrites any Antigravity OAuth credential file.
    Antigravity {
        id: String,
        name: String,
        /// `~/.t3/caches/<instance>.json` (may not exist yet).
        cache_path: PathBuf,
        /// T3's per-instance `antigravity-acp` folder (non-secret `brain` logs for usage stats).
        acp_dir: PathBuf,
        origin: AccountOrigin,
    },
    /// The official `agy` CLI's own sign-in (kept in the OS keyring), read via `agy -p /usage`.
    AntigravityCli {
        id: String,
        name: String,
        exe: PathBuf,
        origin: AccountOrigin,
    },
    Codex {
        id: String,
        name: String,
        auth_path: PathBuf,
        origin: AccountOrigin,
    },
}

impl DiscoveredAccount {
    pub fn id(&self) -> &str {
        match self {
            Self::Claude { id, .. }
            | Self::Antigravity { id, .. }
            | Self::AntigravityCli { id, .. }
            | Self::Codex { id, .. } => id,
        }
    }

    pub fn origin(&self) -> &AccountOrigin {
        match self {
            Self::Claude { origin, .. }
            | Self::Antigravity { origin, .. }
            | Self::AntigravityCli { origin, .. }
            | Self::Codex { origin, .. } => origin,
        }
    }

    /// Underlying CLI/profile config directory (if file-backed).
    pub fn config_dir(&self) -> Option<PathBuf> {
        match self {
            Self::Claude { credentials_path: p, .. } | Self::Codex { auth_path: p, .. } => {
                p.parent().map(Path::to_path_buf)
            }
            Self::Antigravity { acp_dir, .. } => Some(acp_dir.clone()),
            Self::AntigravityCli { .. } => None,
        }
    }

    /// CLI executable path when probed via a CLI command (e.g. `agy`).
    pub fn cli_executable(&self) -> Option<&Path> {
        match self {
            Self::AntigravityCli { exe, .. } => Some(exe.as_path()),
            _ => None,
        }
    }

    /// Non-secret classification of how credentials are read for this account.
    pub fn credential_kind(&self) -> &'static str {
        match self {
            Self::Claude { .. } => "claude_credentials_json",
            Self::Codex { .. } => "codex_auth_json",
            Self::AntigravityCli { .. } => "agy_cli_probe",
            Self::Antigravity { .. } => "t3_usage_cache",
        }
    }

    /// Source-independent stable identifier derived from the canonical credential folder.
    /// The same `~/.claude` or `~/.codex` profile yields the exact same `canonical_id`
    /// whether discovered via T3 Code or standalone CLI.
    pub fn canonical_id(&self) -> String {
        match self {
            Self::AntigravityCli { .. } => "antigravity:cli:agy".to_string(),
            Self::Claude { credentials_path: p, .. } => canonical_path_id("claude", p),
            Self::Codex { auth_path: p, .. } => canonical_path_id("codex", p),
            // Same id as before the cache switch: it was derived from the acp folder.
            Self::Antigravity { acp_dir, .. } => canonical_dir_id("antigravity", acp_dir),
        }
    }

    /// Where the account came from, for the diagnostics log.
    pub fn source(&self) -> String {
        match self {
            Self::Claude { credentials_path: p, .. }
            | Self::Antigravity { cache_path: p, .. }
            | Self::Codex { auth_path: p, .. } => p.display().to_string(),
            Self::AntigravityCli { exe, .. } => format!("{} -p /usage", exe.display()),
        }
    }
}

fn canonical_path_id(provider: &str, file_path: &Path) -> String {
    canonical_dir_id(provider, file_path.parent().unwrap_or(file_path))
}

fn canonical_dir_id(provider: &str, dir: &Path) -> String {
    let canon = fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    // Strip Windows extended-length prefix and normalize separators/case for stability.
    let norm = canon
        .to_string_lossy()
        .trim_start_matches(r"\\?\")
        .replace('\\', "/");
    let key = if cfg!(windows) {
        norm.to_ascii_lowercase()
    } else {
        norm
    };
    let hash = sha256_hex(&key);
    format!("{provider}:path:{}", &hash[..12])
}

#[derive(Default)]
struct Seen {
    paths: HashSet<String>,
    ids: HashSet<String>,
}

impl Seen {
    fn norm(path: &Path) -> String {
        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
        let s = canon
            .to_string_lossy()
            .trim_start_matches(r"\\?\")
            .replace('\\', "/");
        if cfg!(windows) { s.to_ascii_lowercase() } else { s }
    }

    /// True the first time this credential file (and id) shows up.
    fn first(&mut self, path: &Path, id: &str) -> bool {
        let key = Self::norm(path);
        !self.ids.contains(id) && self.paths.insert(key) && self.ids.insert(id.to_string())
    }

    /// Reserves a credential path / id so disabled or invalid T3 instances cannot fall back to `native_cli`.
    fn block(&mut self, path: Option<&Path>, id: &str) {
        if let Some(p) = path {
            self.paths.insert(Self::norm(p));
        }
        self.ids.insert(id.to_string());
    }
}

pub fn discover_accounts(extra_dirs: &[String]) -> Vec<DiscoveredAccount> {
    let mut accounts = Vec::new();
    let Some(home) = dirs::home_dir() else {
        return accounts;
    };
    let mut seen = Seen::default();

    // 1. T3 Code instances first, so their display names win.
    discover_t3(&home, &mut seen, &mut accounts);

    // 2. Claude Code profile dirs.
    let mut claude_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = env_dir("CLAUDE_CONFIG_DIR") {
        claude_dirs.push(dir);
    }
    claude_dirs.push(home.join(".claude"));
    claude_dirs.extend(sibling_dirs(&home, ".claude"));
    for dir in claude_dirs {
        add_claude(&home, &dir, AccountOrigin::native_cli(), &mut seen, &mut accounts);
    }

    // 3. Codex homes.
    let mut codex_dirs: Vec<PathBuf> = Vec::new();
    if let Some(dir) = env_dir("CODEX_HOME") {
        codex_dirs.push(dir);
    }
    codex_dirs.push(home.join(".config").join("codex"));
    codex_dirs.push(home.join(".codex"));
    codex_dirs.extend(sibling_dirs(&home, ".codex"));
    for dir in codex_dirs {
        add_codex(&home, &dir, AccountOrigin::native_cli(), &mut seen, &mut accounts);
    }

    // 4. Folders the user added by hand.
    for raw in extra_dirs {
        let dir = expand_tilde(&home, raw);
        add_claude(&home, &dir, AccountOrigin::extra_dir(), &mut seen, &mut accounts);
        add_codex(&home, &dir, AccountOrigin::extra_dir(), &mut seen, &mut accounts);
    }

    // 5. Antigravity via official `agy` CLI (native environment only, zero token copying):
    //    - Always probed when no T3 Antigravity instance has fresh cached limits (e.g. non-T3
    //      setups, or while T3 does not expose Antigravity limits over ACP).
    //    - Also coexists alongside live T3 Antigravity caches when explicitly opted in via env
    //      var, `extra_dirs` pointing to `~/.gemini/antigravity*`, or recent standalone `agy`
    //      CLI activity in `~/.gemini/antigravity-cli/brain`.
    let has_t3_ag = accounts
        .iter()
        .any(|a| matches!(a, DiscoveredAccount::Antigravity { .. }));
    if should_include_agy(&accounts, extra_dirs, &home, env_include_agy()) {
        if let Some(exe) = crate::providers::antigravity_cli::find_agy() {
            if crate::providers::antigravity_cli::has_signin() {
                accounts.push(DiscoveredAccount::AntigravityCli {
                    id: "ag:agy".to_string(),
                    name: if has_t3_ag {
                        "agy CLI".to_string()
                    } else {
                        "Antigravity".to_string()
                    },
                    exe,
                    origin: AccountOrigin::native_cli(),
                });
            }
        }
    }
    // Deterministic order: Claude -> Antigravity -> Codex, then by name
    accounts.sort_by_key(|acc| match acc {
        DiscoveredAccount::Claude { name, .. } => (0u8, name.to_lowercase()),
        DiscoveredAccount::Antigravity { name, .. }
        | DiscoveredAccount::AntigravityCli { name, .. } => (1u8, name.to_lowercase()),
        DiscoveredAccount::Codex { name, .. } => (2u8, name.to_lowercase()),
    });

    accounts
}

fn t3_userdata_dir(home: &Path) -> PathBuf {
    std::env::var("T3CODE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| expand_tilde(home, &s).join("userdata"))
        .unwrap_or_else(|| home.join(".t3").join("userdata"))
}

/// T3 provider instance ids explicitly disabled (`providerInstances.<id>.enabled === false`)
/// in a parsed T3 `settings.json`. Anything else (missing key, non-bool) counts as enabled.
pub fn t3_disabled_instance_ids_from(json: &Value) -> HashSet<String> {
    json.get("providerInstances")
        .and_then(Value::as_object)
        .map(|instances| {
            instances
                .iter()
                .filter(|(_, cfg)| cfg.get("enabled").and_then(Value::as_bool) == Some(false))
                .map(|(id, _)| id.clone())
                .collect()
        })
        .unwrap_or_default()
}

/// Disabled T3 provider instance ids from `~/.t3/userdata/settings.json`.
/// Read / parse failures return an empty set so they never block refreshing.
pub fn t3_disabled_instance_ids() -> HashSet<String> {
    let Some(home) = dirs::home_dir() else {
        return HashSet::new();
    };
    fs::read_to_string(t3_userdata_dir(&home).join("settings.json"))
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .map(|json| t3_disabled_instance_ids_from(&json))
        .unwrap_or_default()
}

fn discover_t3(home: &Path, seen: &mut Seen, accounts: &mut Vec<DiscoveredAccount>) {
    use crate::providers::CredentialState;

    let t3_userdata = t3_userdata_dir(home);
    let Ok(raw) = fs::read_to_string(t3_userdata.join("settings.json")) else {
        return;
    };
    let Ok(json) = serde_json::from_str::<Value>(&raw) else {
        return;
    };
    let Some(instances) = json.get("providerInstances").and_then(Value::as_object) else {
        return;
    };
    let now = chrono::Utc::now().timestamp();
    let disabled_ids = t3_disabled_instance_ids_from(&json);

    // Enabled instances first so a disabled instance sharing a folder cannot shadow an enabled one,
    // while still blocking `native_cli` fallback when no enabled instance owns that folder.
    let (disabled, enabled): (Vec<_>, Vec<_>) = instances
        .iter()
        .partition(|(id, _)| disabled_ids.contains(id.as_str()));

    for (instance_id, cfg) in enabled {
        let driver = cfg.get("driver").and_then(Value::as_str).unwrap_or("");
        let display_name = cfg
            .get("displayName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(instance_id.as_str())
            .to_string();
        let home_path = cfg
            .get("config")
            .and_then(|c| c.get("homePath"))
            .and_then(Value::as_str)
            .map(|p| expand_tilde(home, p));

        match driver {
            "claudeAgent" => {
                let dir = home_path.unwrap_or_else(|| home.join(".claude"));
                let cred = dir.join(".credentials.json");
                let id = format!("claude:{instance_id}");
                if !cred.exists() {
                    continue;
                }
                if crate::providers::claude::inspect_claude_credentials(&cred, now) != CredentialState::Valid {
                    seen.block(Some(&cred), &id);
                    continue;
                }
                if seen.first(&cred, &id) {
                    accounts.push(DiscoveredAccount::Claude {
                        id,
                        name: display_name,
                        credentials_path: cred,
                        origin: AccountOrigin::t3(instance_id),
                    });
                }
            }
            "antigravity" => {
                let acp_dir = t3_userdata
                    .join("providers")
                    .join("antigravity")
                    .join(sha256_hex(instance_id))
                    .join("antigravity-acp");
                let cache_path = t3_cache_path(home, instance_id);
                let id = format!("ag:{instance_id}");
                if !(acp_dir.is_dir() || cache_path.is_file()) {
                    continue;
                }
                if cache_path.is_file() && crate::providers::antigravity::is_t3_cache_auth_invalid(&cache_path) {
                    seen.block(Some(&cache_path), &id);
                    continue;
                }
                if seen.first(&cache_path, &id) {
                    accounts.push(DiscoveredAccount::Antigravity {
                        id,
                        name: display_name,
                        cache_path,
                        acp_dir,
                        origin: AccountOrigin::t3(instance_id),
                    });
                }
            }
            "codex" => {
                // If this T3 Codex instance declares its own `homePath` (e.g. `~/.codex-anne`),
                // never fall back to the default `~/.codex/auth.json` — otherwise an unauthenticated
                // secondary instance collides with the primary account.
                let auth = match home_path {
                    Some(dir) => Some(dir.join("auth.json")),
                    None => default_codex_auth(home),
                };
                let id = format!("codex:{instance_id}");
                let Some(path) = auth else {
                    seen.block(None, &id);
                    continue;
                };
                if !path.exists()
                    || crate::providers::codex::inspect_codex_auth(&path, now) != CredentialState::Valid
                {
                    seen.block(Some(&path), &id);
                    continue;
                }
                let name = if display_name == "codex" { "Codex".to_string() } else { display_name };
                if seen.first(&path, &id) {
                    accounts.push(DiscoveredAccount::Codex {
                        id,
                        name,
                        auth_path: path,
                        origin: AccountOrigin::t3(instance_id),
                    });
                }
            }
            _ => {}
        }
    }

    for (instance_id, cfg) in disabled {
        let driver = cfg.get("driver").and_then(Value::as_str).unwrap_or("");
        let home_path = cfg
            .get("config")
            .and_then(|c| c.get("homePath"))
            .and_then(Value::as_str)
            .map(|p| expand_tilde(home, p));
        match driver {
            "claudeAgent" => {
                let cred = home_path.unwrap_or_else(|| home.join(".claude")).join(".credentials.json");
                seen.block(Some(&cred), &format!("claude:{instance_id}"));
            }
            "antigravity" => {
                let cache_path = t3_cache_path(home, instance_id);
                seen.block(Some(&cache_path), &format!("ag:{instance_id}"));
            }
            "codex" => {
                let auth = match home_path {
                    Some(dir) => Some(dir.join("auth.json")),
                    None => default_codex_auth(home),
                };
                seen.block(auth.as_deref(), &format!("codex:{instance_id}"));
            }
            _ => {}
        }
    }
}

fn add_claude(
    home: &Path,
    dir: &Path,
    origin: AccountOrigin,
    seen: &mut Seen,
    accounts: &mut Vec<DiscoveredAccount>,
) {
    let cred = dir.join(".credentials.json");
    if !cred.exists() {
        return;
    }
    let (id, name) = id_and_name(home, dir, "claude", ".claude", "Claude");
    let now = chrono::Utc::now().timestamp();
    if crate::providers::claude::inspect_claude_credentials(&cred, now)
        != crate::providers::CredentialState::Valid
    {
        seen.block(Some(&cred), &id);
        return;
    }
    if seen.first(&cred, &id) {
        accounts.push(DiscoveredAccount::Claude {
            id,
            name,
            credentials_path: cred,
            origin,
        });
    }
}

fn add_codex(
    home: &Path,
    dir: &Path,
    origin: AccountOrigin,
    seen: &mut Seen,
    accounts: &mut Vec<DiscoveredAccount>,
) {
    let auth = dir.join("auth.json");
    if !auth.exists() {
        return;
    }
    let (id, name) = id_and_name(home, dir, "codex", ".codex", "Codex");
    let now = chrono::Utc::now().timestamp();
    if crate::providers::codex::inspect_codex_auth(&auth, now)
        != crate::providers::CredentialState::Valid
    {
        seen.block(Some(&auth), &id);
        return;
    }
    if seen.first(&auth, &id) {
        accounts.push(DiscoveredAccount::Codex {
            id,
            name,
            auth_path: auth,
            origin,
        });
    }
}

fn env_include_agy() -> Option<bool> {
    for var in ["DESKCAT_INCLUDE_AGY", "T3_DESKCAT_INCLUDE_AGY"] {
        if let Ok(raw) = std::env::var(var) {
            match raw.trim().to_ascii_lowercase().as_str() {
                "1" | "true" | "yes" | "on" => return Some(true),
                "0" | "false" | "no" | "off" => return Some(false),
                _ => {}
            }
        }
    }
    None
}

fn should_include_agy(
    accounts: &[DiscoveredAccount],
    extra_dirs: &[String],
    home: &Path,
    env_override: Option<bool>,
) -> bool {
    if let Some(flag) = env_override {
        return flag;
    }
    let now = chrono::Utc::now().timestamp();
    let has_fresh_t3_ag_quota = accounts.iter().any(|a| match a {
        DiscoveredAccount::Antigravity { cache_path, .. } => {
            crate::providers::antigravity::cache_has_fresh_limits(cache_path, now)
        }
        _ => false,
    });
    // When T3 supplies no fresh Antigravity quota (e.g. non-T3 setup or T3 PR #43026
    // awaiting ACP limits), include the single native `agy` CLI sign-in automatically.
    if !has_fresh_t3_ag_quota {
        return true;
    }
    // User explicitly pointed an extra folder at standalone agy / Antigravity IDE.
    if extra_dirs.iter().any(|raw| {
        let p = expand_tilde(home, raw)
            .to_string_lossy()
            .replace('\\', "/")
            .to_ascii_lowercase();
        p.contains(".gemini/antigravity")
    }) {
        return true;
    }
    // User actively uses standalone `agy` CLI alongside T3 (separate brain dir from T3's ACP dir).
    has_recent_agy_cli_activity(home)
}

fn has_recent_agy_cli_activity(home: &Path) -> bool {
    let cli_brain = home.join(".gemini").join("antigravity-cli").join("brain");
    let Ok(rd) = fs::read_dir(&cli_brain) else {
        return false;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(AGY_COEXIST_ACTIVITY_SECS))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for ent in rd.flatten() {
        let transcript = ent
            .path()
            .join(".system_generated")
            .join("logs")
            .join("transcript.jsonl");
        if fs::metadata(&transcript)
            .and_then(|m| m.modified())
            .is_ok_and(|t| t >= cutoff)
        {
            return true;
        }
    }
    false
}

/// T3 Code's provider cache for one instance: `~/.t3/caches/<instance>.json`.
/// Only its top-level `usageLimits` is ever parsed (see `providers::antigravity`).
pub fn t3_cache_path(home: &Path, instance_id: &str) -> PathBuf {
    let t3_home = std::env::var("T3CODE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(|s| expand_tilde(home, &s))
        .unwrap_or_else(|| home.join(".t3"));
    t3_home.join("caches").join(format!("{instance_id}.json"))
}

/// `~/.claude` -> ("claude:default", "Claude"); `~/.claude-work` -> ("claude:work", "work");
/// any other folder -> ("claude:dir:<name>", "<name>").
fn id_and_name(home: &Path, dir: &Path, kind: &str, base: &str, default_name: &str) -> (String, String) {
    if dir == home.join(base) || (kind == "codex" && dir == home.join(".config").join("codex")) {
        return (format!("{kind}:default"), default_name.to_string());
    }
    let file_name = dir.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if dir.parent() == Some(home) {
        if let Some(rest) = file_name
            .strip_prefix(base)
            .and_then(|r| r.strip_prefix(['-', '_', '.']))
            .filter(|r| !r.is_empty())
        {
            return (format!("{kind}:{}", rest.to_lowercase()), rest.to_string());
        }
    }
    let label = dir_label(dir);
    (format!("{kind}:dir:{}", label.to_lowercase()), label)
}

fn dir_label(dir: &Path) -> String {
    dir.file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.trim_start_matches('.').to_string())
        .filter(|n| !n.is_empty())
        .unwrap_or_else(|| dir.display().to_string())
}

/// `~/.claude-*` / `~/.claude_*` style siblings of a CLI's home folder.
fn sibling_dirs(home: &Path, base: &str) -> Vec<PathBuf> {
    let Ok(entries) = fs::read_dir(home) else {
        return Vec::new();
    };
    let mut out: Vec<PathBuf> = entries
        .flatten()
        .filter(|e| e.file_type().map(|t| t.is_dir()).unwrap_or(false))
        .filter(|e| {
            e.file_name()
                .to_str()
                .and_then(|n| n.strip_prefix(base))
                .is_some_and(|r| r.starts_with(['-', '_', '.']) && r.len() > 1)
        })
        .map(|e| e.path())
        .collect();
    out.sort();
    out
}

fn env_dir(var: &str) -> Option<PathBuf> {
    std::env::var(var)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
}

fn default_codex_auth(home: &Path) -> Option<PathBuf> {
    env_dir("CODEX_HOME")
        .map(|d| d.join("auth.json"))
        .into_iter()
        .chain([
            home.join(".config").join("codex").join("auth.json"),
            home.join(".codex").join("auth.json"),
        ])
        .find(|p| p.exists())
}

fn expand_tilde(home: &Path, raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home.to_path_buf();
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        return home.join(rest);
    }
    PathBuf::from(trimmed)
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    let result = hasher.finalize();
    result.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn t3_disabled_instances_only_explicit_false() {
        let json: Value = serde_json::json!({
            "providerInstances": {
                "antigravity_on": { "driver": "antigravity", "enabled": true },
                "antigravity_off": { "driver": "antigravity", "enabled": false },
                "antigravity_missing": { "driver": "antigravity" },
                "antigravity_weird": { "driver": "antigravity", "enabled": "false" },
                "claudeAgent": { "driver": "claudeAgent", "enabled": false }
            }
        });
        let off = t3_disabled_instance_ids_from(&json);
        let mut v: Vec<_> = off.into_iter().collect();
        v.sort();
        assert_eq!(v, vec!["antigravity_off".to_string(), "claudeAgent".to_string()]);
        assert!(t3_disabled_instance_ids_from(&serde_json::json!({})).is_empty());
        assert!(t3_disabled_instance_ids_from(&serde_json::json!({ "providerInstances": [] })).is_empty());
    }

    #[test]
    fn names_from_profile_dirs() {
        let home = PathBuf::from("/h");
        assert_eq!(
            id_and_name(&home, &home.join(".claude"), "claude", ".claude", "Claude"),
            ("claude:default".into(), "Claude".into())
        );
        assert_eq!(
            id_and_name(&home, &home.join(".claude-Work"), "claude", ".claude", "Claude"),
            ("claude:work".into(), "Work".into())
        );
        assert_eq!(
            id_and_name(&home, &PathBuf::from("/x/acct2"), "codex", ".codex", "Codex"),
            ("codex:dir:acct2".into(), "acct2".into())
        );
    }

    #[test]
    fn finds_profile_siblings_only() {
        let tmp = std::env::temp_dir().join(format!("dc-disc-{}", std::process::id()));
        for d in [".claude", ".claude-kai", ".claude_x", ".claudette", ".codex-b"] {
            fs::create_dir_all(tmp.join(d)).unwrap();
        }
        let names: Vec<String> = sibling_dirs(&tmp, ".claude")
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec![".claude-kai", ".claude_x"]);

        // empty/logged-out credentials file is ignored
        fs::write(tmp.join(".claude-kai").join(".credentials.json"), "{}").unwrap();
        let mut seen_empty = Seen::default();
        let mut acc_empty = Vec::new();
        add_claude(&tmp, &tmp.join(".claude-kai"), AccountOrigin::native_cli(), &mut seen_empty, &mut acc_empty);
        assert!(acc_empty.is_empty());

        // a profile dir with valid credentials is discovered with its own id
        fs::write(
            tmp.join(".claude-kai").join(".credentials.json"),
            r#"{"claudeAiOauth":{"accessToken":"tok"}}"#,
        )
        .unwrap();
        let mut seen = Seen::default();
        let mut acc = Vec::new();
        add_claude(&tmp, &tmp.join(".claude-kai"), AccountOrigin::native_cli(), &mut seen, &mut acc);
        add_claude(&tmp, &tmp.join(".claude-kai"), AccountOrigin::native_cli(), &mut seen, &mut acc); // dedupe
        assert_eq!(acc.len(), 1);
        assert_eq!(acc[0].id(), "claude:kai");
        assert_eq!(acc[0].origin().source_kind, SourceKind::NativeCli);
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn agy_coexists_when_active_or_explicitly_requested() {
        let tmp = std::env::temp_dir().join(format!("dc-agy-coexist-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        fs::create_dir_all(&tmp).unwrap();

        let cache_file = tmp.join("antigravity_ryan.json");
        let t3_ag = vec![DiscoveredAccount::Antigravity {
            id: "ag:antigravity_ryan".into(),
            name: "Ryan".into(),
            cache_path: cache_file.clone(),
            acp_dir: tmp.join("antigravity-acp"),
            origin: AccountOrigin::t3("antigravity_ryan"),
        }];

        // T3 has no fresh cache (current state after T3 PR #43026) -> auto-include standalone agy.
        assert!(should_include_agy(&t3_ag, &[], &tmp, None));
        assert!(!should_include_agy(&t3_ag, &[], &tmp, Some(false)));

        // Stale (> 24h) T3 cache -> still auto-include standalone agy.
        fs::write(
            &cache_file,
            serde_json::json!({
                "usageLimits": {
                    "checkedAt": "2026-11-23T01:31:50Z",
                    "windows": [{ "id": "gemini-weekly", "usedPercent": 10 }]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(should_include_agy(&t3_ag, &[], &tmp, None));

        // Fresh T3 cache present -> skip standalone agy unless explicitly requested or recently active.
        fs::write(
            &cache_file,
            serde_json::json!({
                "usageLimits": {
                    "checkedAt": chrono::Utc::now().to_rfc3339(),
                    "windows": [{ "id": "gemini-weekly", "usedPercent": 10 }]
                }
            })
            .to_string(),
        )
        .unwrap();
        assert!(!should_include_agy(&t3_ag, &[], &tmp, None));
        // Env override true/false takes precedence.
        assert!(should_include_agy(&t3_ag, &[], &tmp, Some(true)));
        assert!(!should_include_agy(&[], &[], &tmp, Some(false)));
        // No live T3 Antigravity -> always include standalone agy.
        assert!(should_include_agy(&[], &[], &tmp, None));
        // Explicit extra_dirs pointing to ~/.gemini/antigravity-cli -> coexist.
        assert!(should_include_agy(&t3_ag, &["~/.gemini/antigravity-cli".into()], &tmp, None));

        // Active standalone `agy` CLI transcript -> auto-coexist.
        let transcript_dir = tmp
            .join(".gemini")
            .join("antigravity-cli")
            .join("brain")
            .join("conv-1")
            .join(".system_generated")
            .join("logs");
        fs::create_dir_all(&transcript_dir).unwrap();
        fs::write(transcript_dir.join("transcript.jsonl"), "{}\n").unwrap();
        assert!(should_include_agy(&t3_ag, &[], &tmp, None));

        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn t3_secondary_codex_without_auth_json_is_not_swallowed_by_default() {
        let tmp = std::env::temp_dir().join(format!(
            "dc-t3-codex-unauth-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&tmp);
        let primary_codex = tmp.join(".codex");
        let anne_codex = tmp.join(".codex-anne");
        let t3_userdata = tmp.join(".t3").join("userdata");
        fs::create_dir_all(&primary_codex).unwrap();
        fs::create_dir_all(&anne_codex).unwrap();
        fs::create_dir_all(&t3_userdata).unwrap();
        fs::write(primary_codex.join("auth.json"), r#"{"tokens":{"access_token":"t"}}"#).unwrap();
        fs::write(
            t3_userdata.join("settings.json"),
            serde_json::json!({
                "providerInstances": {
                    "codex": { "driver": "codex", "displayName": "Kai", "enabled": true, "config": {} },
                    "codex_anne": {
                        "driver": "codex",
                        "displayName": "Anne",
                        "enabled": true,
                        "config": { "homePath": "~/.codex-anne" }
                    }
                }
            })
            .to_string(),
        )
        .unwrap();

        let mut seen = Seen::default();
        let mut accounts = Vec::new();
        // Temporarily override if T3CODE_HOME isn't set; if set, skip cleanly.
        if std::env::var_os("T3CODE_HOME").is_none() && std::env::var_os("CODEX_HOME").is_none() {
            discover_t3(&tmp, &mut seen, &mut accounts);
            let ids: Vec<&str> = accounts.iter().map(|a| a.id()).collect();
            assert!(ids.contains(&"codex:codex"), "primary missing: {ids:?}");
            assert!(!ids.contains(&"codex:codex_anne"), "unauthenticated Anne must not appear: {ids:?}");

            // Once Anne signs in with her own auth.json, she appears alongside Kai without colliding.
            fs::write(anne_codex.join("auth.json"), r#"{"tokens":{"access_token":"t-anne"}}"#).unwrap();
            let mut seen2 = Seen::default();
            let mut accounts2 = Vec::new();
            discover_t3(&tmp, &mut seen2, &mut accounts2);
            let ids2: Vec<&str> = accounts2.iter().map(|a| a.id()).collect();
            assert!(ids2.contains(&"codex:codex"), "primary missing after relogin: {ids2:?}");
            assert!(ids2.contains(&"codex:codex_anne"), "Anne missing after relogin: {ids2:?}");
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn t3_disabled_blocks_native_fallback_unless_enabled_sibling_shares_folder() {
        let tmp = std::env::temp_dir().join(format!("dc-t3-dis-{}", std::process::id()));
        let _ = fs::remove_dir_all(&tmp);
        let claude_dir = tmp.join(".claude");
        let shared_dir = tmp.join(".claude-shared");
        let t3_userdata = tmp.join(".t3").join("userdata");
        fs::create_dir_all(&claude_dir).unwrap();
        fs::create_dir_all(&shared_dir).unwrap();
        fs::create_dir_all(&t3_userdata).unwrap();
        fs::write(claude_dir.join(".credentials.json"), r#"{"claudeAiOauth":{"accessToken":"t1"}}"#).unwrap();
        fs::write(shared_dir.join(".credentials.json"), r#"{"claudeAiOauth":{"accessToken":"t2"}}"#).unwrap();
        fs::write(
            t3_userdata.join("settings.json"),
            serde_json::json!({
                "providerInstances": {
                    "claudeAgent": { "driver": "claudeAgent", "enabled": false, "config": {} },
                    "claude_off": { "driver": "claudeAgent", "enabled": false, "config": { "homePath": "~/.claude-shared" } },
                    "claude_on": { "driver": "claudeAgent", "enabled": true, "config": { "homePath": "~/.claude-shared" } },
                    "antigravity": { "driver": "antigravity", "enabled": false, "config": {} }
                }
            })
            .to_string(),
        )
        .unwrap();
        fs::create_dir_all(tmp.join(".t3").join("caches")).unwrap();
        fs::write(tmp.join(".t3").join("caches").join("antigravity.json"), r#"{}"#).unwrap();

        if std::env::var_os("T3CODE_HOME").is_none() {
            let mut seen = Seen::default();
            let mut accounts = Vec::new();
            discover_t3(&tmp, &mut seen, &mut accounts);
            add_claude(&tmp, &claude_dir, AccountOrigin::native_cli(), &mut seen, &mut accounts);
            add_claude(&tmp, &shared_dir, AccountOrigin::native_cli(), &mut seen, &mut accounts);
            let ids: Vec<&str> = accounts.iter().map(|a| a.id()).collect();
            assert_eq!(ids, vec!["claude:claude_on"]);
        }
        let _ = fs::remove_dir_all(&tmp);
    }

    #[test]
    fn t3_cache_path_is_per_instance_json() {
        let home = Path::new("/home/u");
        if std::env::var_os("T3CODE_HOME").is_none() {
            assert_eq!(
                t3_cache_path(home, "antigravity_ryan"),
                home.join(".t3").join("caches").join("antigravity_ryan.json")
            );
        }
    }
}
