//! Quota page for the phone, reachable only over Tailscale.
//!
//! The server binds to this PC's Tailscale address (100.64.0.0/10) only, so it
//! is invisible on the LAN / internet; only devices on your tailnet can open it.
//! It never serves credentials.
//!
//! The phone gets the same panel and analytics pages as the desktop (the built
//! frontend assets), talking back through `POST /api/invoke/<command>`; only the
//! commands `remote_invoke` in lib.rs allows are answered.
//!
//! Routes: `/` (panel), `/analytics.html`, `/assets/*`, `/api/invoke/<cmd>`,
//! `/api/snapshot` (compact JSON, kept for older home-screen shortcuts),
//! `/manifest.webmanifest`, `/icon.png`.
//!
//! `POST /api/invoke/*` carries the same CSRF / DNS-rebinding guard as the Node web edition
//! (`server/http-guard.mjs`, P2-7): `X-DeskCat-Invoke: 1` (forces a CORS preflight, which is never
//! granted: OPTIONS -> 405), a `Host` naming this server, an exact same-origin `Origin` when sent,
//! and `Sec-Fetch-Site` of `same-origin` / `none` when sent.

use crate::models::{AppSettings, DashboardSnapshot, Forecast, QuotaWindow, SmartPick};
use crate::usage_stats::UsageToday;
use serde::Serialize;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

/// Fallback page when the built panel is not embedded (dev builds).
const PAGE: &str = include_str!("mobile.html");
const MAX_BODY: usize = 12 * 1024 * 1024;

/// What the server needs from the app.
pub struct Remote {
    pub snapshot: Box<dyn Fn() -> Option<DashboardSnapshot> + Send + Sync>,
    /// Embedded frontend file by path ("panel.html", "assets/x.js") -> (bytes, mime).
    pub asset: Box<dyn Fn(&str) -> Option<(Vec<u8>, String)> + Send + Sync>,
    /// Runs an allowed command: Ok(json) or Err((http status, message)).
    pub invoke: Box<
        dyn Fn(String, serde_json::Value) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<serde_json::Value, (u16, String)>> + Send>>
            + Send
            + Sync,
    >,
}
const ICON: &[u8] = include_bytes!("../icons/touch-icon.png");

/// This PC's Tailscale IPv4 (CGNAT range 100.64.0.0/10), if Tailscale is up.
pub fn tailscale_ip() -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs().ok()?.into_iter().find_map(|i| match i.ip() {
        IpAddr::V4(v4) if is_tailscale(v4) => Some(v4),
        _ => None,
    })
}

fn is_tailscale(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    o[0] == 100 && (64..128).contains(&o[1])
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MobileWindow {
    label: String,
    remaining_percent: i32,
    reset_at: Option<i64>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MobileAccount {
    id: String,
    provider: crate::models::ProviderKind,
    name: String,
    plan: Option<String>,
    status: String,
    error: Option<String>,
    updated_at: i64,
    windows: Vec<MobileWindow>,
    /// Secondary pools (Antigravity Argon / 3P), always sent for the detail view.
    extra_windows: Vec<MobileWindow>,
    forecast: Option<Forecast>,
    usage: Option<UsageToday>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MobileView {
    updated_at: i64,
    offline: bool,
    overall_score: i32,
    usage_display: String,
    reset_format: String,
    refresh_interval_secs: u64,
    working_threshold: i32,
    sleeping_threshold: i32,
    picks: Vec<SmartPick>,
    accounts: Vec<MobileAccount>,
    total_cost_usd: Option<f64>,
    hidden: usize,
    /// Custom avatars by account id (picks reference accounts by id).
    avatars: std::collections::HashMap<String, String>,
}

fn win(w: &QuotaWindow) -> MobileWindow {
    MobileWindow { label: w.label.clone(), remaining_percent: w.remaining_percent, reset_at: w.reset_at }
}

/// Snapshot as the phone should see it: hidden accounts dropped, aliases and
/// the user's order applied, display options respected. No settings blob.
fn view(snap: &DashboardSnapshot) -> MobileView {
    let s: &AppSettings = &snap.settings;
    let rank = |id: &str, i: usize| {
        s.account_order.iter().position(|x| x == id).unwrap_or(s.account_order.len() + i)
    };
    let mut accs: Vec<(usize, &crate::models::AccountQuota)> = snap
        .accounts
        .iter()
        .enumerate()
        .filter(|(_, a)| !s.is_hidden(&a.id))
        .map(|(i, a)| (rank(&a.id, i), a))
        .collect();
    accs.sort_by_key(|(r, _)| *r);
    let hidden = snap.accounts.len() - accs.len();

    let accounts: Vec<MobileAccount> = accs
        .into_iter()
        .map(|(_, a)| {
            let windows: Vec<MobileWindow> = a.primary_windows.iter().map(win).collect();
            let extra_windows: Vec<MobileWindow> = a.extra_windows.iter().map(win).collect();
            MobileAccount {
                id: a.id.clone(),
                provider: a.provider,
                name: s.display_name(a),
                plan: a.plan.clone(),
                status: a.status.clone(),
                error: a.error.clone(),
                updated_at: a.updated_at,
                windows,
                extra_windows,
                forecast: s.show_forecast.then(|| snap.forecasts.get(&a.id).cloned()).flatten(),
                usage: s.show_usage_stats.then(|| snap.usage_today.get(&a.id).cloned()).flatten(),
            }
        })
        .collect();

    let total_cost_usd = s.show_usage_stats.then(|| {
        accounts.iter().filter_map(|a| a.usage.as_ref()?.cost_usd).sum::<f64>()
    });

    MobileView {
        updated_at: snap.last_refreshed_at,
        offline: snap.offline,
        overall_score: snap.overall_score,
        usage_display: s.usage_display.clone(),
        reset_format: s.reset_format.clone(),
        refresh_interval_secs: s.refresh_interval_secs,
        working_threshold: s.working_threshold,
        sleeping_threshold: s.sleeping_threshold,
        picks: if s.show_picks { snap.picks.clone() } else { Vec::new() },
        accounts,
        total_cost_usd,
        hidden,
        avatars: s
            .account_prefs
            .iter()
            .filter(|(id, _)| !s.is_hidden(id))
            .filter_map(|(id, p)| Some((id.clone(), p.avatar.clone()?)))
            .collect(),
    }
}

const MANIFEST: &str = r##"{"name":"T3 DeskCat","short_name":"額度","start_url":"/","display":"standalone","background_color":"#f3f3f3","theme_color":"#f3f3f3","icons":[{"src":"/icon.png","sizes":"256x256","type":"image/png"}]}"##;

/// First value of request header `name` (case-insensitive) from the raw request head.
fn header<'a>(head: &'a str, name: &str) -> Option<&'a str> {
    head.lines().skip(1).find_map(|l| {
        let (k, v) = l.split_once(':')?;
        k.trim().eq_ignore_ascii_case(name).then(|| v.trim())
    })
}

fn allowed_hosts(local: SocketAddr) -> Vec<String> {
    let p = local.port();
    let mut hosts = vec![format!("127.0.0.1:{p}"), format!("localhost:{p}"), format!("[::1]:{p}")];
    let own = match local.ip() {
        IpAddr::V4(v4) => format!("{v4}:{p}"),
        IpAddr::V6(v6) => format!("[{v6}]:{p}"),
    };
    if !hosts.contains(&own) {
        hosts.push(own);
    }
    hosts
}

/// Mirrors `validateInvokeRequest` in `server/http-guard.mjs`. Err = 403 message.
fn validate_invoke(head: &str, local: SocketAddr) -> Result<(), &'static str> {
    if header(head, "x-deskcat-invoke") != Some("1") {
        return Err("forbidden: missing X-DeskCat-Invoke header");
    }
    let hosts = allowed_hosts(local);
    let host = header(head, "host").unwrap_or("").to_ascii_lowercase();
    if host.is_empty() || !hosts.contains(&host) {
        return Err("forbidden: invalid Host header");
    }
    if let Some(origin) = header(head, "origin").filter(|o| !o.is_empty()) {
        let o = origin.to_ascii_lowercase();
        let Some(rest) = o.strip_prefix("http://") else {
            return Err("forbidden: cross-origin invoke blocked");
        };
        let origin_host = rest.trim_end_matches('/');
        if origin_host.contains('/') || !hosts.iter().any(|h| h == origin_host) {
            return Err("forbidden: cross-origin invoke blocked");
        }
    }
    if let Some(site) = header(head, "sec-fetch-site").filter(|v| !v.is_empty()) {
        let site = site.to_ascii_lowercase();
        if site != "same-origin" && site != "none" {
            return Err("forbidden: cross-site fetch blocked");
        }
    }
    Ok(())
}

async fn respond(stream: &mut TcpStream, status: &str, ctype: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes()).await;
    let _ = stream.write_all(body).await;
    let _ = stream.shutdown().await;
}

async fn handle(mut stream: TcpStream, remote: std::sync::Arc<Remote>) {
    let mut buf: Vec<u8> = Vec::with_capacity(8192);
    let mut chunk = vec![0u8; 16384];
    let mut head_end = None;
    // Read the request head.
    while head_end.is_none() && buf.len() < 16384 {
        match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
            Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
            Ok(Ok(k)) => {
                buf.extend_from_slice(&chunk[..k]);
                head_end = buf.windows(4).position(|w| w == b"\r\n\r\n").map(|p| p + 4);
            }
        }
    }
    let Some(head_end) = head_end else { return };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let mut parts = head.split_whitespace();
    let (method, target) = (parts.next().unwrap_or("").to_string(), parts.next().unwrap_or("").to_string());
    let path = target.split('?').next().unwrap_or("").to_string();

    if method == "POST" {
        let Some(cmd) = path.strip_prefix("/api/invoke/") else {
            return respond(&mut stream, "404 Not Found", "text/plain", b"not found").await;
        };
        let Ok(local) = stream.local_addr() else { return };
        if let Err(msg) = validate_invoke(&head, local) {
            return respond(&mut stream, "403 Forbidden", "text/plain; charset=utf-8", msg.as_bytes()).await;
        }
        let len: usize = head
            .lines()
            .find_map(|l| {
                let (k, v) = l.split_once(':')?;
                k.trim().eq_ignore_ascii_case("content-length").then(|| v.trim().parse().ok())?
            })
            .unwrap_or(0);
        if len > MAX_BODY {
            return respond(&mut stream, "413 Payload Too Large", "text/plain", b"too large").await;
        }
        let mut body = buf[head_end..].to_vec();
        while body.len() < len {
            match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut chunk)).await {
                Ok(Ok(0)) | Err(_) | Ok(Err(_)) => break,
                Ok(Ok(k)) => body.extend_from_slice(&chunk[..k]),
            }
        }
        let args: serde_json::Value = serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null);
        return match (remote.invoke)(cmd.to_string(), args).await {
            Ok(v) => {
                let out = serde_json::to_vec(&v).unwrap_or_default();
                respond(&mut stream, "200 OK", "application/json; charset=utf-8", &out).await
            }
            Err((code, msg)) => {
                let status = match code {
                    403 => "403 Forbidden",
                    400 => "400 Bad Request",
                    503 => "503 Service Unavailable",
                    _ => "500 Internal Server Error",
                };
                respond(&mut stream, status, "text/plain; charset=utf-8", msg.as_bytes()).await
            }
        };
    }
    if method != "GET" {
        return respond(&mut stream, "405 Method Not Allowed", "text/plain", b"GET or POST").await;
    }
    match path.as_str() {
        "/" | "/index.html" | "/panel.html" => match (remote.asset)("panel.html") {
            Some((b, mime)) => respond(&mut stream, "200 OK", &mime, &b).await,
            None => respond(&mut stream, "200 OK", "text/html; charset=utf-8", PAGE.as_bytes()).await,
        },
        "/api/snapshot" => match (remote.snapshot)() {
            Some(snap) => {
                let body = serde_json::to_vec(&view(&snap)).unwrap_or_default();
                respond(&mut stream, "200 OK", "application/json; charset=utf-8", &body).await
            }
            None => respond(&mut stream, "503 Service Unavailable", "application/json", b"{\"loading\":true}").await,
        },
        "/manifest.webmanifest" => {
            respond(&mut stream, "200 OK", "application/manifest+json", MANIFEST.as_bytes()).await
        }
        "/icon.png" | "/apple-touch-icon.png" => respond(&mut stream, "200 OK", "image/png", ICON).await,
        p if p == "/analytics.html" || p == "/cockpit.html" || p.starts_with("/assets/") => {
            let rel = p.trim_start_matches('/');
            if rel.contains("..") {
                return respond(&mut stream, "404 Not Found", "text/plain", b"not found").await;
            }
            match (remote.asset)(rel) {
                Some((b, mime)) => respond(&mut stream, "200 OK", &mime, &b).await,
                None => respond(&mut stream, "404 Not Found", "text/plain", b"not found").await,
            }
        }
        _ => respond(&mut stream, "404 Not Found", "text/plain", b"not found").await,
    }
}

/// Serve until the listener fails.
pub async fn serve(addr: SocketAddr, remote: std::sync::Arc<Remote>) -> std::io::Result<()> {
    let listener = TcpListener::bind(addr).await?;
    loop {
        let (stream, peer) = listener.accept().await?;
        // Defence in depth: only tailnet peers (the bind address already ensures this).
        if !matches!(peer.ip(), IpAddr::V4(v4) if is_tailscale(v4)) {
            continue;
        }
        let r = remote.clone();
        tokio::spawn(async move { handle(stream, r).await });
    }
}

#[cfg(test)]
pub(crate) async fn test_handle(stream: TcpStream, remote: std::sync::Arc<Remote>) {
    handle(stream, remote).await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{AccountPref, AccountQuota, CatMood, ProviderKind};
    use std::collections::HashMap;

    fn acc(id: &str, name: &str) -> AccountQuota {
        AccountQuota {
            id: id.into(),
            provider: ProviderKind::Claude,
            name: name.into(),
            plan: None,
            effective_remaining: 50,
            primary_windows: vec![QuotaWindow { id: None, label: "5h".into(), remaining_percent: 50, reset_at: None }],
            extra_windows: vec![QuotaWindow { id: None, label: "Argon 5h".into(), remaining_percent: 10, reset_at: None }],
            status: "ok".into(),
            error: None,
            updated_at: 0,
        }
    }

    #[test]
    fn tailscale_range() {
        assert!(is_tailscale(Ipv4Addr::new(100, 99, 191, 41)));
        assert!(!is_tailscale(Ipv4Addr::new(100, 128, 0, 1)));
        assert!(!is_tailscale(Ipv4Addr::new(192, 168, 50, 80)));
    }

    #[test]
    fn view_applies_hidden_alias_order_and_drops_settings() {
        let mut s = AppSettings::default();
        s.account_prefs.insert("b".into(), AccountPref { alias: Some("Work".into()), ..Default::default() });
        s.account_prefs.insert("c".into(), AccountPref { hidden: true, ..Default::default() });
        s.account_order = vec!["b".into(), "a".into()];
        s.custom_image_working = Some("data:image/png;base64,AAAA".into());
        let snap = DashboardSnapshot {
            accounts: vec![acc("a", "A"), acc("b", "B"), acc("c", "C")],
            picks: vec![],
            overall_score: 50,
            mood: CatMood::Working,
            tooltip_text: String::new(),
            last_refreshed_at: 7,
            settings: s,
            offline: false,
            forecasts: HashMap::new(),
            usage_today: HashMap::new(),
            usage_summary: HashMap::new(),
            agy_profile_signed_in: HashMap::new(),
            build_id: None,
            burn_rates: HashMap::new(),
        };
        let v = view(&snap);
        let names: Vec<&str> = v.accounts.iter().map(|a| a.name.as_str()).collect();
        assert_eq!(names, ["Work", "A"]);
        assert_eq!(v.hidden, 1);
        assert_eq!(v.accounts[0].windows.len(), 1);
        assert_eq!(v.accounts[0].extra_windows.len(), 1);
        let json = serde_json::to_string(&v).unwrap();
        assert!(!json.contains("base64"));
    }

    /// `{HOST}` / `{PORT}` in `req` become the listener's real `ip:port` / port.
    async fn send_http(remote: std::sync::Arc<Remote>, req: &[u8]) -> (u16, String, Vec<u8>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            handle(stream, remote).await;
        });
        let req = String::from_utf8_lossy(req)
            .replace("{HOST}", &addr.to_string())
            .replace("{PORT}", &addr.port().to_string())
            .into_bytes();
        let mut client = TcpStream::connect(addr).await.unwrap();
        client.write_all(&req).await.unwrap();
        let _ = client.shutdown().await;
        let mut raw = Vec::new();
        client.read_to_end(&mut raw).await.unwrap();
        server.await.unwrap();
        let sep = raw.windows(4).position(|w| w == b"\r\n\r\n").unwrap();
        let head = String::from_utf8_lossy(&raw[..sep]).to_string();
        let code = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap();
        (code, head, raw[sep + 4..].to_vec())
    }

    fn test_remote(with_snap: bool, with_assets: bool) -> std::sync::Arc<Remote> {
        let snap = with_snap.then(|| DashboardSnapshot {
            accounts: vec![acc("a", "Alpha")],
            picks: vec![],
            overall_score: 50,
            mood: CatMood::Working,
            tooltip_text: String::new(),
            last_refreshed_at: 123,
            settings: AppSettings::default(),
            offline: false,
            forecasts: HashMap::new(),
            usage_today: HashMap::new(),
            usage_summary: HashMap::new(),
            agy_profile_signed_in: HashMap::new(),
            build_id: None,
            burn_rates: HashMap::new(),
        });
        std::sync::Arc::new(Remote {
            snapshot: Box::new(move || snap.clone()),
            asset: Box::new(move |rel| {
                if !with_assets {
                    return None;
                }
                match rel {
                    "panel.html" => Some((b"<html>panel</html>".to_vec(), "text/html; charset=utf-8".into())),
                    "analytics.html" => Some((b"<html>analytics</html>".to_vec(), "text/html; charset=utf-8".into())),
                    "assets/app.js" => Some((b"console.log(1);".to_vec(), "application/javascript; charset=utf-8".into())),
                    _ => None,
                }
            }),
            invoke: Box::new(|cmd, args| {
                Box::pin(async move {
                    match cmd.as_str() {
                        "get_snapshot" => Ok(serde_json::json!({"ok": true})),
                        "update_settings" if args.get("newSettings").is_none() => {
                            Err((400, "missing newSettings".into()))
                        }
                        _ => Err((403, "not allowed from the phone".into())),
                    }
                })
            }),
        })
    }

    #[tokio::test]
    async fn http_routes_invoke_and_security_guards_work() {
        let r = test_remote(true, true);

        let (code, head, body) = send_http(r.clone(), b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(head.contains("text/html"));
        assert_eq!(body, b"<html>panel</html>");

        let (code, _, body) = send_http(r.clone(), b"GET /analytics.html HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert_eq!(body, b"<html>analytics</html>");

        let (code, head, _) = send_http(r.clone(), b"GET /assets/app.js HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(head.contains("application/javascript"));

        let (code, _, _) = send_http(r.clone(), b"GET /assets/../secret HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 404);

        let (code, _, body) = send_http(r.clone(), b"GET /api/snapshot HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(String::from_utf8_lossy(&body).contains("\"Alpha\""));

        let (code, head, _) = send_http(r.clone(), b"GET /manifest.webmanifest HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(head.contains("application/manifest+json"));

        let (code, head, body) = send_http(r.clone(), b"GET /icon.png HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(head.contains("image/png"));
        assert!(body.starts_with(b"\x89PNG"));

        let (code, _, _) = send_http(r.clone(), b"GET /nope HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 404);

        let (code, _, _) = send_http(r.clone(), b"DELETE / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 405);

        let (code, _, _) = send_http(r.clone(), b"POST /other HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}").await;
        assert_eq!(code, 404);

        let (code, _, body) = send_http(
            r.clone(),
            b"POST /api/invoke/get_snapshot HTTP/1.1\r\nHost: {HOST}\r\nX-DeskCat-Invoke: 1\r\nContent-Length: 2\r\n\r\n{}",
        )
        .await;
        assert_eq!(code, 200);
        assert_eq!(body, br#"{"ok":true}"#);

        let (code, _, _) = send_http(
            r.clone(),
            b"POST /api/invoke/quit_app HTTP/1.1\r\nHost: {HOST}\r\nX-DeskCat-Invoke: 1\r\nContent-Length: 2\r\n\r\n{}",
        )
        .await;
        assert_eq!(code, 403);

        let (code, _, _) = send_http(
            r.clone(),
            b"POST /api/invoke/update_settings HTTP/1.1\r\nHost: {HOST}\r\nX-DeskCat-Invoke: 1\r\nContent-Length: 2\r\n\r\n{}",
        )
        .await;
        assert_eq!(code, 400);

        let (code, _, _) = send_http(
            r.clone(),
            b"POST /api/invoke/get_snapshot HTTP/1.1\r\nHost: {HOST}\r\nX-DeskCat-Invoke: 1\r\nContent-Length: 20000000\r\n\r\n",
        )
        .await;
        assert_eq!(code, 413);

        let fallback = test_remote(false, false);
        let (code, _, body) = send_http(fallback.clone(), b"GET / HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 200);
        assert!(String::from_utf8_lossy(&body).contains("T3 DeskCat"));

        let (code, _, body) = send_http(fallback, b"GET /api/snapshot HTTP/1.1\r\nHost: x\r\n\r\n").await;
        assert_eq!(code, 503);
        assert_eq!(body, br#"{"loading":true}"#);
    }
    /// P2-7: same CSRF / DNS-rebinding guard as `server/http-guard.mjs`. A malicious page the phone
    /// opens can only send "simple" cross-site requests (no custom header) or rebind a hostname
    /// (wrong Host): none of those may reach `remote_invoke`.
    #[tokio::test]
    async fn invoke_requires_csrf_header_valid_host_same_origin_and_same_site() {
        let r = test_remote(true, false);
        let cases: Vec<(&str, &str, u16)> = vec![
            ("no X-DeskCat-Invoke (text/plain simple request)", "Host: {HOST}\r\n", 403),
            ("X-DeskCat-Invoke other than 1", "Host: {HOST}\r\nX-DeskCat-Invoke: yes\r\n", 403),
            ("missing Host", "X-DeskCat-Invoke: 1\r\n", 403),
            ("DNS-rebound Host", "Host: evil.example:{PORT}\r\nX-DeskCat-Invoke: 1\r\n", 403),
            ("Host on another port", "Host: 127.0.0.1:1\r\nX-DeskCat-Invoke: 1\r\n", 403),
            ("cross-origin Origin", "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nOrigin: http://evil.example\r\n", 403),
            ("https Origin", "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nOrigin: https://{HOST}\r\n", 403),
            ("Origin: null", "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nOrigin: null\r\n", 403),
            ("Sec-Fetch-Site cross-site", "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nSec-Fetch-Site: cross-site\r\n", 403),
            ("Sec-Fetch-Site same-site", "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nSec-Fetch-Site: same-site\r\n", 403),
            (
                "same-origin page fetch",
                "Host: {HOST}\r\nX-DeskCat-Invoke: 1\r\nOrigin: http://{HOST}\r\nSec-Fetch-Site: same-origin\r\n",
                200,
            ),
            ("header names are case-insensitive", "host: {HOST}\r\nx-deskcat-invoke: 1\r\n", 200),
            ("localhost alias on the same port", "Host: localhost:{PORT}\r\nX-DeskCat-Invoke: 1\r\nSec-Fetch-Site: none\r\n", 200),
        ];
        for (label, headers, want) in cases {
            let req = format!(
                "POST /api/invoke/get_snapshot HTTP/1.1\r\n{headers}Content-Type: text/plain\r\nContent-Length: 2\r\n\r\n{{}}"
            );
            let (code, _, _) = send_http(r.clone(), req.as_bytes()).await;
            assert_eq!(code, want, "{label}");
        }

        // A CORS preflight is never granted, so a cross-site page can't add the custom header.
        let (code, _, _) = send_http(
            r.clone(),
            b"OPTIONS /api/invoke/update_settings HTTP/1.1\r\nHost: {HOST}\r\nOrigin: http://evil.example\r\nAccess-Control-Request-Method: POST\r\nAccess-Control-Request-Headers: x-deskcat-invoke\r\n\r\n",
        )
        .await;
        assert_eq!(code, 405);
    }

    #[test]
    fn guard_unit_matches_node_http_guard_semantics() {
        let local: SocketAddr = "100.99.191.41:8765".parse().unwrap();
        let req = |headers: &str| format!("POST /api/invoke/x HTTP/1.1\r\n{headers}\r\n");
        assert!(validate_invoke(&req("Host: 100.99.191.41:8765\r\nX-DeskCat-Invoke: 1\r\n"), local).is_ok());
        assert!(validate_invoke(&req("Host: 127.0.0.1:8765\r\nX-DeskCat-Invoke: 1\r\n"), local).is_ok());
        assert!(validate_invoke(&req("Host: 100.99.191.41.nip.io:8765\r\nX-DeskCat-Invoke: 1\r\n"), local).is_err());
        assert!(validate_invoke(
            &req("Host: 100.99.191.41:8765\r\nX-DeskCat-Invoke: 1\r\nOrigin: http://100.99.191.41:8765/evil\r\n"),
            local
        )
        .is_err());
        assert!(validate_invoke(
            &req("Host: 100.99.191.41:8765\r\nX-DeskCat-Invoke: 1\r\nOrigin: http://100.99.191.41:8765\r\n"),
            local
        )
        .is_ok());
    }
}
