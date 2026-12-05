import { call as invoke, isTauri } from "./bridge";
import { t } from "./i18n";

/** Mirrors `getStatus()` in `server/auto-relay.mjs`. The web server never sends webhook URLs. */
export interface RelayExecutor {
  id: string;
  label: string;
  lastOkAt: string | null;
  lastFailAt: string | null;
  fails: number;
  coolingDown: boolean;
}

export interface RelayEvent {
  at: string;
  title?: string;
  from?: string;
  to?: string;
  status: string;
  reason?: string;
  resolvedInstance?: string | null;
  executorLabel?: string;
  attempts?: { executorId: string; at: string; error?: string }[];
}

export interface RelayStatus {
  enabled: boolean;
  configured: boolean;
  executors?: RelayExecutor[];
  inFlight?: number;
  needsManual?: number;
  projectCount?: number;
  lastThreadsSeen?: number;
  lastScanAt: string | null;
  lastError: string | null;
  recentEvents?: RelayEvent[];
  /** False for a phone that is not paired with the `set_auto_relay_enabled` scope (server answers 403). */
  canToggle?: boolean;
}

const COLLAPSE_KEY = "deskcat.relay.collapsed";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) !== "0";
  } catch {
    return true;
  }
}

function writeCollapsed(v: boolean) {
  try {
    localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0");
  } catch {
    /* storage blocked: keep the default */
  }
}

function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

function ago(iso: string | null | undefined): string {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "";
  const min = Math.floor((Date.now() - ms) / 60000);
  if (min < 1) return t("剛剛");
  if (min < 60) return t("{m} 分鐘前", { m: min });
  return t("{h} 小時前", { h: Math.floor(min / 60) });
}

/** Account ids read better without the provider prefix: antigravity_alpha -> alpha. */
function shortId(id: string | null | undefined): string {
  return (id || "").replace(/^antigravity_/, "");
}

function eventStatus(ev: RelayEvent): { text: string; cls: string } {
  switch (ev.status) {
    case "relayed":
      return { text: t("已換號續跑"), cls: "ok" };
    case "dispatched":
      return { text: t("處理中"), cls: "busy" };
    case "resolved":
      return { text: t("已由他處處理"), cls: "muted" };
    case "needs_manual":
      return {
        text: ev.reason === "no_target"
          ? t("沒有可換的帳號")
          : ev.reason === "switched_not_resumed"
            ? t("已換號，需手動續跑")
            : t("需要手動換號"),
        cls: "bad",
      };
    default:
      return { text: ev.status, cls: "muted" };
  }
}

function summary(s: RelayStatus): string {
  if (!s.configured) return t("尚未設定接力執行器");
  if (!s.enabled) return t("手動：額度用完要自己換帳號");
  const exs = s.executors || [];
  const ready = exs.filter((e) => !e.coolingDown).length;
  const parts = [t("自動：換同模型帳號續跑"), t("執行器 {ready}/{all} 待命", { ready, all: exs.length })];
  const scanned = ago(s.lastScanAt);
  if (scanned) parts.push(t("{t}掃描", { t: scanned }));
  return parts.join(" · ");
}

export function renderRelay(root: HTMLElement, s: RelayStatus | null, error = "") {
  if (!s) {
    root.hidden = true;
    root.innerHTML = "";
    return;
  }
  root.hidden = false;
  const collapsed = readCollapsed();
  const exs = s.executors || [];
  const notes: string[] = [];
  if (error) notes.push(`<div class="notice notice-bad">${esc(error)}</div>`);
  if (s.enabled && (s.needsManual || 0) > 0) {
    notes.push(`<div class="notice notice-bad">${esc(t("有 {n} 條對話自動接力失敗，需要手動換帳號", { n: s.needsManual || 0 }))}</div>`);
  }
  if (s.enabled && exs.length > 0 && exs.every((e) => e.coolingDown)) {
    notes.push(`<div class="notice notice-bad">${esc(t("所有執行器都剛失敗過，接力可能停擺"))}</div>`);
  }
  if (s.enabled && s.lastError) notes.push(`<div class="notice">${esc(t("掃描錯誤：{e}", { e: s.lastError }))}</div>`);

  const execRows = exs
    .map((e, i) => {
      const state = e.coolingDown
        ? t("冷卻中（失敗 {n} 次）", { n: e.fails })
        : e.lastOkAt
          ? t("正常，{t}成功", { t: ago(e.lastOkAt) })
          : t("待命");
      return `<li class="rl-item"><span class="rl-name">${i + 1}. ${esc(e.label)}</span><span class="rl-meta ${e.coolingDown ? "bad" : "ok"}">${esc(state)}</span></li>`;
    })
    .join("");
  const events = (s.recentEvents || []).slice(0, 5);
  const eventRows = events
    .map((ev) => {
      const st = eventStatus(ev);
      const route = `${shortId(ev.from)} → ${shortId(ev.resolvedInstance || ev.to)}`;
      return `<li class="rl-item"><span class="rl-name">${esc(ev.title || "")}</span><span class="rl-meta">${esc(route)} · ${esc(ago(ev.at))}</span><span class="rl-status ${st.cls}">${esc(st.text)}</span></li>`;
    })
    .join("");

  root.innerHTML = `
    ${notes.join("")}
    <div class="list">
      <label class="row rl-row">
        <span class="rl-text">
          <span class="rl-title">${esc(t("Antigravity 自動接力"))}</span>
          <small class="row-hint">${esc(summary(s))}</small>
        </span>
        <input type="checkbox" class="switch rl-switch" aria-label="${esc(t("自動接力開關"))}"${s.enabled ? " checked" : ""}${s.configured && s.canToggle !== false ? "" : " disabled"}${s.canToggle === false ? ` title="${esc(t("需先在桌機配對才能切換"))}"` : ""} />
      </label>
      ${
        exs.length || events.length
          ? `<button type="button" class="row rl-toggle" aria-expanded="${collapsed ? "false" : "true"}">
        <span class="row-hint">${esc(collapsed ? t("看執行器與接力紀錄") : t("收合"))}</span>
        <svg class="rl-chev" aria-hidden="true"><use href="#i-chev" /></svg>
      </button>`
          : ""
      }
      <div class="rl-body"${collapsed ? " hidden" : ""}>
        ${execRows ? `<div class="rl-sub">${esc(t("執行器（依序接手，任一家沒額度就換下一棒）"))}</div><ul class="rl-list">${execRows}</ul>` : ""}
        ${eventRows ? `<div class="rl-sub">${esc(t("最近接力"))}</div><ul class="rl-list">${eventRows}</ul>` : ""}
      </div>
    </div>`;
}

const POLL_MS = 20_000;

export async function setupRelay(root: HTMLElement) {
  // The relay monitor runs only in the web server, never in the Tauri app: keep the card hidden there.
  if (isTauri) {
    paintHidden(root);
    return;
  }
  let last: RelayStatus | null = null;
  let busy = false;
  // Every request takes a ticket when it leaves. An answer is painted only if no newer answer was
  // painted and no switch started after it left: an older answer never paints over a newer state,
  // whichever order the answers land in.
  let ticket = 0;
  let painted = 0;
  let switchTicket = 0;
  const paint = (v: RelayStatus | null, error = "") => {
    last = v;
    renderRelay(root, v, error);
  };
  const poll = async () => {
    if (document.hidden || busy) return;
    const mine = ++ticket;
    try {
      const v = await invoke<RelayStatus>("get_auto_relay_status");
      if (v && !busy && mine > painted && mine > switchTicket) {
        painted = mine;
        paint(v);
      }
    } catch {
      /* keep the last view (or the hidden card); the next poll tries again */
    }
  };
  root.addEventListener("change", async (ev) => {
    const input = ev.target as HTMLInputElement;
    if (!input.classList.contains("rl-switch") || busy) return;
    busy = true;
    const mine = ++ticket;
    switchTicket = mine;
    input.disabled = true;
    try {
      const v = await invoke<RelayStatus>("set_auto_relay_enabled", { enabled: input.checked });
      painted = Math.max(painted, mine);
      paint(v);
    } catch (err) {
      paint(last, t("切換失敗：{e}", { e: err instanceof Error ? err.message : String(err) }));
    } finally {
      busy = false;
    }
  });
  root.addEventListener("click", (ev) => {
    if (!(ev.target as HTMLElement).closest(".rl-toggle")) return;
    writeCollapsed(!readCollapsed());
    renderRelay(root, last);
  });
  // Polling starts whatever the first answer is: a server that was briefly away shows the card
  // once it answers again.
  window.setInterval(() => void poll(), POLL_MS);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void poll();
  });
  await poll();
}

function paintHidden(root: HTMLElement) {
  renderRelay(root, null);
}
