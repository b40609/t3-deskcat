use crate::providers::antigravity_cli::{
    build_isolated_env, find_agy, has_profile_signin, profile_home_for_account,
};
use reqwest::Url;
use serde::Serialize;
use std::{
    process::Stdio,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::Duration,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncWriteExt, BufReader},
    process::Command,
    sync::mpsc,
};

#[derive(Clone, Serialize)]
pub(crate) struct View {
    id: Option<String>,
    phase: &'static str,
    url: Option<String>,
    method: Option<&'static str>,
}

struct Flow {
    account_id: String,
    view: View,
    send: mpsc::UnboundedSender<Action>,
}

enum Action {
    Complete(String),
    Cancel,
}

static FLOW: Mutex<Option<Flow>> = Mutex::new(None);
static NEXT_ID: AtomicU64 = AtomicU64::new(1);

fn parse_link(raw: &str) -> Option<(String, &'static str)> {
    let url = Url::parse(raw).ok()?;
    if url.origin().ascii_serialization() != "https://accounts.google.com"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || !matches!(url.path(), "/o/oauth2/auth" | "/o/oauth2/v2/auth")
    {
        return None;
    }
    for key in ["response_type", "state", "redirect_uri"] {
        if url.query_pairs().filter(|(name, _)| name == key).count() != 1 {
            return None;
        }
    }
    let pairs: std::collections::HashMap<_, _> = url.query_pairs().collect();
    if pairs.get("response_type")?.as_ref() != "code" || pairs.get("state")?.is_empty() {
        return None;
    }
    let callback = Url::parse(pairs.get("redirect_uri")?).ok()?;
    let method = if callback.as_str() == "https://antigravity.google/oauth-callback" {
        "code"
    } else if callback.scheme() == "http"
        && matches!(
            callback.host_str(),
            Some("127.0.0.1" | "localhost" | "[::1]")
        )
        && callback.port().is_some()
        && callback.username().is_empty()
        && callback.password().is_none()
    {
        "automatic"
    } else {
        return None;
    };
    Some((url.to_string(), method))
}

async fn capture_link(id: String, output: impl AsyncRead + Unpin) {
    let mut lines = BufReader::new(output).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        if line.len() > 12_000 {
            continue;
        }
        let Some((url, method)) = line.split_whitespace().find_map(parse_link) else {
            continue;
        };
        if let Ok(mut guard) = FLOW.lock() {
            if let Some(flow) = guard.as_mut().filter(|f| f.view.id.as_deref() == Some(&id)) {
                if flow.view.phase == "waiting" && flow.view.url.is_none() {
                    flow.view.url = Some(url);
                    flow.view.method = Some(method);
                }
            }
        }
    }
}

pub(crate) fn start(account_id: String) -> Result<View, String> {
    let mut guard = FLOW.lock().map_err(|_| crate::tr!("連結未完成，請重試"))?;
    if let Some(flow) = guard
        .as_ref()
        .filter(|f| matches!(f.view.phase, "waiting" | "submitting"))
    {
        if flow.account_id == account_id {
            return Ok(flow.view.clone());
        }
        return Err(crate::tr!("請先完成目前的 Google 連結"));
    }
    if has_profile_signin(&account_id) {
        return Ok(View {
            id: None,
            phase: "connected",
            url: None,
            method: None,
        });
    }
    let home =
        profile_home_for_account(&account_id).ok_or_else(|| crate::tr!("不支援的帳號識別碼"))?;
    let exe = find_agy().ok_or_else(|| crate::tr!("請先安裝官方 Antigravity CLI"))?;
    std::fs::create_dir_all(home.join("AppData").join("Roaming"))
        .and_then(|_| std::fs::create_dir_all(home.join("AppData").join("Local")))
        .map_err(|_| crate::tr!("連結未完成，請重試"))?;
    let mut cmd = Command::new(exe);
    cmd.args(["acp", "--login"])
        .current_dir(&home)
        .env_clear()
        .envs(build_isolated_env(std::env::vars_os(), &home))
        .env("NO_BROWSER", "true")
        .env_remove("DISPLAY")
        .env_remove("WAYLAND_DISPLAY")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let mut child = cmd.spawn().map_err(|_| crate::tr!("連結未完成，請重試"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| crate::tr!("連結未完成，請重試"))?;
    let id = NEXT_ID.fetch_add(1, Ordering::Relaxed).to_string();
    let view = View {
        id: Some(id.clone()),
        phase: "waiting",
        url: None,
        method: None,
    };
    let (send, mut receive) = mpsc::unbounded_channel();
    if let Some(stdout) = child.stdout.take() {
        tokio::spawn(capture_link(id.clone(), stdout));
    }
    if let Some(stderr) = child.stderr.take() {
        tokio::spawn(capture_link(id.clone(), stderr));
    }
    *guard = Some(Flow {
        account_id: account_id.clone(),
        view: view.clone(),
        send,
    });
    tokio::spawn(async move {
        let deadline = tokio::time::sleep(Duration::from_secs(120));
        tokio::pin!(deadline);
        let mut signin_poll = tokio::time::interval(Duration::from_secs(1));
        signin_poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let result = loop {
            tokio::select! {
                _ = &mut deadline => break "expired",
                _ = signin_poll.tick() => {
                    if has_profile_signin(&account_id) {
                        break "connected";
                    }
                }
                _ = child.wait() => break "failed",
                action = receive.recv() => match action {
                    Some(Action::Complete(code)) => {
                        if stdin.write_all(code.as_bytes()).await.is_err()
                            || stdin.write_all(b"\n").await.is_err() || stdin.shutdown().await.is_err()
                        {
                            break "failed";
                        }
                    }
                    Some(Action::Cancel) | None => break "cancelled",
                }
            }
        };
        let phase = if result != "cancelled" && has_profile_signin(&account_id) {
            "connected"
        } else {
            result
        };
        drop(stdin);
        let _ = child.start_kill();
        if let Ok(mut guard) = FLOW.lock() {
            if let Some(flow) = guard.as_mut().filter(|f| f.view.id.as_deref() == Some(&id)) {
                flow.view.phase = phase;
                flow.view.url = None;
                flow.view.method = None;
            }
        }
    });
    Ok(view)
}

pub(crate) fn update(id: &str, action: &str, code: Option<String>) -> Result<View, String> {
    let mut guard = FLOW.lock().map_err(|_| crate::tr!("連結未完成，請重試"))?;
    let flow = guard
        .as_mut()
        .filter(|f| f.view.id.as_deref() == Some(id))
        .ok_or_else(|| crate::tr!("這次連結已逾時，請重試"))?;
    if action == "cancel" {
        let _ = flow.send.send(Action::Cancel);
    }
    if action == "complete" {
        let code = code.as_deref().unwrap_or_default().trim();
        if flow.view.phase != "waiting"
            || flow.view.method != Some("code")
            || !(8..=2048).contains(&code.len())
            || !code
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._~/\x2d".contains(&b))
        {
            return Err(crate::tr!("請貼上 Google 顯示的授權碼"));
        }
        flow.send
            .send(Action::Complete(code.to_owned()))
            .map_err(|_| crate::tr!("連結未完成，請重試"))?;
        flow.view.phase = "submitting";
    }
    Ok(flow.view.clone())
}
