//! OmniKit Desktop Cockpit — Read-only `snapshot.json` v2.1 consumer & allowlisted CLI gateway.
//!
//! Parity with `server/cockpit.mjs`:
//! 1. Never recomputes B2 logic; reads `~/.omnikit/cockpit/snapshot.json` as single source of truth.
//! 2. Enforces §5 W4: missing `contract_version` or `< "2.1"` -> `b2_ready: false` (never fabricates 0).
//! 3. Never touches T3 internal databases or OAuth tokens.
//! 4. Write / dispatch operations invoke allowlisted Python / T3 CLIs on local desktop only.
//! 5. Read CLI queries enforce single-flight coalescing, 5s negative caching, and mem search concurrency cap (2).

use crate::warroom::{safe_open_url, snapshot_path};
use serde::Serialize;
use serde_json::{json, Value};
use std::collections::VecDeque;
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime};
use tokio::io::AsyncWriteExt;
use tokio::sync::{Mutex as AsyncMutex, Semaphore};

const READ_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_millis(40);
const CLI_TIMEOUT: Duration = Duration::from_secs(20);
const POSITIVE_CACHE_TTL: Duration = Duration::from_secs(15);
const NEGATIVE_CACHE_TTL: Duration = Duration::from_secs(5);
const MEM_CACHE_MAX_ENTRIES: usize = 32;
const MEM_MAX_CONCURRENCY: usize = 2;
const PERIODIC_COLLECT_MAX_AGE: Duration = Duration::from_secs(90);

pub fn is_contract_at_least_21(version: Option<&str>) -> bool {
    let Some(raw) = version else { return false };
    let mut parts = raw.trim().split('.');
    let Some(maj) = parts.next().and_then(|x| x.parse::<u32>().ok()) else {
        return false;
    };
    let min_digits: String = parts
        .next()
        .unwrap_or("0")
        .chars()
        .take_while(|c| c.is_ascii_digit())
        .collect();
    let min = min_digits.parse::<u32>().unwrap_or(0);
    maj > 2 || (maj == 2 && min >= 1)
}

pub fn find_omnikit_root() -> Option<PathBuf> {
    let valid = |p: PathBuf| p.join("engine").join("cockpit").join("collector.py").is_file().then_some(p);
    if let Ok(env_root) = std::env::var("OMNIKIT_REPO_ROOT") {
        if let Some(p) = valid(PathBuf::from(env_root)) {
            return Some(p);
        }
    }
    let home = dirs::home_dir()?;
    let cfg_path = home.join(".omnikit").join("config.json");
    if let Ok(raw) = std::fs::read_to_string(&cfg_path) {
        if let Ok(cfg) = serde_json::from_str::<Value>(&raw) {
            if cfg.get("dev_link").and_then(Value::as_bool) == Some(true) {
                if let Some(repo) = cfg.get("repo").and_then(Value::as_str) {
                    if let Some(p) = valid(PathBuf::from(repo)) {
                        return Some(p);
                    }
                }
            }
        }
    }
    if let Some(p) = valid(home.join(".omnikit").join("current")) {
        return Some(p);
    }
    valid(home.join("Desktop").join("OmniKit"))
}

pub fn watchdog_marker_path() -> Option<PathBuf> {
    Some(dirs::home_dir()?.join(".omnikit").join("cockpit").join("watchdog-task.json"))
}

pub fn is_legacy_watchdog_installed() -> bool {
    watchdog_marker_path().is_some_and(|p| p.is_file())
}

/// Decorate raw `snapshot.json` without filling empty arrays or zeros (§5 W4).
pub fn build_cockpit_snapshot_view(
    doc: Option<&Value>,
    exists: bool,
    corrupted: bool,
    stale: bool,
    error: Option<String>,
) -> Value {
    let Some(obj) = doc.and_then(Value::as_object) else {
        return json!({
            "exists": exists,
            "corrupted": corrupted,
            "stale": stale,
            "schema_version": Value::Null,
            "contract_version": Value::Null,
            "b2_ready": false,
            "writer": Value::Null,
            "b2": Value::Null,
            "projects": [],
            "attention_queue": [],
            "running_threads": [],
            "sick_threads": [],
            "error": error,
        });
    };
    let mut out = obj.clone();
    let cv = obj.get("contract_version").and_then(Value::as_str).map(str::to_string);
    let has_b2 = obj.get("b2").is_some_and(Value::is_object);
    let b2_ready = is_contract_at_least_21(cv.as_deref()) && has_b2;
    out.insert("exists".into(), json!(true));
    out.insert("corrupted".into(), json!(false));
    out.insert("stale".into(), json!(stale));
    out.insert("contract_version".into(), cv.map_or(Value::Null, Value::String));
    out.insert("b2_ready".into(), json!(b2_ready));
    if !has_b2 {
        out.insert("b2".into(), Value::Null);
    }
    out.insert("error".into(), error.map_or(Value::Null, Value::String));
    Value::Object(out)
}

enum RawRead {
    Missing,
    Parsed(Value),
    Failed(String),
}

fn read_doc_with_retry(path: &Path) -> RawRead {
    let mut last_err = String::new();
    for attempt in 0..READ_ATTEMPTS {
        match std::fs::read_to_string(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return RawRead::Missing,
            Err(e) => last_err = e.to_string(),
            Ok(text) => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                Ok(v) if v.is_object() => return RawRead::Parsed(v),
                Ok(_) => last_err = "snapshot.json root is not an object".into(),
                Err(e) => last_err = e.to_string(),
            },
        }
        if attempt + 1 < READ_ATTEMPTS {
            std::thread::sleep(RETRY_DELAY);
        }
    }
    RawRead::Failed(last_err)
}

#[derive(Default)]
pub struct CockpitReaderState {
    last_good: Option<Value>,
    consecutive_failures: u32,
}

impl CockpitReaderState {
    pub fn load(&mut self, path: &Path) -> Value {
        match read_doc_with_retry(path) {
            RawRead::Missing => {
                self.last_good = None;
                self.consecutive_failures = 0;
                build_cockpit_snapshot_view(None, false, false, false, None)
            }
            RawRead::Parsed(doc) => {
                self.last_good = Some(doc.clone());
                self.consecutive_failures = 0;
                build_cockpit_snapshot_view(Some(&doc), true, false, false, None)
            }
            RawRead::Failed(err) => {
                self.consecutive_failures = self.consecutive_failures.saturating_add(1);
                let msg = format!("讀取 snapshot.json 失敗：{err}");
                if self.consecutive_failures >= 3 {
                    self.last_good = None;
                }
                match &self.last_good {
                    Some(prev) => build_cockpit_snapshot_view(Some(prev), true, false, true, Some(msg)),
                    None => build_cockpit_snapshot_view(None, true, true, false, Some(msg)),
                }
            }
        }
    }
}

fn reader_state() -> &'static Mutex<CockpitReaderState> {
    static STATE: OnceLock<Mutex<CockpitReaderState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(CockpitReaderState::default()))
}

pub fn probe_legacy_cockpit_port(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok()
}

pub fn read_patches_summary(root: Option<&Path>) -> Vec<Value> {
    let Some(r) = root else { return Vec::new() };
    let p = r.join("data").join("rules").join("patches.yaml");
    let Ok(raw) = std::fs::read_to_string(p) else { return Vec::new() };
    let mut items: Vec<serde_json::Map<String, Value>> = Vec::new();
    let mut cur: Option<serde_json::Map<String, Value>> = None;
    for full_line in raw.lines() {
        let line = full_line.split(" #").next().unwrap_or(full_line);
        let trimmed_start = line.trim_start();
        if let Some(rest) = trimmed_start.strip_prefix("- ") {
            if let Some(prev) = cur.take() {
                if !prev.is_empty() {
                    items.push(prev);
                }
            }
            let mut m = serde_json::Map::new();
            if let Some((k, v)) = rest.split_once(':') {
                let key = k.trim();
                let val = v.trim().trim_matches(|c| c == '"' || c == '\'');
                if !key.is_empty() && !val.is_empty() {
                    m.insert(key.to_string(), Value::String(val.to_string()));
                }
            }
            cur = Some(m);
        } else if line.starts_with(' ') || line.starts_with('\t') {
            if let (Some(ref mut m), Some((k, v))) = (&mut cur, trimmed_start.split_once(':')) {
                let key = k.trim();
                let val = v.trim().trim_matches(|c| c == '"' || c == '\'');
                if !key.is_empty() && !val.is_empty() && val != "|" && val != ">" {
                    m.insert(key.to_string(), Value::String(val.to_string()));
                }
            }
        }
    }
    if let Some(prev) = cur {
        if !prev.is_empty() {
            items.push(prev);
        }
    }
    items.into_iter().take(40).map(Value::Object).collect()
}

pub fn filter_cockpit_accounts_summary(view: &mut Value, disabled_instances: &std::collections::HashSet<String>) {
    if disabled_instances.is_empty() {
        return;
    }
    let Some(accounts) = view
        .pointer_mut("/b2/accounts_summary/accounts")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    accounts.retain(|row| {
        let prov = row
            .get("provider")
            .and_then(Value::as_str)
            .map(|s| s.trim().to_ascii_lowercase())
            .unwrap_or_default();
        if !matches!(prov.as_str(), "claude" | "codex" | "agy" | "antigravity" | "ag") {
            return true;
        }
        let inst = row
            .get("instance")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        !disabled_instances.contains(inst)
    });
}

pub fn load_cockpit_sync() -> Value {
    let mut base = match snapshot_path() {
        Some(path) => reader_state()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .load(&path),
        None => build_cockpit_snapshot_view(None, false, false, false, None),
    };
    filter_cockpit_accounts_summary(&mut base, &crate::discovery::t3_disabled_instance_ids());
    let root = find_omnikit_root();
    let patches = read_patches_summary(root.as_deref());
    let listening = probe_legacy_cockpit_port(3780);
    let watchdog_installed = is_legacy_watchdog_installed();
    if let Some(obj) = base.as_object_mut() {
        obj.insert("patches".into(), Value::Array(patches));
        obj.insert(
            "legacy_server".into(),
            json!({
                "port": 3780,
                "listening": listening,
                "watchdog_installed": watchdog_installed,
                "periodic_collector_active": true
            }),
        );
    }
    base
}

/// Background periodic snapshot collector when legacy `:3780` RuntimePoller is retired/stopped.
pub async fn maybe_collect_periodic() -> bool {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    let mutex = LOCK.get_or_init(|| AsyncMutex::new(()));
    let Ok(_guard) = mutex.try_lock() else {
        return false;
    };
    let should_run = tokio::task::spawn_blocking(|| {
        if probe_legacy_cockpit_port(3780) {
            return false;
        }
        let Some(p) = snapshot_path() else { return false };
        match std::fs::metadata(&p).and_then(|m| m.modified()) {
            Ok(mtime) => SystemTime::now()
                .duration_since(mtime)
                .map(|age| age >= PERIODIC_COLLECT_MAX_AGE)
                .unwrap_or(true),
            Err(_) => true,
        }
    })
    .await
    .unwrap_or(false);
    if !should_run {
        return false;
    }
    crate::warroom::run_collector().await.ok
}

fn is_valid_id(s: &str, max_len: usize) -> bool {
    !s.is_empty()
        && s.len() <= max_len
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
}

fn is_valid_branch(s: &str) -> bool {
    s.len() >= 2
        && s.len() <= 64
        && !s.contains("..")
        && s.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/'))
}

fn sanitize_branch(raw: &str, fallback_id: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | '/') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = cleaned.trim_matches('-');
    if is_valid_branch(cleaned) {
        return cleaned.to_string();
    }
    let base: String = fallback_id
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' { c } else { '-' })
        .collect();
    let base = base.trim_matches('-');
    let slug: String = base.chars().take(40).collect();
    format!("feat/{}", if slug.is_empty() { "task" } else { &slug })
}

/// 行程跑完後的判讀結果。非 0 結束碼時 `value` 仍帶回可解析的 stdout：
/// `doctor.py` 有任一 FAIL 就 exit 1，但 stdout 是完整的檢查列，丟掉它 Doctor 分頁就整頁失敗。
struct ProcOutput {
    exit_error: Option<String>,
    exit_code: Option<i32>,
    value: Value,
}

fn interpret_process_output(success: bool, code: Option<i32>, stdout: &str, stderr: &str) -> ProcOutput {
    let trimmed = stdout.trim();
    let exit_error = if success {
        None
    } else {
        let tail = stderr
            .trim()
            .lines()
            .last()
            .or_else(|| trimmed.lines().last())
            .unwrap_or("command failed");
        let short: String = tail.chars().take(240).collect();
        Some(format!("exit {}: {short}", code.unwrap_or(-1)))
    };
    let value = if trimmed.is_empty() {
        Value::Null
    } else {
        match serde_json::from_str::<Value>(trimmed) {
            Ok(v) => v,
            // 失敗時的非 JSON 輸出不當成資料，錯誤訊息已在 exit_error。
            Err(_) if success => Value::String(trimmed.to_string()),
            Err(_) => Value::Null,
        }
    };
    ProcOutput { exit_error, exit_code: code, value }
}

async fn run_process_json(
    bin: &Path,
    args: &[String],
    cwd: Option<&Path>,
    envs: &[(String, String)],
    stdin_text: Option<&str>,
    timeout: Duration,
) -> Result<Value, String> {
    let out = run_process_output(bin, args, cwd, envs, stdin_text, timeout).await?;
    match out.exit_error {
        Some(e) => Err(e),
        None => Ok(out.value),
    }
}

async fn run_process_output(
    bin: &Path,
    args: &[String],
    cwd: Option<&Path>,
    envs: &[(String, String)],
    stdin_text: Option<&str>,
    timeout: Duration,
) -> Result<ProcOutput, String> {
    let mut cmd = tokio::process::Command::new(bin);
    cmd.args(args)
        .stdin(if stdin_text.is_some() {
            std::process::Stdio::piped()
        } else {
            std::process::Stdio::null()
        })
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = cwd {
        cmd.current_dir(dir);
    }
    for (k, v) in envs {
        cmd.env(k, v);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| format!("{}: {e}", bin.display()))?;
    if let (Some(text), Some(mut stdin)) = (stdin_text, child.stdin.take()) {
        let _ = stdin.write_all(text.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let out = match tokio::time::timeout(timeout, child.wait_with_output()).await {
        Err(_) => return Err(format!("執行逾時（{} 秒）", timeout.as_secs())),
        Ok(Err(e)) => return Err(e.to_string()),
        Ok(Ok(o)) => o,
    };
    Ok(interpret_process_output(
        out.status.success(),
        out.status.code(),
        &String::from_utf8_lossy(&out.stdout),
        &String::from_utf8_lossy(&out.stderr),
    ))
}

fn doctor_failure(error: String) -> Value {
    json!({
        "ok": false,
        "error": error,
        "counts": { "ok": 0, "warn": 0, "fail": 0, "unknown": 0 },
        "rows": [],
        "startup_budget": [],
        "self_evolution": [],
        "rules_rows": []
    })
}

/// 把 `doctor.py --json` 的輸出整理成 Doctor 分頁要的資料；`ok` 只代表「沒有 FAIL」。
/// doctor.py 用結束碼 1 表示「有檢查列是 FAIL」：只有「結束碼 1 而且真的有 FAIL 列」才把非 0 當成檢查結果，
/// 其他非 0（當掉、被中斷、exit 1 卻沒有 FAIL 列）一律是執行失敗，不能顯示成健檢通過。
fn doctor_view(out: ProcOutput) -> Value {
    let ProcOutput { exit_error, exit_code, value } = out;
    let Value::Array(rows) = value else {
        return doctor_failure(exit_error.unwrap_or_else(|| "doctor.py 執行失敗".into()));
    };
    let (mut ok_c, mut warn_c, mut fail_c, mut unk_c) = (0usize, 0usize, 0usize, 0usize);
    let mut startup_budget = Vec::new();
    let mut self_evolution = Vec::new();
    let mut rules_rows = Vec::new();
    for r in &rows {
        match r.get("status").and_then(Value::as_str) {
            Some("ok") => ok_c += 1,
            Some("warn") => warn_c += 1,
            Some("fail") => fail_c += 1,
            _ => unk_c += 1,
        }
        match r.get("area").and_then(Value::as_str) {
            Some("開局預算審計") => startup_budget.push(r.clone()),
            Some("自我迭代") => self_evolution.push(r.clone()),
            Some("規則" | "專案規則" | "記憶核心") => rules_rows.push(r.clone()),
            _ => {}
        }
    }
    if let Some(err) = exit_error {
        if exit_code != Some(1) || fail_c == 0 {
            return doctor_failure(err);
        }
    }
    json!({
        "ok": fail_c == 0,
        "error": Value::Null,
        "counts": { "ok": ok_c, "warn": warn_c, "fail": fail_c, "unknown": unk_c },
        "rows": rows,
        "startup_budget": startup_budget,
        "self_evolution": self_evolution,
        "rules_rows": rules_rows
    })
}

#[derive(Clone)]
struct CacheSlot {
    expires_at: Instant,
    value: Value,
}

#[derive(Default)]
struct TimedCache {
    doctor: Option<CacheSlot>,
    workbench: Option<CacheSlot>,
    dispatch_stats: Option<CacheSlot>,
    mem_entries: VecDeque<(String, CacheSlot)>,
}

impl TimedCache {
    fn get_slot(slot: &Option<CacheSlot>) -> Option<Value> {
        slot.as_ref()
            .filter(|s| Instant::now() < s.expires_at)
            .map(|s| s.value.clone())
    }

    fn make_slot(val: Value) -> CacheSlot {
        // 「跑成功」才用正向效期。Doctor 有 FAIL 時 ok 是 false，但檢查列是完整結果（error 為 null），
        // 不能當成失敗每 5 秒重跑一次十幾秒的健檢。
        let ok = val.get("ok").and_then(Value::as_bool).unwrap_or(false);
        let ran = ok || (val.get("error").is_some_and(Value::is_null) && val.get("rows").is_some_and(Value::is_array));
        let ttl = if ran { POSITIVE_CACHE_TTL } else { NEGATIVE_CACHE_TTL };
        CacheSlot {
            expires_at: Instant::now() + ttl,
            value: val,
        }
    }

    fn get_mem(&self, key: &str) -> Option<Value> {
        let now = Instant::now();
        self.mem_entries
            .iter()
            .find(|(k, s)| k == key && now < s.expires_at)
            .map(|(_, s)| s.value.clone())
    }

    fn put_mem(&mut self, key: String, val: Value) {
        self.mem_entries.retain(|(k, _)| k != &key);
        while self.mem_entries.len() >= MEM_CACHE_MAX_ENTRIES {
            self.mem_entries.pop_front();
        }
        self.mem_entries.push_back((key, Self::make_slot(val)));
    }
}

fn cli_cache() -> &'static Mutex<TimedCache> {
    static CACHE: OnceLock<Mutex<TimedCache>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(TimedCache::default()))
}

fn doctor_flight() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn workbench_flight() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn dispatch_flight() -> &'static AsyncMutex<()> {
    static LOCK: OnceLock<AsyncMutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| AsyncMutex::new(()))
}

fn mem_semaphore() -> &'static Semaphore {
    static SEM: OnceLock<Semaphore> = OnceLock::new();
    SEM.get_or_init(|| Semaphore::new(MEM_MAX_CONCURRENCY))
}

pub async fn get_doctor(force: bool) -> Value {
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.doctor) {
                return v;
            }
        }
    }
    let _flight = doctor_flight().lock().await;
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.doctor) {
                return v;
            }
        }
    }

    let out = match find_omnikit_root() {
        None => doctor_failure("找不到 OmniKit 倉庫目錄".into()),
        Some(root) => {
            let script = root.join("engine").join("scripts").join("doctor.py");
            let args = vec![
                "run".into(),
                script.display().to_string(),
                "--no-lists".into(),
                "--json".into(),
            ];
            match run_process_output(Path::new("uv"), &args, Some(&root), &[], None, Duration::from_secs(25)).await {
                Ok(out) => doctor_view(out),
                Err(e) => doctor_failure(e),
            }
        }
    };

    if let Ok(mut g) = cli_cache().lock() {
        g.doctor = Some(TimedCache::make_slot(out.clone()));
    }
    out
}

pub async fn fix_doctor() -> Value {
    let Some(root) = find_omnikit_root() else {
        return json!({ "ok": false, "error": "找不到 OmniKit 倉庫目錄" });
    };
    let script = root.join("engine").join("scripts").join("sync.py");
    let args = vec!["run".into(), script.display().to_string(), "sync".into()];
    let sync_res = run_process_json(Path::new("uv"), &args, Some(&root), &[], None, Duration::from_secs(25)).await;
    if let Ok(mut g) = cli_cache().lock() {
        g.workbench = None;
        g.doctor = None;
    }
    let doctor = get_doctor(true).await;
    let doc_ok = doctor.get("ok").and_then(Value::as_bool).unwrap_or(false);
    match sync_res {
        Ok(_) => json!({
            "ok": doc_ok,
            "sync_ok": true,
            "message": "已完成跨三家規則、Skills 與橋接對帳同步",
            "doctor": doctor
        }),
        Err(err) => json!({
            "ok": false,
            "sync_ok": false,
            "message": err,
            "doctor": doctor
        }),
    }
}

pub async fn get_workbench(force: bool) -> Value {
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.workbench) {
                return v;
            }
        }
    }
    let _flight = workbench_flight().lock().await;
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.workbench) {
                return v;
            }
        }
    }

    let out = match find_omnikit_root() {
        None => json!({ "ok": false, "error": "找不到 OmniKit 倉庫目錄" }),
        Some(root) => {
            let script = root.join("engine").join("scripts").join("kit.py");
            let args = vec!["run".into(), script.display().to_string(), "show".into(), "--json".into()];
            match run_process_json(Path::new("uv"), &args, Some(&root), &[], None, CLI_TIMEOUT).await {
                Ok(Value::Object(mut m)) => {
                    m.insert("ok".into(), json!(true));
                    Value::Object(m)
                }
                Ok(_) => json!({ "ok": false, "error": "kit.py 回傳格式非物件" }),
                Err(e) => json!({ "ok": false, "error": e }),
            }
        }
    };

    if let Ok(mut g) = cli_cache().lock() {
        g.workbench = Some(TimedCache::make_slot(out.clone()));
    }
    out
}

pub async fn get_dispatch_stats(force: bool) -> Value {
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.dispatch_stats) {
                return v;
            }
        }
    }
    let _flight = dispatch_flight().lock().await;
    if !force {
        if let Ok(g) = cli_cache().lock() {
            if let Some(v) = TimedCache::get_slot(&g.dispatch_stats) {
                return v;
            }
        }
    }

    let out = match find_omnikit_root() {
        None => json!({ "ok": false, "error": "找不到 OmniKit 倉庫目錄", "stats": Value::Null, "due_cards": [], "pending_cards": [] }),
        Some(root) => {
            let d_script = root.join("engine").join("scripts").join("dispatch.py").display().to_string();
            let p_script = root.join("engine").join("scripts").join("dispositions.py").display().to_string();
            let stats_args = vec!["run".into(), d_script, "stats".into(), "--json".into()];
            let due_args = vec!["run".into(), "--with".into(), "pyyaml".into(), p_script.clone(), "due".into(), "--json".into()];
            let pend_args = vec!["run".into(), "--with".into(), "pyyaml".into(), p_script, "pending".into(), "--json".into()];
            let (stats_res, due_res, pend_res) = tokio::join!(
                run_process_json(Path::new("uv"), &stats_args, Some(&root), &[], None, CLI_TIMEOUT),
                run_process_json(Path::new("uv"), &due_args, Some(&root), &[], None, CLI_TIMEOUT),
                run_process_json(Path::new("uv"), &pend_args, Some(&root), &[], None, CLI_TIMEOUT),
            );
            let extract_arr = |r: Result<Value, String>| -> Vec<Value> {
                match r {
                    Ok(Value::Array(a)) => a,
                    Ok(Value::Object(mut m)) => m.remove("items").and_then(|v| v.as_array().cloned()).unwrap_or_default(),
                    _ => Vec::new(),
                }
            };
            match stats_res {
                Ok(stats @ Value::Object(_)) => json!({
                    "ok": true,
                    "error": Value::Null,
                    "stats": stats,
                    "due_cards": extract_arr(due_res),
                    "pending_cards": extract_arr(pend_res)
                }),
                Ok(_) => json!({ "ok": false, "error": "dispatch.py 回傳格式異常", "stats": Value::Null, "due_cards": [], "pending_cards": [] }),
                Err(e) => json!({ "ok": false, "error": e, "stats": Value::Null, "due_cards": [], "pending_cards": [] }),
            }
        }
    };

    if let Ok(mut g) = cli_cache().lock() {
        g.dispatch_stats = Some(TimedCache::make_slot(out.clone()));
    }
    out
}

pub async fn search_mem(project_id: Option<String>, query: Option<String>) -> Value {
    let Some(root) = find_omnikit_root() else {
        return json!({ "ok": false, "error": "找不到 OmniKit 倉庫目錄", "items": [] });
    };
    let clean_pid = project_id.unwrap_or_default().trim().to_string();
    if !clean_pid.is_empty() && !is_valid_id(&clean_pid, 64) {
        return json!({ "ok": false, "error": "無效的 project_id", "items": [] });
    }
    let clean_q: String = query
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(120)
        .collect();
    let target_pid = if clean_pid.is_empty() { "OmniKit".to_string() } else { clean_pid.clone() };
    let cache_key = format!("{}\0{}", if clean_pid.is_empty() { "*" } else { &target_pid }, clean_q);

    if let Ok(g) = cli_cache().lock() {
        if let Some(hit) = g.get_mem(&cache_key) {
            return hit;
        }
    }

    let Ok(_permit) = mem_semaphore().try_acquire() else {
        return json!({ "ok": false, "error": "記憶檢索忙碌中，請稍候再試", "items": [] });
    };

    if let Ok(g) = cli_cache().lock() {
        if let Some(hit) = g.get_mem(&cache_key) {
            return hit;
        }
    }

    let script = root.join("engine").join("scripts").join("mem.py").display().to_string();
    let out = if clean_q.is_empty() {
        let hot_args = vec!["run".into(), script, "hot".into(), "--project".into(), target_pid];
        match run_process_json(Path::new("uv"), &hot_args, Some(&root), &[], None, CLI_TIMEOUT).await {
            Ok(data) => {
                let text = data.as_str().unwrap_or_default().to_string();
                json!({ "ok": true, "error": Value::Null, "hot": text, "items": [] })
            }
            Err(e) => json!({ "ok": false, "error": e, "hot": "", "items": [] }),
        }
    } else {
        let mut args = vec![
            "run".into(),
            script,
            "search".into(),
            clean_q,
            "--project".into(),
            target_pid,
        ];
        if clean_pid.is_empty() {
            args.push("--cross-project".into());
        }
        args.push("--json".into());
        match run_process_json(Path::new("uv"), &args, Some(&root), &[], None, CLI_TIMEOUT).await {
            Ok(data) => {
                let items = if let Some(a) = data.as_array() {
                    a.clone()
                } else if let Some(obj) = data.as_object() {
                    obj.get("results")
                        .or_else(|| obj.get("decisions"))
                        .or_else(|| obj.get("items"))
                        .and_then(Value::as_array)
                        .cloned()
                        .unwrap_or_default()
                } else {
                    Vec::new()
                };
                json!({ "ok": true, "error": Value::Null, "raw": data, "items": items })
            }
            Err(e) => json!({ "ok": false, "error": e, "items": [] }),
        }
    };

    if let Ok(mut g) = cli_cache().lock() {
        g.put_mem(cache_key, out.clone());
    }
    out
}

struct T3Launcher {
    exe: PathBuf,
    prefix_args: Vec<String>,
    envs: Vec<(String, String)>,
}

fn resolve_t3_launcher() -> T3Launcher {
    let home = dirs::home_dir().unwrap_or_default();
    let cmd_path = std::env::var("T3CODE_CLI_PATH")
        .ok()
        .map(PathBuf::from)
        .filter(|p| p.is_file())
        .unwrap_or_else(|| home.join(".t3").join("bin").join("t3.cmd"));

    #[cfg(windows)]
    if cmd_path.is_file() {
        if let Ok(content) = std::fs::read_to_string(&cmd_path) {
            // Match `"<exe>" "<entry/bin.mjs>" %*`
            let quoted: Vec<&str> = content.split('"').collect();
            if quoted.len() >= 4 {
                let exe = PathBuf::from(quoted[1]);
                let entry = quoted[3];
                let entry_lower = entry.to_ascii_lowercase();
                let check_path = if let Some(idx) = entry_lower.find(".asar") {
                    PathBuf::from(&entry[..idx + 5])
                } else {
                    PathBuf::from(entry)
                };
                if exe.is_file() && entry_lower.ends_with("bin.mjs") && check_path.exists() {
                    let t3_home = std::env::var("T3CODE_HOME")
                        .unwrap_or_else(|_| home.join(".t3").display().to_string());
                    return T3Launcher {
                        exe,
                        prefix_args: vec![entry.to_string()],
                        envs: vec![
                            ("T3CODE_CLI_PATH".into(), cmd_path.display().to_string()),
                            ("T3CODE_HOME".into(), t3_home),
                            ("ELECTRON_RUN_AS_NODE".into(), "1".into()),
                            ("T3CODE_DESKTOP_CLI_LAUNCHER".into(), "1".into()),
                        ],
                    };
                }
            }
        }
    }

    T3Launcher {
        exe: PathBuf::from(if cfg!(windows) { "t3.cmd" } else { "t3" }),
        prefix_args: Vec::new(),
        envs: Vec::new(),
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeLaunchResult {
    pub ok: bool,
    pub error: Option<String>,
    pub branch: String,
    pub thread_id: Option<String>,
    pub open_url: Option<String>,
}

pub async fn launch_worktree(
    project_id: String,
    spec_id: Option<String>,
    next_ac: Option<String>,
    branch: Option<String>,
    prompt: Option<String>,
    base_ref: Option<String>,
) -> Result<WorktreeLaunchResult, String> {
    let clean_pid = project_id.trim();
    if !is_valid_id(clean_pid, 64) {
        return Err("無效的專案代號".into());
    }
    let snap = tokio::task::spawn_blocking(load_cockpit_sync)
        .await
        .map_err(|e| e.to_string())?;
    let proj = snap
        .get("projects")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find(|p| {
                p.get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.eq_ignore_ascii_case(clean_pid))
            })
        })
        .ok_or_else(|| format!("快照中找不到已登記專案：{clean_pid}"))?;

    let proj_name = proj
        .get("name")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or(clean_pid);
    let local_ok = proj.get("local_available").and_then(Value::as_bool).unwrap_or(false);
    let proj_path = proj
        .get("path")
        .and_then(Value::as_str)
        .map(PathBuf::from)
        .filter(|p| local_ok && p.is_dir())
        .ok_or_else(|| format!("專案 {proj_name} 在此電腦無可用本地目錄"))?;

    let clean_spec: String = spec_id
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    let clean_ac: String = next_ac
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(80)
        .collect();
    let clean_base = base_ref
        .as_deref()
        .map(str::trim)
        .filter(|s| is_valid_branch(s))
        .unwrap_or("origin/main")
        .to_string();
    let branch_name = sanitize_branch(
        branch.as_deref().unwrap_or(""),
        if clean_spec.is_empty() { clean_pid } else { &clean_spec },
    );

    let default_prompt = if !clean_spec.is_empty() {
        let ac_note = if clean_ac.is_empty() {
            String::new()
        } else {
            format!("（優先處理下一驗收項 {clean_ac}）")
        };
        format!("請先讀取專案 NOW.md 與規格檔 {clean_spec}{ac_note}，於本獨立 git worktree 完成實作、跑過確定性測試閘門並回報可重查證據。")
    } else {
        format!("請先讀取 {proj_name} 的 NOW.md 與 AGENTS.md，於本獨立 git worktree 推進目前待辦任務並附驗證證據。")
    };
    let custom_prompt: String = prompt
        .unwrap_or_default()
        .chars()
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect::<String>()
        .trim()
        .chars()
        .take(4000)
        .collect();
    let final_prompt = if custom_prompt.is_empty() {
        default_prompt
    } else {
        custom_prompt
    };
    let title: String = if !clean_spec.is_empty() {
        let ac_suffix = if clean_ac.is_empty() {
            String::new()
        } else {
            format!(" ({clean_ac})")
        };
        format!("{proj_name}｜落地 {clean_spec}{ac_suffix}")
    } else {
        format!("{proj_name}｜指揮中心派工")
    }
    .chars()
    .take(100)
    .collect();

    let launcher = resolve_t3_launcher();
    let mut args = launcher.prefix_args.clone();
    args.extend([
        "thread".into(),
        "start".into(),
        proj_path.display().to_string(),
        "-".into(),
        "--title".into(),
        title,
        "--worktree".into(),
        clean_base,
        "--branch".into(),
        branch_name.clone(),
        "--json".into(),
    ]);

    match run_process_json(
        &launcher.exe,
        &args,
        Some(&proj_path),
        &launcher.envs,
        Some(&final_prompt),
        CLI_TIMEOUT,
    )
    .await
    {
        Ok(payload) => {
            let thread_id = payload
                .get("threadId")
                .or_else(|| payload.get("id"))
                .or_else(|| payload.get("thread").and_then(|t| t.get("id")))
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| payload.as_str().and_then(|s| s.lines().next()).map(|s| s.trim().to_string()))
                .filter(|s| !s.is_empty());
            let raw_link = payload
                .get("link")
                .or_else(|| payload.get("url"))
                .or_else(|| payload.get("openUrl"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let candidate = raw_link.or_else(|| thread_id.as_ref().map(|id| format!("t3://thread/{id}")));
            Ok(WorktreeLaunchResult {
                ok: true,
                error: None,
                branch: branch_name,
                thread_id,
                open_url: candidate.as_deref().and_then(safe_open_url),
            })
        }
        Err(err) => Ok(WorktreeLaunchResult {
            ok: false,
            error: Some(err),
            branch: branch_name,
            thread_id: None,
            open_url: None,
        }),
    }
}

/// Full retirement of legacy `:3780` cockpit server:
/// 1. Uninstalls Startup shortcut + `\OmniKit Cockpit Watchdog` scheduled task (`cockpit.py autostart --uninstall`).
/// 2. Stops `:3780` HTTP server if listening (`cockpit.py stop`).
/// 3. Runs an immediate `collector.py --write-snapshot` handoff so snapshot freshness continues without gap.
pub async fn retire_legacy_server() -> Value {
    let Some(root) = find_omnikit_root() else {
        let listening = probe_legacy_cockpit_port(3780);
        return json!({
            "ok": false,
            "stopped": !listening,
            "listening": listening,
            "watchdog_removed": false,
            "collector_ok": false,
            "message": "找不到 OmniKit scripts/cockpit.py"
        });
    };
    let script = root.join("scripts").join("cockpit.py");
    if !script.is_file() {
        let listening = probe_legacy_cockpit_port(3780);
        return json!({
            "ok": false,
            "stopped": !listening,
            "listening": listening,
            "watchdog_removed": false,
            "collector_ok": false,
            "message": "找不到 scripts/cockpit.py"
        });
    }

    // Step 1: Uninstall Startup shortcut + Watchdog scheduled task
    let uninst_args = vec![
        "run".into(),
        script.display().to_string(),
        "autostart".into(),
        "--uninstall".into(),
    ];
    let uninst_res = run_process_json(
        Path::new("uv"),
        &uninst_args,
        Some(&root),
        &[],
        None,
        Duration::from_secs(20),
    )
    .await;
    let wd_still = uninst_res
        .as_ref()
        .ok()
        .and_then(|v| v.get("watchdog"))
        .is_some_and(|w| {
            w.get("managed").and_then(Value::as_bool) == Some(true)
                && w.get("installed").and_then(Value::as_bool) == Some(true)
        })
        || is_legacy_watchdog_installed();
    let watchdog_removed = uninst_res.is_ok() && !wd_still;

    // Step 2: Stop `:3780` if currently listening
    let before = probe_legacy_cockpit_port(3780);
    let mut stop_err: Option<String> = None;
    if before {
        let stop_args = vec!["run".into(), script.display().to_string(), "stop".into()];
        if let Err(e) = run_process_json(Path::new("uv"), &stop_args, Some(&root), &[], None, Duration::from_secs(15)).await {
            stop_err = Some(e);
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    let after = probe_legacy_cockpit_port(3780);
    let stopped = !after;

    // Step 3: Immediate collector handoff run
    let col_res = crate::warroom::run_collector().await;
    let collector_ok = col_res.ok;

    let all_ok = watchdog_removed && stopped && collector_ok;
    let mut reasons = Vec::new();
    if !watchdog_removed {
        reasons.push(uninst_res.err().unwrap_or_else(|| "看門狗排程尚未移除".into()));
    }
    if !stopped {
        reasons.push(stop_err.unwrap_or_else(|| "舊 :3780 伺服器仍在監聽".into()));
    }
    if !collector_ok {
        reasons.push(col_res.message);
    }

    json!({
        "ok": all_ok,
        "stopped": stopped,
        "listening": after,
        "watchdog_removed": watchdog_removed,
        "watchdog_installed": !watchdog_removed,
        "collector_ok": collector_ok,
        "message": if all_ok {
            "已卸載舊看門狗排程、停止 :3780 伺服器，並由本指揮中心接管定期快照採集".to_string()
        } else {
            format!("退役未完全收斂：{}", reasons.join("；"))
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn w4_contract_guard_never_fabricates_b2_or_zero_counts() {
        assert!(!is_contract_at_least_21(None));
        assert!(!is_contract_at_least_21(Some("")));
        assert!(!is_contract_at_least_21(Some("2.0")));
        assert!(is_contract_at_least_21(Some("2.1")));
        assert!(is_contract_at_least_21(Some("2.2")));
        assert!(is_contract_at_least_21(Some("3.0")));

        // Downgraded v2.0 snapshot: b2_ready MUST be false and b2 MUST be null (never empty arrays/0)
        let downgraded = json!({
            "schema_version": 2,
            "contract_version": "2.0",
            "projects": [{ "id": "OmniKit", "name": "OmniKit" }]
        });
        let v = build_cockpit_snapshot_view(Some(&downgraded), true, false, false, None);
        assert_eq!(v["exists"], true);
        assert_eq!(v["contract_version"], "2.0");
        assert_eq!(v["b2_ready"], false);
        assert!(v["b2"].is_null());

        // Valid v2.1 snapshot with b2 object -> b2_ready: true
        let valid = json!({
            "schema_version": 2,
            "contract_version": "2.1",
            "b2": { "generated_at": "2026-12-02T12:00:00Z", "projects": {} }
        });
        let v_ok = build_cockpit_snapshot_view(Some(&valid), true, false, false, None);
        assert_eq!(v_ok["b2_ready"], true);
        assert!(v_ok["b2"].is_object());
    }

    #[test]
    fn branch_sanitization_blocks_traversal_and_falls_back_cleanly() {
        assert_eq!(sanitize_branch("feat/wave3-b", "S-1"), "feat/wave3-b");
        assert_eq!(sanitize_branch("../evil", "S-2026-12-02-x"), "feat/s-2026-12-02-x");
        assert_eq!(sanitize_branch("", "OmniKit"), "feat/omnikit");
    }

    #[test]
    fn timed_cache_stores_both_positive_and_negative_entries_and_caps_mem_entries() {
        let mut cache = TimedCache::default();
        let neg = TimedCache::make_slot(json!({ "ok": false, "error": "timeout" }));
        cache.workbench = Some(neg);
        assert_eq!(TimedCache::get_slot(&cache.workbench).unwrap()["ok"], false);

        for i in 0..(MEM_CACHE_MAX_ENTRIES + 5) {
            cache.put_mem(format!("OmniKit\0q-{i}"), json!({ "ok": true, "items": [i] }));
        }
        assert_eq!(cache.mem_entries.len(), MEM_CACHE_MAX_ENTRIES);
        assert!(cache.get_mem("OmniKit\0q-0").is_none());
        assert!(cache.get_mem(&format!("OmniKit\0q-{}", MEM_CACHE_MAX_ENTRIES + 4)).is_some());
    }

    // 2026-12-09 正式環境實測：doctor.py 113 列、1 列 FAIL、exit 1，Doctor 分頁只顯示「exit 1: ]」。
    #[test]
    fn doctor_rows_are_shown_even_when_doctor_exits_nonzero() {
        let stdout = r#"[
  {"area": "規則", "name": "baseline", "status": "ok"},
  {"area": "開局預算審計", "name": "budget", "status": "warn"},
  {"area": "自我迭代", "name": "loop", "status": "fail"},
  {"area": "其他", "name": "mystery"}
]"#;
        let view = doctor_view(interpret_process_output(false, Some(1), stdout, ""));
        assert_eq!(view["ok"], false);
        assert!(view["error"].is_null());
        assert_eq!(view["rows"].as_array().unwrap().len(), 4);
        assert_eq!(view["counts"], json!({ "ok": 1, "warn": 1, "fail": 1, "unknown": 1 }));
        assert_eq!(view["rules_rows"].as_array().unwrap().len(), 1);
        assert_eq!(view["startup_budget"].as_array().unwrap().len(), 1);
        assert_eq!(view["self_evolution"].as_array().unwrap().len(), 1);

        // 有 FAIL 的完整結果是「跑成功」：用正向效期，不能每 5 秒重跑一次健檢。
        let slot = TimedCache::make_slot(view);
        assert!(slot.expires_at > Instant::now() + NEGATIVE_CACHE_TTL + Duration::from_secs(1));
    }

    #[test]
    fn doctor_without_rows_reports_the_exit_error_and_uses_the_short_ttl() {
        let crashed = doctor_view(interpret_process_output(false, Some(2), "", "Traceback\nValueError: boom"));
        assert_eq!(crashed["ok"], false);
        assert_eq!(crashed["error"], "exit 2: ValueError: boom");
        assert!(crashed["rows"].as_array().unwrap().is_empty());
        let slot = TimedCache::make_slot(crashed);
        assert!(slot.expires_at <= Instant::now() + NEGATIVE_CACHE_TTL);

        // 結束碼 0 但輸出不是陣列：不是檢查結果，照舊回報失敗。
        let odd = doctor_view(interpret_process_output(true, Some(0), "{\"note\": 1}", ""));
        assert_eq!(odd["error"], "doctor.py 執行失敗");
    }

    // PR #18 審查 R1：非 0 結束但沒有 FAIL 列（當掉時剛好印出 [] 或只有 ok 列）不能顯示成健檢通過。
    #[test]
    fn doctor_only_trusts_exit_1_with_a_fail_row() {
        let ok_row = r#"{"area": "規則", "name": "a", "status": "ok"}"#;
        let fail_row = r#"{"area": "規則", "name": "b", "status": "fail"}"#;
        let cases: [(Option<i32>, String, bool); 7] = [
            (Some(2), "[]".into(), false),
            (Some(2), format!("[{ok_row}]"), false),
            (Some(2), format!("[{ok_row}, {fail_row}]"), false),
            (Some(1), "[]".into(), false),
            (Some(1), format!("[{ok_row}]"), false),
            (Some(1), format!("[{ok_row}, {fail_row}]"), true),
            (None, format!("[{fail_row}]"), false),
        ];
        for (code, stdout, shown) in cases {
            let view = doctor_view(interpret_process_output(false, code, &stdout, "fatal crash"));
            let label = format!("exit {code:?} / {stdout}");
            assert_eq!(view["ok"], false, "{label}");
            assert_eq!(view["error"].is_null(), shown, "{label}");
            assert_eq!(!view["rows"].as_array().unwrap().is_empty(), shown, "{label}");
            if !shown {
                assert!(view["error"].as_str().unwrap().ends_with("fatal crash"), "{label}");
                // 執行失敗走短效期，很快會重試
                assert!(TimedCache::make_slot(view).expires_at <= Instant::now() + NEGATIVE_CACHE_TTL, "{label}");
            }
        }
        // 結束碼 0：照常，沒有 FAIL 就是 ok
        let clean = doctor_view(interpret_process_output(true, Some(0), &format!("[{ok_row}]"), ""));
        assert_eq!(clean["ok"], true);
        assert!(clean["error"].is_null());
    }

    #[test]
    fn nonzero_exit_still_fails_every_other_command() {
        // run_process_json 的對外行為不變：非 0 一律是錯誤，訊息取 stderr 最後一行，沒有才取 stdout。
        let out = interpret_process_output(false, Some(3), "[1, 2]", "warn\nfatal: nope");
        assert_eq!(out.exit_error.as_deref(), Some("exit 3: fatal: nope"));
        let out = interpret_process_output(false, None, "last line", "");
        assert_eq!(out.exit_error.as_deref(), Some("exit -1: last line"));
        assert!(out.value.is_null());

        let ok = interpret_process_output(true, Some(0), "  plain text \n", "noise");
        assert!(ok.exit_error.is_none());
        assert_eq!(ok.value, "plain text");
        assert!(interpret_process_output(true, Some(0), "   ", "").value.is_null());
    }
}
