import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

/**
 * One way to talk to the app from any page, whether it runs inside:
 * 1. Tauri desktop app (native Tauri IPC),
 * 2. Signed local desktop HUD WebView2 host (`127.0.0.1` + `chrome.webview.postMessage`),
 * 3. Local desktop browser (`127.0.0.1` / `localhost` -> full desktop settings), or
 * 4. Remote phone browser over Tailscale (`100.64.0.0/10` -> `isRemote = true`).
 */

type HostWindow = Window & {
  __TAURI_INTERNALS__?: unknown;
  __DESKCAT_DESKTOP__?: unknown;
  chrome?: { webview?: { postMessage?: (msg: unknown) => void } };
};

const win = window as unknown as HostWindow;

export const isTauri = Boolean(win.__TAURI_INTERNALS__);
export const hasWebViewHost = !isTauri && Boolean(win.chrome?.webview?.postMessage);
const isLoopbackHost =
  window.location.hostname === "127.0.0.1" ||
  window.location.hostname === "localhost" ||
  window.location.hostname === "[::1]";
const desktopQuery = new URLSearchParams(window.location.search).get("host") === "desktop";

/** True when running on the user's own PC (Tauri, local WebView2 HUD host, or loopback browser). */
export const isDesktop = isTauri || hasWebViewHost || Boolean(win.__DESKCAT_DESKTOP__) || desktopQuery || isLoopbackHost;

/** True only when viewed remotely (e.g. phone over Tailscale or fixture phone test). */
export const isRemote = !isDesktop;

export function postHostMessage(msg: Record<string, unknown>): boolean {
  if (!hasWebViewHost) return false;
  try {
    win.chrome!.webview!.postMessage!(JSON.stringify(msg));
    return true;
  } catch {
    return false;
  }
}

const ACTION_TOKEN_KEY = "deskcat.mobileActionToken";

/** Desktop-issued pairing token that unlocks authorized mobile actions (dispositions & official quota refresh). */
export function getActionToken(): string {
  try {
    return window.localStorage.getItem(ACTION_TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

export function setActionToken(token: string | null): void {
  try {
    if (token) window.localStorage.setItem(ACTION_TOKEN_KEY, token);
    else window.localStorage.removeItem(ACTION_TOKEN_KEY);
  } catch {}
}

/** Captures `#pair=<token>` from the URL hash, persists it, and scrubs the hash from history. */
export function capturePairingFromHash(): boolean {
  const m = /(?:^|[#&])pair=([A-Za-z0-9_-]{32,128})/.exec(window.location.hash);
  if (!m) return false;
  setActionToken(m[1]);
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}

export class RemoteError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (isTauri) return invoke<T>(cmd, args);
  if (cmd === "hide_panel") {
    postHostMessage({ type: "hide_panel" });
    return null as T;
  }
  if (cmd === "set_panel_pinned") {
    postHostMessage({ type: "set_panel_pinned", pinned: Boolean(args?.pinned) });
  }
  if (cmd === "set_pet_privacy_shield") {
    const active = Boolean(args?.active);
    postHostMessage({ type: "pet_privacy_shield", active });
    if (!isRemote) {
      await fetch("/api/invoke/set_pet_privacy_shield", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1" },
        body: JSON.stringify({ active }),
        cache: "no-store",
      }).catch(() => {});
    }
    return null as T;
  }
  if (cmd === "open_cockpit" && hasWebViewHost) {
    postHostMessage({
      type: "open_cockpit",
      tab: args?.tab ?? "",
      projectId: args?.projectId ?? "",
      specId: args?.specId ?? "",
      nextAc: args?.nextAc ?? "",
    });
    return { ok: true } as T;
  }
  const headers: Record<string, string> = { "Content-Type": "application/json", "X-DeskCat-Invoke": "1" };
  if (
    cmd.includes("disposition") ||
    cmd === "get_snapshot" ||
    cmd === "refresh_now" ||
    cmd === "rescan_accounts" ||
    cmd === "update_settings" ||
    cmd === "clear_custom_images" ||
    cmd === "refresh_official_agy_quota" ||
    cmd === "logout_agy_profile" ||
    cmd === "get_auto_relay_status" ||
    cmd === "set_auto_relay_enabled"
  ) {
    const token = getActionToken();
    if (token) headers["X-DeskCat-Action-Token"] = token;
  }
  const r = await fetch(`/api/invoke/${encodeURIComponent(cmd)}`, {
    method: "POST",
    headers,
    body: JSON.stringify(args ?? {}),
    cache: "no-store",
  });
  if (!r.ok) throw new RemoteError((await r.text().catch(() => "")) || `HTTP ${r.status}`, r.status);
  const data = (await r.json()) as T;
  if (
    hasWebViewHost &&
    (cmd === "update_settings" || cmd === "clear_custom_images" || cmd === "refresh_now" || cmd === "rescan_accounts")
  ) {
    postHostMessage({ type: "settings_updated" });
  }
  return data;
}

/**
 * Saves a settings change. Web, WebView2 host, and phone send only the changed keys (`patch`) so a
 * stale window or the phone can never roll back fields another device just edited (P2-3); the
 * server merges them (per account id for `accountPrefs`). The native Tauri command still takes the
 * whole object (`full`), which Tauri windows keep fresh through `snapshot-updated` events.
 */
export function saveSettings<T>(patch: Record<string, unknown>, full: Record<string, unknown>): Promise<T> {
  return isTauri ? call<T>("update_settings", { newSettings: full }) : call<T>("update_settings", { patch });
}

/**
 * Tauri: a Tauri event. Web/WebView2 host: polls `pollCmd` every `everyMs` while
 * visible so callers handle both identically.
 */
export async function subscribe<T>(
  event: string,
  cb: (payload: T) => void,
  poll?: { cmd: string; everyMs: number },
): Promise<() => void> {
  if (isTauri) return listen<T>(event, (e) => cb(e.payload));
  if (!poll) return () => {};
  const tick = () => {
    if (document.hidden) return;
    call<T>(poll.cmd).then((v) => v != null && cb(v)).catch(() => {});
  };
  const id = window.setInterval(tick, poll.everyMs);
  const onVis = () => !document.hidden && tick();
  document.addEventListener("visibilitychange", onVis);
  return () => {
    window.clearInterval(id);
    document.removeEventListener("visibilitychange", onVis);
  };
}
