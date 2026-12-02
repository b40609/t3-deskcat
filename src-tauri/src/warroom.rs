//! OmniKit parallel "War Room" card, fed by the file contract
//! `~/.omnikit/cockpit/snapshot.json` (no HTTP server involved).
//!
//! - Missing file -> `present: false`; the panel hides the card entirely, so DeskCat users
//!   without OmniKit see exactly the old UI.
//! - Windows sharing violations / half-written files are retried up to 3 times (40 ms
//!   apart); if every attempt fails the last good view is returned with `stale: true`
//!   instead of an error that would blank the card.
//! - `schema_version > 2` -> `unsupported_schema: true` (gentle "update DeskCat" hint).
//! - v2 files carry `attention_queue` / `running_threads` / `sick_threads`; v1 files only
//!   have `projects[]`, which is mapped from each project's `lane`.
//! - `open_url` is kept only for an allowlist of safe schemes/hosts.

use serde::Serialize;
use serde_json::Value;
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

pub const SUPPORTED_SCHEMA: i64 = 2;
const READ_ATTEMPTS: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_millis(40);
pub const COLLECTOR_TIMEOUT: Duration = Duration::from_secs(15);
pub const POLL_SECS: u64 = 30;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct WarRoomItem {
    pub kind: String,
    pub project_id: String,
    pub project_name: String,
    pub thread_id: String,
    pub title: String,
    pub is_mainline: bool,
    pub status_tag: String,
    pub reason: String,
    pub provider_instance_id: String,
    pub model: String,
    pub updated_at: String,
    pub open_url: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct RefreshResult {
    pub ok: bool,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct PendingSpecItem {
    pub project_id: String,
    pub project_name: String,
    pub spec_id: String,
    pub path: String,
    pub passed: i64,
    pub total: i64,
    pub pct: i64,
    pub next_ac: Option<String>,
    pub local_available: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Default)]
pub struct WarRoomView {
    pub present: bool,
    pub stale: bool,
    pub unsupported_schema: bool,
    pub schema_version: i64,
    pub contract_version: Option<String>,
    pub b2_ready: bool,
    pub generated_at: Option<String>,
    pub attention: Vec<WarRoomItem>,
    pub running: Vec<WarRoomItem>,
    pub pending_specs: Vec<PendingSpecItem>,
    pub sick_count: usize,
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub refresh: Option<RefreshResult>,
}

pub fn snapshot_path() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".omnikit").join("cockpit").join("snapshot.json"))
}

/// Only `https://`, loopback `http://127.0.0.1` / `http://localhost`, `t3://` and
/// `t3-thread://` links survive; everything else (javascript:, file:, look-alike hosts,
/// whitespace/control characters) becomes `None`.
pub fn safe_open_url(raw: &str) -> Option<String> {
    let url = raw.trim();
    if url.is_empty() || url.len() > 2048 || url.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    let ok = if let Some(rest) = lower.strip_prefix("https://") {
        !rest.is_empty() && !rest.starts_with('/')
    } else if let Some(rest) = lower.strip_prefix("t3-thread://").or_else(|| lower.strip_prefix("t3://")) {
        !rest.is_empty()
    } else if let Some(rest) = lower.strip_prefix("http://") {
        ["127.0.0.1", "localhost"].iter().any(|host| {
            rest.strip_prefix(host)
                .is_some_and(|after| after.is_empty() || after.starts_with([':', '/', '?', '#']))
        })
    } else {
        false
    };
    ok.then(|| url.to_string())
}

fn s(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(x)) => x.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn item_from(v: &Value, kind: &str) -> WarRoomItem {
    let project_id = s(v, "project_id");
    let mut project_name = s(v, "project_name");
    if project_name.is_empty() {
        project_name = project_id.clone();
    }
    WarRoomItem {
        kind: kind.to_string(),
        project_id,
        project_name,
        thread_id: s(v, "thread_id"),
        title: s(v, "title"),
        is_mainline: v.get("is_mainline").and_then(Value::as_bool).unwrap_or(false),
        status_tag: s(v, "status_tag"),
        reason: s(v, "reason"),
        provider_instance_id: s(v, "provider_instance_id"),
        model: s(v, "model"),
        updated_at: s(v, "updated_at"),
        open_url: v.get("open_url").and_then(Value::as_str).and_then(safe_open_url),
    }
}

fn first_str(v: &Value, key: &str) -> Option<String> {
    v.get(key)?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .map(str::trim)
        .find(|x| !x.is_empty())
        .map(str::to_string)
}

/// v1 snapshots only have `projects[]`: derive a simple list from each `lane`.
fn items_from_v1(doc: &Value) -> (Vec<WarRoomItem>, Vec<WarRoomItem>) {
    let mut attention = Vec::new();
    let mut running = Vec::new();
    for p in doc.get("projects").and_then(Value::as_array).into_iter().flatten() {
        let lane = s(p, "lane");
        let (kind, reason) = match lane.as_str() {
            "blocked_on_me" => ("needs_me", first_str(p, "block_reasons").unwrap_or_else(|| crate::tr!("等你決定"))),
            "ready_to_settle" => ("harvestable", first_str(p, "settle_reasons").unwrap_or_else(|| crate::tr!("可收尾"))),
            "active" => ("running", String::new()),
            _ => continue,
        };
        let id = s(p, "id");
        let mut name = s(p, "name");
        if name.is_empty() {
            name = id.clone();
        }
        let item = WarRoomItem {
            kind: kind.to_string(),
            project_id: id,
            project_name: name.clone(),
            thread_id: String::new(),
            title: name,
            is_mainline: false,
            status_tag: String::new(),
            reason,
            provider_instance_id: String::new(),
            model: String::new(),
            updated_at: s(p, "last_activity_at"),
            open_url: p
                .get("t3")
                .and_then(|t| t.get("primary_url"))
                .and_then(Value::as_str)
                .and_then(safe_open_url),
        };
        if kind == "running" {
            running.push(item);
        } else {
            attention.push(item);
        }
    }
    (attention, running)
}

fn extract_pending_specs(doc: &Value, b2_ready: bool) -> Vec<PendingSpecItem> {
    if !b2_ready {
        return Vec::new();
    }
    let Some(b2_projs) = doc.get("b2").and_then(|b| b.get("projects")).and_then(Value::as_object) else {
        return Vec::new();
    };
    let mut meta: std::collections::HashMap<String, (String, String, bool)> = std::collections::HashMap::new();
    for p in doc.get("projects").and_then(Value::as_array).into_iter().flatten() {
        let pid = s(p, "id");
        if pid.is_empty() {
            continue;
        }
        let mut pname = s(p, "name");
        if pname.is_empty() {
            pname = pid.clone();
        }
        let local = p.get("local_available").and_then(Value::as_bool).unwrap_or(false);
        meta.insert(pid.to_ascii_lowercase(), (pid, pname, local));
    }
    let mut out = Vec::new();
    for (key, entry) in b2_projs {
        let Some(sp) = entry.get("specs") else { continue };
        if s(sp, "status") != "ok" {
            continue;
        }
        let (proj_id, proj_name, local_available) = meta
            .get(&key.to_ascii_lowercase())
            .cloned()
            .unwrap_or_else(|| (key.clone(), key.clone(), true));
        for item in sp.get("specs").and_then(Value::as_array).into_iter().flatten() {
            if s(item, "status") != "ok" {
                continue;
            }
            let total = item.get("total").and_then(Value::as_i64).unwrap_or(0).max(0);
            let passed = item.get("passed").and_then(Value::as_i64).unwrap_or(0).max(0);
            if total <= 0 || passed >= total {
                continue;
            }
            let pct = item
                .get("pct")
                .and_then(|v| v.as_i64().or_else(|| v.as_f64().map(|f| f.floor() as i64)))
                .unwrap_or_else(|| (passed * 100) / total);
            out.push(PendingSpecItem {
                project_id: proj_id.clone(),
                project_name: proj_name.clone(),
                spec_id: s(item, "id"),
                path: s(item, "path"),
                passed,
                total,
                pct,
                next_ac: item.get("next_ac").and_then(Value::as_str).map(str::to_string),
                local_available,
            });
        }
    }
    out.sort_by(|a, b| {
        a.pct
            .cmp(&b.pct)
            .then_with(|| a.project_name.cmp(&b.project_name))
            .then_with(|| a.spec_id.cmp(&b.spec_id))
    });
    out.truncate(12);
    out
}

pub fn view_from_doc(doc: &Value) -> WarRoomView {
    let schema_version = doc.get("schema_version").and_then(Value::as_i64).unwrap_or(1);
    let contract_version = doc.get("contract_version").and_then(Value::as_str).map(str::to_string);
    let b2_ready = crate::cockpit::is_contract_at_least_21(contract_version.as_deref())
        && doc.get("b2").is_some_and(Value::is_object);
    let pending_specs = extract_pending_specs(doc, b2_ready);
    let (attention, running) = if doc.get("attention_queue").is_some_and(Value::is_array) {
        let attention = doc["attention_queue"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| {
                let kind = s(v, "kind");
                matches!(kind.as_str(), "needs_me" | "harvestable" | "sick").then(|| item_from(v, &kind))
            })
            .collect();
        let running = doc
            .get("running_threads")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|v| item_from(v, "running"))
            .collect();
        (attention, running)
    } else {
        items_from_v1(doc)
    };
    WarRoomView {
        present: true,
        stale: false,
        unsupported_schema: schema_version > SUPPORTED_SCHEMA,
        schema_version,
        contract_version,
        b2_ready,
        generated_at: doc.get("generated_at").and_then(Value::as_str).map(str::to_string),
        attention,
        running,
        pending_specs,
        sick_count: doc.get("sick_threads").and_then(Value::as_array).map_or(0, Vec::len),
        error: None,
        refresh: None,
    }
}

enum ReadOutcome {
    Missing,
    Parsed(Value),
    Failed(String),
}

fn read_with_retry(path: &Path) -> ReadOutcome {
    let mut last_err = String::new();
    for attempt in 0..READ_ATTEMPTS {
        match std::fs::read_to_string(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return ReadOutcome::Missing,
            Err(e) => last_err = e.to_string(),
            Ok(text) => match serde_json::from_str::<Value>(text.trim_start_matches('\u{feff}')) {
                Ok(v) if v.is_object() => return ReadOutcome::Parsed(v),
                Ok(_) => last_err = "snapshot.json is not an object".into(),
                Err(e) => last_err = e.to_string(),
            },
        }
        if attempt + 1 < READ_ATTEMPTS {
            std::thread::sleep(RETRY_DELAY);
        }
    }
    ReadOutcome::Failed(last_err)
}

#[derive(Default)]
pub struct WarRoomState {
    last_good: Option<WarRoomView>,
    seen_needs_me: HashSet<String>,
    primed: bool,
}

impl WarRoomState {
    pub fn load(&mut self, path: &Path) -> WarRoomView {
        match read_with_retry(path) {
            ReadOutcome::Missing => {
                self.last_good = None;
                WarRoomView::default()
            }
            ReadOutcome::Parsed(doc) => {
                let view = view_from_doc(&doc);
                self.last_good = Some(view.clone());
                view
            }
            ReadOutcome::Failed(err) => match &self.last_good {
                Some(prev) => WarRoomView { stale: true, ..prev.clone() },
                None => WarRoomView { error: Some(err), ..WarRoomView::default() },
            },
        }
    }

    /// `needs_me` items not seen before. The first call only records what is already
    /// there (no notification storm at startup); later calls return only new keys.
    pub fn new_needs_me(&mut self, view: &WarRoomView) -> Vec<WarRoomItem> {
        if !view.present || view.stale {
            return Vec::new();
        }
        let current: Vec<(String, &WarRoomItem)> = view
            .attention
            .iter()
            .filter(|i| i.kind == "needs_me")
            .map(|i| {
                let id = if i.thread_id.is_empty() { &i.project_id } else { &i.thread_id };
                (format!("{id}\u{1f}{}", i.updated_at), i)
            })
            .collect();
        let fresh = if self.primed {
            current
                .iter()
                .filter(|(k, _)| !self.seen_needs_me.contains(k))
                .map(|(_, i)| (*i).clone())
                .collect()
        } else {
            Vec::new()
        };
        self.primed = true;
        self.seen_needs_me = current.into_iter().map(|(k, _)| k).collect();
        fresh
    }
}

pub fn state() -> &'static Mutex<WarRoomState> {
    static STATE: OnceLock<Mutex<WarRoomState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(WarRoomState::default()))
}

/// Reads the snapshot through the shared state (blocking; at most ~80 ms of retries).
pub fn load_current() -> WarRoomView {
    let Some(path) = snapshot_path() else {
        return WarRoomView::default();
    };
    let mut st = state().lock().unwrap_or_else(|e| e.into_inner());
    st.load(&path)
}

pub fn notification_text(item: &WarRoomItem) -> (String, String) {
    let title = crate::tr!("OmniKit｜{project} 等你拍板", project = item.project_name);
    let mut body = item.title.clone();
    if !item.reason.is_empty() {
        body = if body.is_empty() { item.reason.clone() } else { format!("{body} · {}", item.reason) };
    }
    (title, body)
}

pub fn find_collector() -> Option<PathBuf> {
    crate::cockpit::find_omnikit_root()
        .map(|root| root.join("engine").join("cockpit").join("collector.py"))
        .filter(|p| p.is_file())
}

/// Runs `uv run <collector.py> --write-snapshot` in the background (15 s timeout, no console
/// window). Never fails the caller: problems come back as `RefreshResult { ok: false }`.
pub async fn run_collector() -> RefreshResult {
    let Some(collector) = find_collector() else {
        return RefreshResult { ok: false, message: crate::tr!("找不到 OmniKit collector.py") };
    };
    let mut cmd = tokio::process::Command::new("uv");
    cmd.arg("run")
        .arg(&collector)
        .arg("--write-snapshot")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(dir) = collector.parent() {
        cmd.current_dir(dir);
    }
    #[cfg(windows)]
    {
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let child = match cmd.spawn() {
        Ok(c) => c,
        Err(e) => return RefreshResult { ok: false, message: format!("uv: {e}") },
    };
    match tokio::time::timeout(COLLECTOR_TIMEOUT, child.wait_with_output()).await {
        Err(_) => RefreshResult { ok: false, message: crate::tr!("collector 逾時（15 秒）") },
        Ok(Err(e)) => RefreshResult { ok: false, message: e.to_string() },
        Ok(Ok(out)) if out.status.success() => RefreshResult { ok: true, message: String::new() },
        Ok(Ok(out)) => {
            let err = String::from_utf8_lossy(&out.stderr);
            let tail: String = err.trim().chars().rev().take(200).collect::<Vec<_>>().into_iter().rev().collect();
            RefreshResult { ok: false, message: format!("collector exit {}: {tail}", out.status.code().unwrap_or(-1)) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tmp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("deskcat-warroom-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn v2() -> Value {
        json!({
            "schema_version": 2,
            "generated_at": "2026-12-01T01:00:00Z",
            "attention_queue": [
                { "kind": "needs_me", "project_id": "deskcat", "project_name": "t3-deskcat", "thread_id": "t1", "title": "M1 驗收",
                  "is_mainline": true, "status_tag": "【等你決定】", "reason": "等你回答", "provider_instance_id": "claude_ryan",
                  "model": "claude-opus-5-5", "updated_at": "2026-12-01T00:59:00Z", "open_url": "t3://thread/t1" },
                { "kind": "harvestable", "project_id": "omnikit", "project_name": "OmniKit", "thread_id": "t2", "title": "研究",
                  "updated_at": "2026-12-01T00:30:00Z", "open_url": "javascript:alert(1)" },
                { "kind": "bogus", "project_id": "x" }
            ],
            "running_threads": [
                { "project_id": "catos", "project_name": "CatOS", "thread_id": "t3", "title": "跑測試", "provider_instance_id": "codex_a",
                  "model": "gpt", "updated_at": "2026-12-01T00:58:00Z", "open_url": "http://localhost:3773/t3" }
            ],
            "sick_threads": [{ "thread_id": "t9" }, { "thread_id": "t10" }]
        })
    }

    #[test]
    fn v2_queue_maps_kinds_and_filters_urls() {
        let v = view_from_doc(&v2());
        assert!(v.present && !v.stale && !v.unsupported_schema);
        assert_eq!(v.schema_version, 2);
        assert_eq!(v.attention.len(), 2);
        assert_eq!(v.attention[0].kind, "needs_me");
        assert!(v.attention[0].is_mainline);
        assert_eq!(v.attention[0].open_url.as_deref(), Some("t3://thread/t1"));
        assert_eq!(v.attention[1].open_url, None);
        assert_eq!(v.running.len(), 1);
        assert_eq!(v.running[0].kind, "running");
        assert_eq!(v.running[0].open_url.as_deref(), Some("http://localhost:3773/t3"));
        assert_eq!(v.sick_count, 2);
    }

    #[test]
    fn v1_projects_fallback_by_lane() {
        let doc = json!({
            "generated_at": "2026-12-01T00:00:00Z",
            "projects": [
                { "id": "a", "name": "Alpha", "lane": "blocked_on_me", "block_reasons": ["2 件等你決定"], "last_activity_at": "x1",
                  "t3": { "primary_url": "https://example.com/t/a" } },
                { "id": "b", "lane": "ready_to_settle", "settle_reasons": [], "t3": { "primary_url": null } },
                { "id": "c", "name": "Gamma", "lane": "active", "t3": {} },
                { "id": "d", "name": "Delta", "lane": "parked" }
            ]
        });
        let v = view_from_doc(&doc);
        assert_eq!(v.schema_version, 1);
        let kinds: Vec<_> = v.attention.iter().map(|i| (i.kind.as_str(), i.project_name.as_str())).collect();
        assert_eq!(kinds, vec![("needs_me", "Alpha"), ("harvestable", "b")]);
        assert_eq!(v.attention[0].reason, "2 件等你決定");
        assert!(!v.attention[1].reason.is_empty());
        assert_eq!(v.attention[0].open_url.as_deref(), Some("https://example.com/t/a"));
        assert_eq!(v.running.len(), 1);
        assert_eq!(v.running[0].project_name, "Gamma");
    }

    #[test]
    fn missing_file_hides_card() {
        let d = tmp("missing");
        let mut st = WarRoomState::default();
        let v = st.load(&d.join("snapshot.json"));
        assert!(!v.present);
        assert!(v.attention.is_empty() && v.error.is_none());
    }

    #[test]
    fn unreadable_file_returns_last_good_as_stale() {
        let d = tmp("stale");
        let p = d.join("snapshot.json");
        let mut st = WarRoomState::default();
        std::fs::write(&p, v2().to_string()).unwrap();
        let good = st.load(&p);
        assert!(good.present && !good.stale);
        // Half-written file (truncated JSON) on every retry.
        std::fs::write(&p, "{\"schema_version\": 2, \"attention_qu").unwrap();
        let t0 = std::time::Instant::now();
        let v = st.load(&p);
        assert!(t0.elapsed() >= Duration::from_millis(80), "should retry with 40 ms gaps");
        assert!(v.present && v.stale);
        assert_eq!(v.attention.len(), 2);
        // No previous good copy: hidden, never an error card.
        let mut fresh = WarRoomState::default();
        let v = fresh.load(&p);
        assert!(!v.present && v.error.is_some());
        let _ = std::fs::remove_dir_all(&d);
    }

    #[test]
    fn newer_schema_flags_update_hint() {
        let mut doc = v2();
        doc["schema_version"] = json!(3);
        let v = view_from_doc(&doc);
        assert!(v.unsupported_schema);
        assert_eq!(v.attention.len(), 2);
    }

    #[test]
    fn url_allowlist() {
        for ok in [
            "https://github.com/x",
            "http://127.0.0.1:3773/thread/1",
            "http://localhost",
            "http://localhost/x?y#z",
            "t3://thread/abc",
            "t3-thread://abc",
        ] {
            assert_eq!(safe_open_url(ok).as_deref(), Some(ok), "{ok}");
        }
        for bad in [
            "javascript:alert(1)",
            "file:///C:/Windows/system32/calc.exe",
            "http://example.com",
            "http://127.0.0.1.evil.com/",
            "http://localhost@evil.com",
            "http://localhost.evil.com",
            "https://",
            "https:///x",
            "t3://",
            "https://a.com/ x",
            "https://a.com/\u{7}",
            "ms-settings:privacy",
            "",
        ] {
            assert_eq!(safe_open_url(bad), None, "{bad}");
        }
    }

    #[test]
    fn first_load_records_then_only_new_needs_me_notify() {
        let mut st = WarRoomState::default();
        let v = view_from_doc(&v2());
        assert!(st.new_needs_me(&v).is_empty(), "startup must not pop notifications");
        assert!(st.new_needs_me(&v).is_empty(), "unchanged items stay quiet");
        let mut doc = v2();
        doc["attention_queue"].as_array_mut().unwrap().push(json!({
            "kind": "needs_me", "project_id": "catos", "project_name": "CatOS", "thread_id": "t7",
            "title": "選方案", "reason": "等你拍板", "updated_at": "2026-12-01T01:05:00Z"
        }));
        let fresh = st.new_needs_me(&view_from_doc(&doc));
        assert_eq!(fresh.len(), 1);
        assert_eq!(fresh[0].thread_id, "t7");
        let (title, body) = notification_text(&fresh[0]);
        assert!(title.contains("CatOS"));
        assert!(body.contains("選方案"));
        // Same thread updated again -> new key -> notifies once more.
        doc["attention_queue"][3]["updated_at"] = json!("2026-12-01T01:10:00Z");
        assert_eq!(st.new_needs_me(&view_from_doc(&doc)).len(), 1);
        // Stale views never notify.
        let stale = WarRoomView { stale: true, ..view_from_doc(&doc) };
        assert!(st.new_needs_me(&stale).is_empty());
    }
}
