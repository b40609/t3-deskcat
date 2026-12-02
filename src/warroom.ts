import { call as invoke, isDesktop, isRemote, subscribe } from "./bridge";
import { t } from "./i18n";

/** Mirrors `warroom::WarRoomView` (Rust) and `server/warroom.mjs` (Node). */
export interface WarRoomItem {
  kind: "needs_me" | "harvestable" | "sick" | "running";
  project_id: string;
  project_name: string;
  thread_id: string;
  title: string;
  is_mainline: boolean;
  status_tag: string;
  reason: string;
  provider_instance_id: string;
  model: string;
  updated_at: string;
  open_url: string | null;
}

export interface PendingSpecItem {
  project_id: string;
  project_name: string;
  spec_id: string;
  path: string;
  passed: number;
  total: number;
  pct: number;
  next_ac: string | null;
  local_available: boolean;
}

export interface WarRoomView {
  present: boolean;
  stale: boolean;
  unsupported_schema: boolean;
  schema_version: number;
  contract_version?: string | null;
  b2_ready?: boolean;
  generated_at: string | null;
  attention: WarRoomItem[];
  running: WarRoomItem[];
  pending_specs?: PendingSpecItem[];
  sick_count: number;
  error: string | null;
  refresh?: { ok: boolean; message: string };
}

const COLLAPSE_KEY = "deskcat.warroom.collapsed";

/** Same allowlist as the Rust/Node side; checked again before opening anything. */
export function safeOpenUrl(raw: string | null | undefined): string | null {
  const url = (raw ?? "").trim();
  if (!url || url.length > 2048 || /[\s\u0000-\u001f\u007f]/.test(url)) return null;
  const lower = url.toLowerCase();
  if (lower.startsWith("https://")) {
    const rest = lower.slice(8);
    return rest && !rest.startsWith("/") ? url : null;
  }
  if (lower.startsWith("t3-thread://")) return lower.length > 12 ? url : null;
  if (lower.startsWith("t3://")) return lower.length > 5 ? url : null;
  if (lower.startsWith("http://")) {
    const rest = lower.slice(7);
    for (const host of ["127.0.0.1", "localhost"]) {
      if (rest.startsWith(host)) {
        const after = rest.slice(host.length);
        if (after === "" || /^[:/?#]/.test(after)) return url;
      }
    }
  }
  return null;
}

function esc(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "1";
  } catch {
    return false;
  }
}

function writeCollapsed(v: boolean) {
  try {
    localStorage.setItem(COLLAPSE_KEY, v ? "1" : "0");
  } catch {
    /* storage unavailable: keep in-memory state only */
  }
}

function kindLabel(kind: WarRoomItem["kind"]): string {
  switch (kind) {
    case "needs_me":
      return t("輪到你");
    case "harvestable":
      return t("可收割");
    case "sick":
      return t("異常");
    default:
      return t("在跑");
  }
}

function where(item: WarRoomItem): string {
  return [item.provider_instance_id, item.model].filter(Boolean).join(" · ");
}

function openBtn(item: WarRoomItem): string {
  const url = safeOpenUrl(item.open_url);
  if (!url) return "";
  return `<button type="button" class="wr-open" data-url="${esc(url)}" title="${esc(t("開啟對話"))}">${esc(t("開"))}</button>`;
}

function attentionRow(item: WarRoomItem): string {
  const title = item.title && item.title !== item.project_name ? item.title : "";
  const meta = [item.reason, where(item)].filter(Boolean).join(" · ");
  return `<li class="wr-row wr-${esc(item.kind)}">
    <span class="wr-dot" aria-hidden="true"></span>
    <div class="wr-main">
      <div class="wr-line1"><span class="wr-proj">${esc(item.project_name)}</span>${
        item.is_mainline ? `<span class="wr-tag">${esc(t("主線"))}</span>` : ""
      }${title ? `<span class="wr-title">${esc(title)}</span>` : ""}</div>
      <div class="wr-line2"><span class="wr-kind">${esc(kindLabel(item.kind))}</span>${meta ? ` · ${esc(meta)}` : ""}</div>
    </div>
    ${openBtn(item)}
  </li>`;
}

function runningRow(item: WarRoomItem): string {
  const label = [item.project_name, item.title && item.title !== item.project_name ? item.title : ""].filter(Boolean).join(" / ");
  const meta = where(item);
  return `<li class="wr-run-row"><span class="wr-run-name">${esc(label)}</span>${
    meta ? `<span class="wr-run-meta">${esc(meta)}</span>` : ""
  }${openBtn(item)}</li>`;
}

function specRow(item: PendingSpecItem): string {
  const label = item.spec_id || item.path || "Spec";
  const progress = `${item.passed}/${item.total} (${item.pct}%)`;
  const sub = [progress, item.next_ac ? `${t("下一項")} ${item.next_ac}` : ""].filter(Boolean).join(" · ");
  const canLaunch = !isRemote && item.local_available !== false;
  return `<li class="wr-row wr-spec">
    <span class="wr-dot" aria-hidden="true"></span>
    <div class="wr-main">
      <div class="wr-line1"><span class="wr-proj">${esc(item.project_name)}</span><span class="wr-tag">${esc(t("待落地"))}</span><span class="wr-title">${esc(label)}</span></div>
      <div class="wr-line2"><span class="wr-kind">${esc(sub)}</span></div>
    </div>
    ${
      canLaunch
        ? `<button type="button" class="wr-launch" data-project="${esc(item.project_id)}" data-spec="${esc(
            item.spec_id,
          )}" data-ac="${esc(item.next_ac ?? "")}" title="${esc(t("開啟指揮中心建立 Worktree 派工"))}">${esc(t("派工"))}</button>`
        : ""
    }
  </li>`;
}

let lastWarRoomView: WarRoomView | null = null;

export function expandWarRoom(root: HTMLElement) {
  writeCollapsed(false);
  if (lastWarRoomView) {
    renderWarRoom(root, lastWarRoomView);
  }
}

export function renderWarRoom(root: HTMLElement, view: WarRoomView | null) {
  if (!view || !view.present) {
    root.hidden = true;
    root.innerHTML = "";
    return;
  }
  root.hidden = false;
  const collapsed = readCollapsed();
  const needs = view.attention.filter((i) => i.kind !== "sick");
  const specs = Array.isArray(view.pending_specs) ? view.pending_specs : [];
  const sickInAttention = view.attention.filter((i) => i.kind === "sick").length;
  const sick = Math.max(view.sick_count, sickInAttention);
  const summary = [
    needs.length ? t("輪到你 {n}").replace("{n}", String(needs.length)) : t("沒有等你的事"),
    specs.length ? `${t("待落地")} ${specs.length}` : "",
    view.running.length ? t("在跑 {n}").replace("{n}", String(view.running.length)) : "",
    sick ? t("異常 {n}").replace("{n}", String(sick)) : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const notes: string[] = [];
  if (view.unsupported_schema) notes.push(t("快照版本過新，請更新"));
  if (view.schema_version >= 2 && view.b2_ready === false) notes.push(t("B2 未計算（請升級或重啟採集器）"));
  if (view.stale) notes.push(t("顯示舊快照"));
  if (view.refresh && !view.refresh.ok) notes.push(`${t("刷新失敗")}：${view.refresh.message}`);
  const running = view.running.length
    ? `<details class="wr-running"><summary>${esc(t("在跑（{n}）").replace("{n}", String(view.running.length)))}</summary><ul>${view.running
        .map(runningRow)
        .join("")}</ul></details>`
    : "";
  const listRows = [...needs.map(attentionRow), ...specs.slice(0, 4).map(specRow)].join("");
  root.innerHTML = `
    <div class="group-header wr-header">
      <button type="button" class="wr-toggle" aria-expanded="${collapsed ? "false" : "true"}">
        <svg class="wr-chev" aria-hidden="true"><use href="#i-chev" /></svg>
        <span>${esc(t("平行戰情台"))}</span>
        <span class="wr-summary">${esc(summary)}</span>
      </button>
      <div class="wr-actions">
        <button type="button" class="wr-cockpit" title="${esc(t("開啟 OmniKit 指揮中心"))}">${esc(t("指揮台"))}</button>
        ${isRemote ? "" : `<button type="button" class="wr-refresh" title="${esc(t("重新收集 OmniKit 快照"))}">${esc(t("刷新"))}</button>`}
      </div>
    </div>
    <div class="wr-body"${collapsed ? " hidden" : ""}>
      ${notes.map((n) => `<div class="wr-note">${esc(n)}</div>`).join("")}
      ${listRows ? `<ul class="wr-list">${listRows}</ul>` : ""}
      ${running}
    </div>`;
}

export async function setupWarRoom(root: HTMLElement) {
  const paint = (v: WarRoomView | null) => {
    lastWarRoomView = v;
    renderWarRoom(root, v);
  };
  root.addEventListener("click", async (ev) => {
    const target = ev.target as HTMLElement;
    const open = target.closest<HTMLButtonElement>(".wr-open");
    if (open) {
      const url = safeOpenUrl(open.dataset.url);
      if (!url) return;
      if (isDesktop) {
        await invoke("open_omnikit_url", { url }).catch(() => {});
      } else {
        window.open(url, "_blank", "noopener,noreferrer");
      }
      return;
    }
    const launch = target.closest<HTMLButtonElement>(".wr-launch");
    if (launch) {
      const projectId = launch.dataset.project || "";
      const specId = launch.dataset.spec || "";
      const nextAc = launch.dataset.ac || "";
      if (isDesktop) {
        await invoke("open_cockpit", { tab: "overview", projectId, specId, nextAc }).catch(() => {});
      } else {
        window.location.href = `/cockpit.html?tab=overview&project=${encodeURIComponent(projectId)}`;
      }
      return;
    }
    if (target.closest(".wr-cockpit")) {
      if (isDesktop) {
        await invoke("open_cockpit", { tab: "overview" }).catch(() => {});
      } else {
        window.location.href = "/cockpit.html";
      }
      return;
    }
    if (target.closest(".wr-toggle")) {
      writeCollapsed(!readCollapsed());
      renderWarRoom(root, lastWarRoomView);
      return;
    }
    const refresh = target.closest<HTMLButtonElement>(".wr-refresh");
    if (refresh) {
      refresh.disabled = true;
      refresh.textContent = t("收集中…");
      try {
        paint(await invoke<WarRoomView>("refresh_omnikit_warroom"));
      } catch {
        renderWarRoom(root, lastWarRoomView);
      }
    }
  });
  await subscribe<WarRoomView>("omnikit-warroom", paint, { cmd: "get_omnikit_warroom", everyMs: 30000 });
  try {
    paint(await invoke<WarRoomView>("get_omnikit_warroom"));
  } catch {
    paint(null);
  }
}
