import { call, getActionToken, isDesktop, isRemote, isTauri, RemoteError, saveSettings, setActionToken, subscribe } from "./bridge";
import { setLang } from "./i18n";
import type { AccountQuota, AppSettings, DashboardSnapshot } from "./types";
import { quotaRowView, tightestWindow } from "../shared/cockpit-quota.mjs";
import { dispositionKey as sharedDispositionKey } from "../shared/disposition-key.mjs";
import { safeOpenUrl } from "./warroom";

type TabKey = "overview" | "previews" | "memory" | "workbench" | "dispatch" | "doctor";

interface PreviewItem {
  id: string;
  label?: string;
  group?: string;
  entry?: string;
  url?: string;
  desc?: string;
  is_baseline?: boolean;
  similar_to?: string[];
}

interface PreviewDecision {
  rev?: number;
  action?: string;
  status?: string;
  picked_ids?: string[];
  rejected_ids?: string[];
  item_notes?: Record<string, string>;
  note?: string;
  decided_at?: string;
  resolved_at?: string | null;
}

interface PreviewPack {
  id: string;
  project_id?: string;
  title?: string;
  summary?: string;
  question?: string;
  kind?: string;
  status?: string;
  default_viewport?: string;
  baseline?: string | null;
  allow_google_fonts?: boolean;
  updated_at?: string;
  rel_dir?: string;
  index_url?: string;
  items?: PreviewItem[];
  item_count?: number;
  decision?: PreviewDecision | null;
}

interface ProjectPreviews {
  packs?: PreviewPack[];
  pending_count?: number;
  total_count?: number;
}

interface DeferredThreadItem {
  kind?: string;
  project_id?: string;
  project_name?: string;
  thread_id?: string;
  title?: string;
  is_mainline?: boolean;
  status_tag?: string;
  reason?: string;
  manual_deferred?: boolean;
  provider_instance_id?: string;
  model?: string;
  updated_at?: string;
  open_url?: string | null;
}

interface QuotaWindowPair {
  five_hour_remaining_pct?: number | null;
  five_hour_resets_at?: string | null;
  weekly_remaining_pct?: number | null;
  weekly_resets_at?: string | null;
  stale?: boolean;
  quota_state?: string;
}

interface SpecEntry {
  id?: string;
  path?: string;
  status?: string;
  total?: number;
  passed?: number;
  pct?: number;
  next_ac?: string | null;
}

interface B2ProjectHealth {
  specs?: {
    status?: string;
    reason?: string;
    total_specs?: number;
    legacy_specs?: number;
    invalid_specs?: number;
    items_total?: number;
    items_passed?: number;
    overall_pct?: number;
    specs?: SpecEntry[];
  };
  now?: {
    status?: string;
    reason?: string;
    bytes?: number;
    limit?: number;
    over?: boolean;
    managed_block?: string;
    archive_count?: number;
  };
  mem?: {
    status?: string;
    reason?: string;
    decisions_active?: number;
    decisions_proposed?: number;
    lint_errors?: number;
    source_digest?: string;
    hot_bytes?: number;
    index_present?: boolean;
    index_stale?: boolean;
  };
  rules_bridge?: {
    status?: string;
    reason?: string;
    state?: string;
    agents_bytes?: number;
    claude_bytes?: number;
  };
  considered?: {
    status?: string;
    reason?: string;
    open?: number;
    items?: Array<{ id?: string; date?: string; title?: string; reason?: string; revisit_when?: string }>;
  };
}

interface InboxItem {
  item_id?: string | number;
  source?: string;
  title?: string;
  url?: string;
  kept?: boolean;
  lenses?: string[];
  decision?: string;
  trigger_when?: string;
  eval_status?: string;
  target_project?: string;
}

interface CockpitSnapshot {
  exists: boolean;
  corrupted: boolean;
  stale: boolean;
  schema_version: number | null;
  contract_version: string | null;
  b2_ready: boolean;
  writer?: { name?: string; code_rev?: string; contract_version?: string } | null;
  generated_at?: string | null;
  generated_local?: string | null;
  error?: string | null;
  refresh?: { ok: boolean; message: string };
  attention_queue?: Array<Record<string, unknown>>;
  running_threads?: Array<Record<string, unknown>>;
  deferred_threads?: DeferredThreadItem[];
  sick_threads?: Array<Record<string, unknown>>;
  previews_summary?: { pending_count?: number; total_count?: number };
  projects?: Array<{
    id?: string;
    name?: string;
    path?: string;
    lane?: string;
    lane_label?: string;
    local_available?: boolean;
    primary_t3_url?: string | null;
    primary_t3_reason?: string | null;
    git?: { branch?: string; dirty?: boolean; ahead?: number; behind?: number };
    mainline?: { title?: string; open_url?: string; status_tag?: string };
    previews?: ProjectPreviews;
  }>;
  b2?: {
    generated_at?: string;
    projects?: Record<string, B2ProjectHealth>;
    omnikeep_inbox?: {
      status?: string;
      reason?: string;
      live_total?: number;
      kept_total?: number;
      must_total?: number;
      ledger_total?: number;
      ledger_bad_lines?: number;
      ledger_by_disposition?: Record<string, number>;
      items?: InboxItem[];
    };
    accounts_summary?: {
      status?: string;
      reason?: string;
      accounts?: Array<{
        instance?: string;
        provider?: string;
        buckets?: Record<string, QuotaWindowPair>;
        observed_at?: string | null;
        source?: string | null;
        rejection?: { at?: string; resets_at?: string | null; resets_at_source?: string | null; bucket?: string | null; active?: boolean; source?: string; model?: string } | null;
        used_pct?: number | null;
        resets_at?: string | null;
      }>;
    };
  } | null;
  patches?: Array<Record<string, string>>;
  legacy_server?: {
    port: number;
    listening: boolean;
    watchdog_installed?: boolean;
    periodic_collector_active?: boolean;
  };
}

/** server 的慢指令先回上一份結果時會帶這幾個欄位（見 server/cockpit.mjs swrRead）。 */
interface SwrMeta {
  cached_at?: string;
  stale?: boolean;
  refreshing?: boolean;
  refresh_error?: string;
}

interface DoctorPayload extends SwrMeta {
  ok: boolean;
  error: string | null;
  counts: { ok: number; warn: number; fail: number; unknown: number };
  rows: Array<{ area: string; agent: string; item: string; status: string; detail: string }>;
  startup_budget?: Array<{ area: string; agent: string; item: string; status: string; detail: string }>;
  self_evolution?: Array<{ area: string; agent: string; item: string; status: string; detail: string }>;
  rules_rows?: Array<{ area: string; agent: string; item: string; status: string; detail: string }>;
}

interface WorkbenchPayload extends SwrMeta {
  ok: boolean;
  error?: string | null;
  active_profile?: string;
  done_check?: string;
  presets?: Array<Record<string, unknown>> | Record<string, unknown>;
  items?: Array<Record<string, unknown>>;
  budget?: Record<
    string,
    { tokens?: number; percent_of_200k?: number; level?: string; warn_at?: number; danger_at?: number }
  >;
}

interface DispatchStatsPayload extends SwrMeta {
  ok: boolean;
  error?: string | null;
  stats?: {
    total?: number;
    judged?: number;
    clean_judged?: number;
    clean_table?: Array<{
      level?: string;
      model?: string;
      thinking?: string;
      n?: number;
      ok?: number;
      model_ok_rate?: number | null;
      low_sample?: boolean;
      ceiling_warn?: boolean;
      median_duration_sec?: number | null;
    }>;
    verify_summary?: {
      reviewer_total?: number;
      evaluated_n?: number;
      caught_n?: number;
      catch_rate?: number | null;
    };
    infra_summary?: Record<string, unknown>;
    trials?: Array<Record<string, unknown>> | Record<string, unknown>;
  } | null;
  due_cards?: Array<Record<string, unknown>>;
  pending_cards?: Array<Record<string, unknown>>;
}

interface MemSearchPayload {
  ok: boolean;
  error?: string | null;
  hot?: string;
  items?: Array<{
    doc_id?: string;
    project_id?: string;
    kind?: string;
    status?: string;
    title?: string;
    why?: string;
    revisit_when?: string;
    valid_from?: string;
    tree_context?: string;
    snippet?: string;
    score?: number;
  }>;
}

const W4_UNCOMPUTED_MSG = "未計算（請升級或重啟採集器）";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

const esc = (raw: unknown): string =>
  String(raw ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const finiteNum = (v: unknown, fallback = 0): number =>
  typeof v === "number" && Number.isFinite(v) ? v : fallback;

const cleanArr = <T>(v: unknown): T[] =>
  Array.isArray(v) ? (v.filter((x) => x != null && typeof x === "object") as T[]) : [];

let activeTab: TabKey = "overview";
let focusProjectId = "";
let pendingLaunch: { projectId: string; specId: string; nextAc: string } | null = null;
let cockpitSnap: CockpitSnapshot | null = null;
let doctorData: DoctorPayload | null = null;
let workbenchData: WorkbenchPayload | null = null;
let dispatchData: DispatchStatsPayload | null = null;
let appSettings: AppSettings | null = null;
/** DeskCat 面板快照的帳號（逐視窗額度）；指揮台的 Claude／Codex 額度列用它標出是哪個視窗。 */
let deskAccounts: AccountQuota[] = [];
let toastTimer: number | undefined;
let deferredDrawerOpen = false;
const deferInflight = new Set<string>();
let tauriPreviewsFallbackNotice: { projectId: string } | null = null;

type PreviewDraft = {
  picked: Set<string>;
  rejected: Set<string>;
  itemNotes: Record<string, string>;
  note: string;
  action: string;
  group: string;
  hideRejected: boolean;
};

const PV_ACTION_LABEL: Record<string, string> = {
  use: "採用選定版本",
  mix: "混搭多版修改",
  regenerate: "依備註重產",
  reject: "全部退回重做",
  acknowledge: "確認已閱",
};

const PV_STATUS_LABEL: Record<string, string> = {
  pending: "待挑選",
  decided: "已拍板",
  resolved: "已結案",
  archived: "已歸檔",
};

const PV_KIND_LABEL: Record<string, string> = {
  variants: "多版比較",
  "before-after": "前後對照",
  report: "靜態報告",
  "screenshot-check": "截圖核對",
};

const previewDrafts = new Map<string, PreviewDraft>();
const previewArchivedOpen = new Set<string>();
const previewSaving = new Set<string>();
let previewProjectFilter = "";
let previewDialogState: {
  open: boolean;
  pid: string;
  packId: string;
  mode: "single" | "compare";
  viewport: "desktop" | "phone";
  activeId: string;
  compareIds: string[];
} = { open: false, pid: "", packId: "", mode: "single", viewport: "desktop", activeId: "", compareIds: [] };

// ------------------------------------------------------------------ 待決處置（認領／待跟進），手機配對單一動作
type DispositionRecord = {
  key: string;
  state: "claim" | "follow_up";
  state_label?: string;
  rev?: number;
  updated_at?: string;
  by?: string;
};
type DispositionReceipt = {
  ok: boolean;
  receipt_id: string;
  request_id: string;
  key: string;
  state: string | null;
  state_label: string;
  rev: number;
  changed: boolean;
  at: string;
  by: string;
  effect: string;
  replayed: boolean;
};
type PairingView = { url: string; qrSvg: string; expires_at: string };
let dispositions = new Map<string, DispositionRecord>();
let dispositionCanWrite = false;
let dispositionEffect = "";
let dispositionError = "";
let pairingView: PairingView | null = null;
type PairingStatus = { paired: boolean; expires_at: string | null };
// 桌機重開後 pairingView 會消失；靠伺服器的配對狀態仍能顯示「已配對」與撤銷鈕。
let pairingStatus: PairingStatus | null = null;
const lastReceipts = new Map<string, DispositionReceipt>();
const dispositionInflight = new Set<string>();
const DISPOSABLE_KINDS = new Set(["needs_me", "harvestable", "sick"]);

function capturePairingFromHash(): boolean {
  const m = /(?:^|[#&])pair=([A-Za-z0-9_-]{32,128})/.exec(window.location.hash);
  if (!m) return false;
  setActionToken(m[1]);
  history.replaceState(null, "", window.location.pathname + window.location.search);
  return true;
}
capturePairingFromHash();
// 指揮台已開著時在同一分頁開配對連結只會觸發 hashchange、不會重新載入，也要吃進 token 並刷新處置權限。
window.addEventListener("hashchange", () => {
  if (!capturePairingFromHash()) return;
  void loadDispositions().then(() => {
    if (activeTab === "overview") renderOverviewPane();
  });
});

const dispositionKey = (item: Record<string, unknown>) => sharedDispositionKey(item.kind, item.project_id, item.thread_id);

function newRequestId(): string {
  const b = new Uint8Array(12);
  crypto.getRandomValues(b); // works on plain-http Tailscale origins (randomUUID does not)
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function loadDispositions() {
  const pairing = !isRemote && !isTauri ? call<PairingStatus>("get_mobile_action_pairing").catch(() => null) : null;
  try {
    const r = await call<{ effect: string; can_write: boolean; records: DispositionRecord[] }>("get_omnikit_dispositions");
    dispositions = new Map((r.records ?? []).map((x) => [x.key, x]));
    dispositionCanWrite = Boolean(r.can_write);
    dispositionEffect = r.effect || "";
    dispositionError = "";
  } catch (err) {
    dispositionCanWrite = false;
    dispositionError = (err as Error).message || "讀取處置紀錄失敗";
  }
  if (pairing) pairingStatus = await pairing;
  const badge = document.getElementById("remote-badge");
  if (badge && isRemote) badge.textContent = dispositionCanWrite ? "Tailscale · 已配對，可處置待決" : "Tailscale 唯讀檢視";
}

function renderDispositionPill(key: string): string {
  const rec = dispositions.get(key);
  if (!rec) return "";
  const who = rec.by === "phone" ? "手機" : "桌機";
  return `<span class="pill ${rec.state === "claim" ? "pill-good" : "pill-warn"}" data-disp-state="${esc(key)}">${esc(
    rec.state_label || (rec.state === "claim" ? "已認領" : "待跟進"),
  )}・${who} ${esc(fmtShortTime(rec.updated_at))}</span>`;
}

function renderDispositionControls(item: Record<string, unknown>, key: string): string {
  if (!DISPOSABLE_KINDS.has(String(item.kind ?? "")) || !item.project_id) return "";
  if (!dispositionCanWrite) {
    return isRemote ? `<span class="meta-text">${getActionToken() ? "配對已失效" : "處置需先配對"}</span>` : "";
  }
  const rec = dispositions.get(key);
  const busy = dispositionInflight.has(key);
  const attrs = `data-disp-kind="${esc(item.kind)}" data-disp-project="${esc(item.project_id)}" data-disp-thread="${esc(
    item.thread_id ?? "",
  )}" data-disp-key="${esc(key)}"${busy ? " disabled" : ""}`;
  const btn = (action: string, label: string, cls: string) =>
    `<button type="button" class="btn ${cls} btn-sm" data-disp-action="${action}" ${attrs}>${label}</button>`;
  const receipt = lastReceipts.get(key);
  return [
    rec?.state !== "claim" ? btn("claim", "認領", "btn-primary") : "",
    rec?.state !== "follow_up" ? btn("follow_up", "標為待跟進", "btn-subtle") : "",
    rec ? btn("clear", "撤銷處置", "btn-subtle") : "",
    receipt
      ? `<span class="meta-text" data-disp-receipt="${esc(key)}">回執 ${esc(receipt.receipt_id)}${
          receipt.replayed ? "（重送，未重複生效）" : receipt.changed ? "" : "（狀態未變）"
        }</span>`
      : "",
  ].join("");
}

function renderDispositionNotice(): string {
  const pairBox = pairingView
    ? `<div class="spec-callout" data-pair-box>
        <div class="spec-callout-info" style="align-items:flex-start">
          <span style="width:168px;max-width:100%;flex:none">${pairingView.qrSvg}</span>
          <span class="meta-text" style="overflow-wrap:anywhere">用手機相機掃描，或在手機開：<code>${esc(pairingView.url)}</code><br />
          有效到 ${esc(fmtShortTime(pairingView.expires_at))}。這組配對只放行「認領／標為待跟進／撤銷處置」，不能派工或刷新；重新產生會讓舊配對失效。</span>
        </div>
        <button type="button" class="btn btn-subtle btn-sm" data-pair-revoke>撤銷手機配對</button>
      </div>`
    : "";
  const pairBtn =
    !isRemote && !isTauri
      ? `<button type="button" class="btn btn-subtle btn-sm" data-pair-create>${pairingView || pairingStatus?.paired ? "重新產生配對" : "手機處置配對"}</button>`
      : "";
  const pairedStatus =
    !isRemote && !isTauri && !pairingView && pairingStatus?.paired
      ? `<span class="meta-text" data-pair-status>手機已配對，有效到 ${esc(fmtShortTime(pairingStatus.expires_at || ""))}</span><button type="button" class="btn btn-subtle btn-sm" data-pair-revoke>撤銷手機配對</button>`
      : "";
  const remoteHint =
    isRemote && !dispositionCanWrite ? "在桌機指揮台按「手機處置配對」並用手機掃描，即可在手機認領或標為待跟進。" : "";
  const text = dispositionError ? `處置紀錄暫時讀不到：${dispositionError}` : dispositionEffect;
  return `<div class="row-actions" data-disp-notice><span class="meta-text">處置效果：${esc(text)}</span>${pairedStatus}${pairBtn}</div>${
    remoteHint ? `<div class="meta-text">${esc(remoteHint)}</div>` : ""
  }${pairBox}`;
}

async function submitDisposition(btn: HTMLElement) {
  const key = btn.dataset.dispKey || "";
  if (!key || dispositionInflight.has(key)) return; // double-tap guard; the server dedupes too
  const args = {
    kind: btn.dataset.dispKind || "",
    projectId: btn.dataset.dispProject || "",
    threadId: btn.dataset.dispThread || "",
    action: btn.dataset.dispAction || "",
    requestId: newRequestId(),
  };
  dispositionInflight.add(key);
  renderOverviewPane();
  try {
    let receipt: DispositionReceipt;
    try {
      receipt = await call<DispositionReceipt>("set_omnikit_disposition", args);
    } catch (err) {
      // Retry once with the SAME requestId only when the outcome is unknown (network error / 5xx).
      if (err instanceof RemoteError && err.status < 500) throw err;
      receipt = await call<DispositionReceipt>("set_omnikit_disposition", args);
    }
    lastReceipts.set(key, receipt);
    showToast(`${receipt.state_label}｜回執 ${receipt.receipt_id}${receipt.changed ? "" : "（狀態未變）"}`);
  } catch (err) {
    showToast(`處置失敗：${(err as Error).message}`);
  } finally {
    dispositionInflight.delete(key);
    await loadDispositions(); // what the row shows is the server readback, not an optimistic guess
    renderOverviewPane();
  }
}

function bindDispositionEvents() {
  document.addEventListener("click", (ev) => {
    const el = ev.target as HTMLElement;
    const act = el.closest<HTMLButtonElement>("[data-disp-action]");
    if (act) {
      if (!act.disabled) void submitDisposition(act);
      return;
    }
    if (el.closest("[data-pair-create]")) {
      call<PairingView>("create_mobile_action_pairing")
        .then((p) => {
          pairingView = p;
          pairingStatus = { paired: true, expires_at: p.expires_at };
          renderOverviewPane();
        })
        .catch((err) => showToast(`產生配對失敗：${(err as Error).message}`));
      return;
    }
    if (el.closest("[data-pair-revoke]")) {
      call<PairingStatus>("revoke_mobile_action_pairing")
        .then((st) => {
          pairingView = null;
          pairingStatus = st;
          showToast("已撤銷手機配對，手機處置權限立即失效");
          renderOverviewPane();
        })
        .catch((err) => showToast(`撤銷失敗：${(err as Error).message}`));
    }
  });
}

function showToast(text: string) {
  const el = $("toast");
  el.textContent = text;
  el.hidden = false;
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.hidden = true;
  }, 2200);
}

function applyAppearance(s: AppSettings | null) {
  const root = document.documentElement;
  const ap = s?.appearance ?? "system";
  if (ap === "system") delete root.dataset.theme;
  else root.dataset.theme = ap;
  if (s?.language) setLang(s.language);
}

function fmtBytes(b: unknown): string {
  const n = finiteNum(b, -1);
  if (n < 0) return "—";
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${Math.round(n)} B`;
}

function fmtPct(ratioOrPct: unknown, isRatio = false): string {
  if (typeof ratioOrPct !== "number" || !Number.isFinite(ratioOrPct)) return "—";
  const v = isRatio ? ratioOrPct * 100 : ratioOrPct;
  return `${Math.max(0, Math.min(100, v)).toFixed(v % 1 === 0 ? 0 : 1)}%`;
}

function fmtShortTime(iso: unknown): string {
  if (typeof iso !== "string" || !iso.trim()) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  return d.toLocaleString("zh-TW", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function bridgeLabel(state: string | undefined): { label: string; cls: string } {
  switch (state) {
    case "synced":
      return { label: "已同步 (@橋接)", cls: "pill-good" };
    case "missing_claude_bridge":
      return { label: "缺 @橋接", cls: "pill-warn" };
    case "legacy_claude_only":
      return { label: "僅 CLAUDE.md", cls: "pill-warn" };
    case "dual_drift":
      return { label: "雙檔漂移", cls: "pill-bad" };
    case "none":
      return { label: "未設規則", cls: "" };
    default:
      return { label: state || "未知", cls: "" };
  }
}

function openSafeLink(rawUrl: string | null | undefined) {
  const safe = safeOpenUrl(rawUrl);
  if (!safe) return;
  if (isDesktop) {
    call("open_omnikit_url", { url: safe }).catch(() => {});
  } else {
    window.open(safe, "_blank", "noopener,noreferrer");
  }
}

// ------------------------------------------------------------------ Top Chrome & §5 W4 Banner

function renderTauriPreviewsFallbackBanner(banner: HTMLElement) {
  if (!tauriPreviewsFallbackNotice) {
    banner.hidden = true;
    banner.innerHTML = "";
    return;
  }
  const qs = new URLSearchParams({ tab: "previews" });
  if (tauriPreviewsFallbackNotice.projectId) qs.set("project", tauriPreviewsFallbackNotice.projectId);
  const webUrl = `http://127.0.0.1:8765/cockpit.html?${qs.toString()}`;
  banner.className = "banner";
  banner.hidden = false;
  banner.innerHTML = `<span><strong>已降級至戰情總覽：</strong>樣品預覽畫廊與沙盒託管由 Web 版指揮中心（<code>:8765</code>）提供，Tauri 桌面視窗暫不支援預覽分頁。</span><span class="row-actions"><button type="button" class="btn btn-primary btn-sm" data-open-url="${esc(webUrl)}">於瀏覽器開啟 Web 預覽</button><button type="button" class="btn btn-subtle btn-sm" data-dismiss-tauri-pv-notice>關閉提示</button></span>`;
}

function notifyTauriPreviewsFallback(projectId = "") {
  tauriPreviewsFallbackNotice = { projectId };
  showToast("樣品預覽由 Web 版（:8765）提供，已降級切回戰情總覽");
  renderTopChrome();
}

function renderTopChrome() {
  const badge = $("contract-badge");
  const genMeta = $("generated-meta");
  const banner = $("global-alert");
  const refreshBtn = $("btn-refresh-cockpit") as HTMLButtonElement;
  const remoteBadge = $("remote-badge");
  const backLink = $("lnk-panel");
  const pvTabBtn = document.querySelector<HTMLButtonElement>('.ctab[data-tab="previews"]');
  const pvBadge = $("badge-previews");

  remoteBadge.hidden = !isRemote;
  refreshBtn.hidden = isRemote;
  backLink.hidden = isTauri;
  // Previews tab visibility (Node Web :8765 hosts `/previews/**` & write commands; Tauri hides immediately on boot)
  if (pvTabBtn) pvTabBtn.hidden = isTauri;
  if (isTauri) pvBadge.hidden = true;

  if (!cockpitSnap) {
    badge.className = "pill";
    badge.textContent = "載入快照中…";
    renderTauriPreviewsFallbackBanner(banner);
    return;
  }

  if (!cockpitSnap.exists) {
    badge.className = "pill pill-warn";
    badge.textContent = "尚未建立 snapshot.json";
    genMeta.textContent = "";
    banner.className = "banner";
    banner.hidden = false;
    banner.innerHTML = `<span>尚未偵測到 <code>~/.omnikit/cockpit/snapshot.json</code>。${
      isRemote ? "請在本機桌面執行採集器。" : "請點擊右上角「刷新快照」立即由單一計算源產生。"
    }</span>`;
    return;
  }

  if (cockpitSnap.corrupted) {
    badge.className = "pill pill-bad";
    badge.textContent = "快照損毀";
    genMeta.textContent = "";
    banner.className = "banner banner-bad";
    banner.hidden = false;
    banner.innerHTML = `<span><strong>快照讀取失敗：</strong>${esc(cockpitSnap.error || "JSON 格式損毀")}。請重新執行採集器修復。</span>`;
    return;
  }

  const cv = cockpitSnap.contract_version ?? "未知";
  const rev = cockpitSnap.writer?.code_rev ? ` · ${cockpitSnap.writer.code_rev}` : "";
  if (cockpitSnap.b2_ready) {
    badge.className = "pill pill-good";
    badge.innerHTML = `<span class="dot"></span><span>契約 v${esc(cv)}${esc(rev)}</span>`;
  } else {
    badge.className = "pill pill-warn";
    badge.innerHTML = `<span class="dot"></span><span>契約 v${esc(cv)}（B2 未就緒）</span>`;
  }

  const ts = fmtShortTime(cockpitSnap.generated_at || cockpitSnap.generated_local);
  genMeta.textContent = ts ? `更新於 ${ts}${cockpitSnap.stale ? "（暫態快取）" : ""}` : "";

  // §5 W4 Mandatory Guard: missing contract_version or < "2.1"
  if (!cockpitSnap.b2_ready) {
    banner.className = "banner banner-bad";
    banner.hidden = false;
    banner.innerHTML = `<span><strong>B2 狀態${esc(W4_UNCOMPUTED_MSG)}</strong> — 目前快照契約版本為 <code>${esc(
      cv,
    )}</code>（需 <code>&gt;= 2.1</code> 且含 <code>b2</code> 命名空間）；依 §5 W4 規範不將缺值當作 0 筆。</span>`;
  } else if (cockpitSnap.stale && cockpitSnap.error) {
    banner.className = "banner";
    banner.hidden = false;
    banner.innerHTML = `<span>暫時無法讀取最新檔案（顯示上一份有效快照）：${esc(cockpitSnap.error)}</span>`;
  } else {
    renderTauriPreviewsFallbackBanner(banner);
  }

  // Attention tab badge
  const attCount = cleanArr(cockpitSnap.attention_queue).length;
  const ovBadge = $("badge-overview");
  if (attCount > 0) {
    ovBadge.textContent = String(attCount);
    ovBadge.hidden = false;
  } else {
    ovBadge.hidden = true;
  }

  // Previews tab pending badge
  const pvPending = countPendingPreviews();
  if (!isTauri && pvPending > 0) {
    pvBadge.textContent = String(pvPending);
    pvBadge.hidden = false;
  } else {
    pvBadge.hidden = true;
  }
}

// ------------------------------------------------------------------ Tab 1: Overview & Projects

function lookupB2Project(pid: string): B2ProjectHealth | null {
  if (!cockpitSnap?.b2_ready || !cockpitSnap.b2?.projects) return null;
  const map = cockpitSnap.b2.projects;
  if (map[pid]) return map[pid];
  const lower = pid.toLowerCase();
  for (const [k, val] of Object.entries(map)) {
    if (k.toLowerCase() === lower) return val;
  }
  return null;
}

function renderB2ProjectCells(pid: string, localAvailable: boolean): string {
  if (!cockpitSnap?.b2_ready) {
    return `<div class="empty-hint">${esc(W4_UNCOMPUTED_MSG)}</div>`;
  }
  const entry = lookupB2Project(pid);
  if (!entry) {
    return `<div class="empty-hint">此專案尚無 B2 採集紀錄（請刷新快照）</div>`;
  }

  // 1. Specs
  let specsCell = "";
  const sp = entry.specs;
  if (!sp || sp.status !== "ok") {
    specsCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>規格驗收（Specs）</span><span class="pill pill-warn">${esc(sp?.status || "unavailable")}</span></div>
      <div class="b2-cell-note">${esc(sp?.reason || "未提供規格狀態")}</div>
    </div>`;
  } else {
    const totalSpecs = finiteNum(sp.total_specs, 0);
    const itemsTotal = finiteNum(sp.items_total, 0);
    const itemsPassed = finiteNum(sp.items_passed, 0);
    const pct = itemsTotal > 0 ? finiteNum(sp.overall_pct, Math.round((itemsPassed * 100) / itemsTotal)) : 100;
    const barCls = pct >= 100 ? "good" : pct > 0 ? "" : "warn";
    specsCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>規格驗收（Specs）</span><span class="num">${
        totalSpecs > 0 ? `${itemsPassed}/${itemsTotal} (${pct}%)` : "無規格檔"
      }</span></div>
      <div class="b2-cell-val">${totalSpecs > 0 ? `${totalSpecs} 份規格` : "尚未建立 S-*.md"}</div>
      ${totalSpecs > 0 ? `<div class="meter"><i class="${barCls}" style="width:${Math.max(0, Math.min(100, pct))}%"></i></div>` : ""}
    </div>`;
  }

  // 2. NOW.md
  let nowCell = "";
  const nw = entry.now;
  if (!nw || nw.status !== "ok") {
    nowCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>狀態板（NOW.md）</span><span class="pill pill-warn">${esc(nw?.status || "unavailable")}</span></div>
      <div class="b2-cell-note">${esc(nw?.reason || "無法讀取 NOW.md")}</div>
    </div>`;
  } else {
    const bytes = finiteNum(nw.bytes, 0);
    const limit = Math.max(1, finiteNum(nw.limit, 6144));
    const ratio = Math.min(100, Math.round((bytes * 100) / limit));
    const over = Boolean(nw.over) || bytes > limit;
    nowCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>狀態板（NOW.md）</span><span class="pill ${over ? "pill-bad" : "pill-good"}">${
        over ? "超標需歸檔" : "合規"
      }</span></div>
      <div class="b2-cell-val">${fmtBytes(bytes)} / ${fmtBytes(limit)}</div>
      <div class="meter"><i class="${over ? "bad" : ratio > 85 ? "warn" : "good"}" style="width:${ratio}%"></i></div>
      <div class="b2-cell-note">決策區塊：${esc(nw.managed_block || "ok")} · 歸檔 ${finiteNum(nw.archive_count, 0)} 份</div>
    </div>`;
  }

  // 3. Mem
  let memCell = "";
  const mm = entry.mem;
  if (!mm || mm.status !== "ok") {
    memCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>記憶核心（Mem）</span><span class="pill pill-warn">${esc(mm?.status || "unavailable")}</span></div>
      <div class="b2-cell-note">${esc(mm?.reason || "尚未建立記憶索引")}</div>
    </div>`;
  } else {
    const active = finiteNum(mm.decisions_active, 0);
    const lintErr = finiteNum(mm.lint_errors, 0);
    let indexNote = "索引狀態未知";
    if (mm.index_present === false) {
      indexNote = mm.index_stale === false && mm.decisions_active === 0 && mm.decisions_proposed === 0 && mm.hot_bytes === 0
        ? "目前沒有定案需要索引" : "索引尚未建立";
    } else if (mm.index_present && typeof mm.index_stale === "boolean") {
      indexNote = mm.index_stale ? "FTS5 索引待同步" : "索引與熱頭同步正常";
    }
    memCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>記憶核心（Mem）</span><button type="button" class="btn btn-subtle btn-sm" data-jump-mem="${esc(
        pid,
      )}">檢索</button></div>
      <div class="b2-cell-val">${active} 筆有效定案 · 熱頭 ${fmtBytes(mm.hot_bytes)}</div>
      <div class="b2-cell-note">${
        lintErr > 0 ? `Lint 異常 ${lintErr} 項` : indexNote
      }</div>
    </div>`;
  }

  // 4. Rules bridge
  let rbCell = "";
  const rb = entry.rules_bridge;
  if (!rb || rb.status !== "ok") {
    rbCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>規則橋接</span><span class="pill pill-warn">${esc(rb?.status || "unavailable")}</span></div>
      <div class="b2-cell-note">${esc(rb?.reason || "本機目錄不可讀")}</div>
    </div>`;
  } else {
    const b = bridgeLabel(rb.state);
    rbCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>規則橋接</span><span class="pill ${b.cls}">${esc(b.label)}</span></div>
      <div class="b2-cell-val">AGENTS ${fmtBytes(rb.agents_bytes)}</div>
      <div class="b2-cell-note">CLAUDE 橋接 ${fmtBytes(rb.claude_bytes)}</div>
    </div>`;
  }

  // 5. Considered-not-done
  let csCell = "";
  const cs = entry.considered;
  if (!cs || cs.status !== "ok") {
    csCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>考慮未做收件匣</span><span class="pill pill-warn">${esc(cs?.status || "unavailable")}</span></div>
      <div class="b2-cell-note">${esc(cs?.reason || "未提供狀態")}</div>
    </div>`;
  } else {
    const openCnt = finiteNum(cs.open, 0);
    const topItem = cleanArr<{ title?: string }>(cs.items)[0];
    csCell = `<div class="b2-cell">
      <div class="b2-cell-head"><span>考慮未做收件匣</span><span class="num">${openCnt} 筆待重審</span></div>
      <div class="b2-cell-val">${openCnt > 0 ? esc(topItem?.title || "有待評估項目") : "目前無待決擱置項"}</div>
      <div class="b2-cell-note">收尾捕捉 considered-not-done</div>
    </div>`;
  }

  // Pending specs (<100%) callouts with real [立即派工 ↗] button
  const pendingSpecs =
    sp?.status === "ok"
      ? cleanArr<SpecEntry>(sp.specs).filter((s) => {
          const tot = finiteNum(s.total, 0);
          const pas = finiteNum(s.passed, 0);
          return s.status === "ok" && tot > 0 && pas < tot;
        })
      : [];

  const callouts = pendingSpecs
    .map((s) => {
      const tot = finiteNum(s.total, 0);
      const pas = finiteNum(s.passed, 0);
      const pct = finiteNum(s.pct, Math.round((pas * 100) / Math.max(1, tot)));
      return `<div class="spec-callout">
        <div class="spec-callout-info">
          <svg class="ic" style="color:var(--accent)"><use href="#i-pin" /></svg>
          <strong>已定案待落地：${esc(s.id || s.path || "Spec")}</strong>
          <span class="pill pill-accent">${pas}/${tot}（${pct}% → 100%）</span>
          ${s.next_ac ? `<span class="meta-text">下一驗收項：${esc(s.next_ac)}</span>` : ""}
        </div>
        ${
          !isRemote && localAvailable
            ? `<button type="button" class="btn btn-primary btn-sm" data-launch-project="${esc(pid)}" data-launch-spec="${esc(
                s.id || "",
              )}" data-launch-ac="${esc(s.next_ac || "")}">
                <span>立即派工</span>
                <svg class="ic"><use href="#i-launch" /></svg>
              </button>`
            : `<span class="meta-text">${isRemote ? "本機限定派工" : "無本機倉庫"}</span>`
        }
      </div>`;
    })
    .join("");

  return `<div class="b2-cells">${specsCell}${nowCell}${memCell}${rbCell}${csCell}</div>${callouts}`;
}

function safePreviewUrl(raw: unknown): string {
  const s = String(raw ?? "").trim();
  if (!s.startsWith("/previews/") || /[\s\\]/.test(s)) return "";
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "";
  }
  return s;
}

function countPendingPreviews(): number {
  if (!cockpitSnap) return 0;
  if (typeof cockpitSnap.previews_summary?.pending_count === "number") {
    return Math.max(0, cockpitSnap.previews_summary.pending_count);
  }
  let total = 0;
  for (const p of cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap.projects)) {
    const packs = cleanArr<PreviewPack>(p.previews?.packs);
    total += packs.filter((pk) => pk.status === "pending").length;
  }
  return total;
}

function allPreviewEntries(): Array<{ project: NonNullable<CockpitSnapshot["projects"]>[number]; pack: PreviewPack }> {
  const out: Array<{ project: NonNullable<CockpitSnapshot["projects"]>[number]; pack: PreviewPack }> = [];
  for (const proj of cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap?.projects)) {
    for (const pack of cleanArr<PreviewPack>(proj.previews?.packs)) {
      out.push({ project: proj, pack });
    }
  }
  return out;
}

function findPreviewPack(pid: string, packId: string): { project: NonNullable<CockpitSnapshot["projects"]>[number]; pack: PreviewPack } | null {
  const lower = pid.toLowerCase();
  const proj = cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap?.projects).find(
    (x) => String(x.id || "").toLowerCase() === lower,
  );
  if (!proj) return null;
  const pack = cleanArr<PreviewPack>(proj.previews?.packs).find((pk) => pk.id === packId);
  return pack ? { project: proj, pack } : null;
}

function pvKey(pid: string, packId: string): string {
  return `${pid.toLowerCase()}::${packId}`;
}

function getPreviewDraft(pid: string, pack: PreviewPack): PreviewDraft {
  const key = pvKey(pid, pack.id);
  const existing = previewDrafts.get(key);
  if (existing) return existing;
  const dec = pack.decision || {};
  const defaultAct = pack.kind === "report" ? "acknowledge" : "use";
  const draft: PreviewDraft = {
    picked: new Set(Array.isArray(dec.picked_ids) ? dec.picked_ids : []),
    rejected: new Set(Array.isArray(dec.rejected_ids) ? dec.rejected_ids : []),
    itemNotes: { ...(dec.item_notes || {}) },
    note: String(dec.note || ""),
    action: dec.action && PV_ACTION_LABEL[dec.action] ? dec.action : defaultAct,
    group: "all",
    hideRejected: false,
  };
  previewDrafts.set(key, draft);
  return draft;
}

function buildPreviewCopyPrompt(projectName: string, pack: PreviewPack, draft: PreviewDraft): string {
  const items = cleanArr<PreviewItem>(pack.items);
  const labels = Object.fromEntries(items.map((it) => [it.id, it.label || it.id]));
  const picked = [...draft.picked];
  const rejected = [...draft.rejected];
  const lines = [
    `【OmniKit 預覽拍板】專案「${projectName}」／預覽包「${pack.title || pack.id}」（\`${pack.rel_dir || pack.id}\`）`,
    `- 決定：${PV_ACTION_LABEL[draft.action] || draft.action}（\`${draft.action}\`）`,
  ];
  if (picked.length) {
    lines.push(`- 選中版本：${picked.map((i) => `${labels[i] || i} (\`${i}\`)`).join("、")}`);
  }
  if (rejected.length) {
    lines.push(`- 淘汰排除：${rejected.map((i) => `\`${i}\``).join("、")}`);
  }
  const noteEntries = Object.entries(draft.itemNotes || {}).filter(([, v]) => String(v || "").trim());
  if (noteEntries.length) {
    lines.push("- 分版短評：");
    for (const [iid, txt] of noteEntries) {
      lines.push(`  - ${labels[iid] || iid} (\`${iid}\`): ${String(txt).trim()}`);
    }
  }
  if (String(draft.note || "").trim()) {
    lines.push(`- 總體備註：${String(draft.note).trim()}`);
  }
  lines.push(`- 決策檔：\`${pack.rel_dir || pack.id}/omnikit.preview.decision.json\``);
  return lines.join("\n");
}

async function copyTextSafe(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fallback below
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function renderOverviewPane() {
  const host = $("overview-content");
  if (!cockpitSnap || !cockpitSnap.exists || cockpitSnap.corrupted) {
    host.innerHTML = `<div class="surface"><div class="empty-hint">${
      !cockpitSnap ? "正在載入指揮中心快照…" : "目前無可用快照資料，請先執行採集器。"
    }</div></div>`;
    return;
  }

  // 1. Attention, Running & Deferred War Room
  const attention = cleanArr<Record<string, unknown>>(cockpitSnap.attention_queue);
  const running = cleanArr<Record<string, unknown>>(cockpitSnap.running_threads);
  const deferred = cleanArr<DeferredThreadItem>(cockpitSnap.deferred_threads);
  const sick = cleanArr<Record<string, unknown>>(cockpitSnap.sick_threads);
  const pendingPreviews = countPendingPreviews();

  const queueRows = [...attention, ...running.slice(0, 8)]
    .map((item) => {
      const kind = String(item.kind || "running");
      const kindMeta =
        kind === "needs_me"
          ? { text: "輪到你", cls: "pill-warn" }
          : kind === "harvestable"
            ? { text: "可收割", cls: "pill-good" }
            : kind === "sick"
              ? { text: "異常", cls: "pill-bad" }
              : { text: "執行中", cls: "pill-accent" };
      const safeUrl = safeOpenUrl(typeof item.open_url === "string" ? item.open_url : null);
      const modelInfo = [item.provider_instance_id, item.model].filter(Boolean).join(" · ");
      const dispKey = dispositionKey(item);
      const tid = typeof item.thread_id === "string" ? item.thread_id.trim() : "";
      const pid = typeof item.project_id === "string" ? item.project_id.trim() : "";
      const title = typeof item.title === "string" ? item.title : "";
      const deferBusy = tid && deferInflight.has(tid);
      return `<li class="data-row" data-disp-row="${esc(dispKey)}">
        <div class="row-main">
          <div class="row-title-line">
            <span class="pill ${kindMeta.cls}">${kindMeta.text}</span>
            <span class="row-title">${esc(item.project_name || item.project_id || "未命名專案")}</span>
            ${item.is_mainline ? `<span class="pill">主線</span>` : ""}
            ${title ? `<span>${esc(title)}</span>` : ""}
            ${renderDispositionPill(dispKey)}
          </div>
          <div class="row-sub">${esc([item.reason, modelInfo, fmtShortTime(item.updated_at)].filter(Boolean).join(" · "))}</div>
        </div>
        <div class="row-actions">
          ${
            safeUrl
              ? `<button type="button" class="btn btn-subtle btn-sm" data-open-url="${esc(safeUrl)}">開啟對話</button>`
              : ""
          }
          ${
            !isRemote && !isTauri && tid
              ? `<button type="button" class="btn btn-subtle btn-sm" data-defer-thread="${esc(tid)}" data-defer-project="${esc(pid)}" data-defer-title="${esc(title)}" ${deferBusy ? "disabled" : ""} title="移入稍後處理抽屜（不封存、不觸發收尾提醒）">${deferBusy ? "暫緩中…" : "暫緩"}</button>`
              : ""
          }
          ${renderDispositionControls(item, dispKey)}
        </div>
      </li>`;
    })
    .join("");

  const deferredRows = deferred
    .map((it) => {
      const tid = String(it.thread_id || "").trim();
      const pid = String(it.project_id || "").trim();
      const safeUrl = safeOpenUrl(typeof it.open_url === "string" ? it.open_url : null);
      const modelInfo = [it.provider_instance_id, it.model].filter(Boolean).join(" · ");
      const reason = String(it.reason || "手動暫緩");
      const isManual = it.manual_deferred === true || reason.includes("手動暫緩");
      const busy = tid && deferInflight.has(tid);
      return `<li class="data-row" data-deferred-row="${esc(tid)}">
        <div class="row-main">
          <div class="row-title-line">
            <span class="pill">${esc(reason)}</span>
            <span class="row-title">${esc(it.project_name || pid || "未命名專案")}</span>
            ${it.is_mainline ? `<span class="pill">主線</span>` : ""}
            ${it.title ? `<span>${esc(it.title)}</span>` : ""}
          </div>
          <div class="row-sub">${esc([it.status_tag, modelInfo, fmtShortTime(it.updated_at)].filter(Boolean).join(" · "))}</div>
        </div>
        <div class="row-actions">
          ${
            safeUrl
              ? `<button type="button" class="btn btn-subtle btn-sm" data-open-url="${esc(safeUrl)}">開啟對話</button>`
              : ""
          }
          ${
            !isRemote && !isTauri && tid && isManual
              ? `<button type="button" class="btn btn-subtle btn-sm" data-resume-thread="${esc(tid)}" data-defer-project="${esc(pid)}" ${busy ? "disabled" : ""}>${busy ? "恢復中…" : "恢復"}</button>`
              : ""
          }
        </div>
      </li>`;
    })
    .join("");

  const deferredBoxHtml = deferred.length
    ? `<details class="deferred-drawer" id="deferred-drawer"${deferredDrawerOpen || (attention.length === 0 && running.length === 0) ? " open" : ""}>
        <summary class="deferred-summary">
          <span class="deferred-summary-main">
            <svg class="ic"><use href="#i-pause" /></svg>
            <span>稍後處理（暫緩）</span>
            <span class="pill num">${deferred.length}</span>
          </span>
          <span class="meta-text">不封存、不觸發收尾提醒，有空可開啟或恢復</span>
        </summary>
        <ul class="deferred-list">${deferredRows}</ul>
      </details>`
    : "";

  const pendingPreviewPacks = isTauri ? [] : allPreviewEntries().filter((e) => e.pack.status === "pending");
  const previewCalloutHtml = pendingPreviewPacks.length
    ? `<div class="pv-callout">
        <div class="pv-callout-main">
          <svg class="ic" style="color:var(--accent)"><use href="#i-eye" /></svg>
          <strong>有 ${pendingPreviewPacks.length} 組待挑選樣品預覽</strong>
          <span class="meta-text">${esc(pendingPreviewPacks.slice(0, 3).map((e) => `${e.project.name || e.project.id}：${e.pack.title || e.pack.id}`).join(" ／ "))}</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" data-jump-previews="">前往樣品預覽</button>
      </div>`
    : "";

  const warRoomHtml = `<section class="surface">
    <div class="surface-head">
      <h2 id="warroom-heading" tabindex="-1">跨專案平行戰情佇列</h2>
      <span class="meta-text">單一計算源 snapshot.json · 零重算</span>
    </div>
    <div class="stat-strip">
      <span class="stat-pair"><span>待拍板／可收割</span><strong>${attention.length}</strong></span>
      <span class="stat-pair"><span>背景執行中</span><strong>${running.length}</strong></span>
      <span class="stat-pair"><span>稍後處理</span><strong>${deferred.length}</strong></span>
      <span class="stat-pair"><span>停滯異常</span><strong>${sick.length}</strong></span>
      <span class="stat-pair"><span>待挑選樣品</span><strong>${pendingPreviews}</strong></span>
      <span class="stat-pair"><span>納管專案</span><strong>${cleanArr(cockpitSnap.projects).length}</strong></span>
    </div>
    ${previewCalloutHtml}
    ${renderDispositionNotice()}
    ${
      queueRows
        ? `<ul class="data-list">${queueRows}</ul>`
        : `<div class="empty-hint">目前沒有卡住或等待你拍板的對話。</div>`
    }
    ${deferredBoxHtml}
  </section>`;

  // 2. Projects with B2 5-grid & [立即派工 ↗]
  const projects = cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap.projects);
  const projectBlocks = projects
    .map((p) => {
      const pid = String(p.id || p.name || "project");
      const localOk = Boolean(p.local_available);
      const branch = p.git?.branch ? `${p.git.branch}${p.git.dirty ? " *" : ""}` : "";
      const mainUrl = safeOpenUrl(p.primary_t3_url || p.mainline?.open_url || null);
      const pvPending = finiteNum(p.previews?.pending_count, 0);
      const highlighted = focusProjectId && pid.toLowerCase() === focusProjectId.toLowerCase();
      return `<article class="project-block" id="proj-${esc(pid.toLowerCase())}" ${
        highlighted ? 'style="border-color:var(--accent)"' : ""
      }>
        <div class="project-top">
          <div class="row-title-line">
            <span class="project-name">${esc(p.name || pid)}</span>
            ${p.lane_label ? `<span class="pill">${esc(p.lane_label)}</span>` : ""}
            ${branch ? `<span class="pill mono">${esc(branch)}</span>` : ""}
            ${!localOk ? `<span class="pill pill-warn">僅遠端狀態</span>` : ""}
            ${!isTauri && pvPending > 0 ? `<span class="pill pill-accent">${pvPending} 組樣品待選</span>` : ""}
          </div>
          <div class="row-actions">
            ${
              !isTauri && pvPending > 0
                ? `<button type="button" class="btn btn-subtle btn-sm" data-jump-previews="${esc(pid)}">查看樣品</button>`
                : ""
            }
            ${
              mainUrl
                ? `<button type="button" class="btn btn-subtle btn-sm" data-open-url="${esc(mainUrl)}">開啟主線</button>`
                : ""
            }
            ${
              !isRemote && localOk
                ? `<button type="button" class="btn btn-primary btn-sm" data-launch-project="${esc(pid)}">
                    <span>立即派工</span>
                    <svg class="ic"><use href="#i-launch" /></svg>
                  </button>`
                : ""
            }
          </div>
        </div>
        ${renderB2ProjectCells(pid, localOk)}
      </article>`;
    })
    .join("");

  const projectsHtml = `<section class="surface">
    <div class="surface-head">
      <h2>專案全覽與 B2 五格健康度</h2>
      <span class="meta-text">規格進度 · NOW 6KB 硬閘 · 記憶熱頭 · 規則橋接 · 考慮未做</span>
    </div>
    ${projectBlocks ? `<div class="project-list">${projectBlocks}</div>` : `<div class="empty-hint">快照中尚無登記專案。</div>`}
  </section>`;

  // 3. OmniKeep Inbox + Accounts Summary (two-column split on desktop)
  let inboxBody = "";
  if (!cockpitSnap.b2_ready) {
    inboxBody = `<div class="empty-hint">${esc(W4_UNCOMPUTED_MSG)}</div>`;
  } else {
    const ib = cockpitSnap.b2?.omnikeep_inbox;
    if (!ib || ib.status !== "ok") {
      inboxBody = `<div class="banner"><span>OmniKeep 收件匣不可用（${esc(ib?.status || "unavailable")}）：${esc(
        ib?.reason || "資料庫未連線",
      )}</span></div>`;
    } else {
      const items = cleanArr<InboxItem>(ib.items).slice(0, 12);
      const rows = items
        .map((it) => {
          const url = safeOpenUrl(it.url);
          const lenses = Array.isArray(it.lenses) ? it.lenses : [];
          return `<li class="data-row">
            <div class="row-main">
              <div class="row-title-line">
                ${it.kept ? `<span class="pill pill-accent">Kept</span>` : ""}
                ${lenses.includes("must") ? `<span class="pill pill-warn">lens:must</span>` : ""}
                ${it.decision === "approve_l2" ? `<span class="pill pill-good">approve_l2</span>` : ""}
                <span class="row-title">${esc(it.title || `Item #${it.item_id ?? ""}`)}</span>
              </div>
              <div class="row-sub">${esc(
                [it.source, it.decision, it.target_project, it.trigger_when].filter(Boolean).join(" · "),
              )}</div>
            </div>
            ${url ? `<button type="button" class="btn btn-subtle btn-sm" data-open-url="${esc(url)}">來源</button>` : ""}
          </li>`;
        })
        .join("");
      inboxBody = `
        <div class="stat-strip">
          <span class="stat-pair"><span>活卡</span><strong>${finiteNum(ib.live_total, 0)}</strong></span>
          <span class="stat-pair"><span>保留 Kept</span><strong>${finiteNum(ib.kept_total, 0)}</strong></span>
          <span class="stat-pair"><span>必看 Must</span><strong>${finiteNum(ib.must_total, 0)}</strong></span>
          <span class="stat-pair"><span>已內化即焚帳本</span><strong>${finiteNum(ib.ledger_total, 0)}</strong></span>
        </div>
        ${rows ? `<ul class="data-list">${rows}</ul>` : `<div class="empty-hint">收件匣目前已清空，無待辦收藏卡。</div>`}
      `;
    }
  }

  let accBody = "";
  if (!cockpitSnap.b2_ready) {
    accBody = `<div class="empty-hint">${esc(W4_UNCOMPUTED_MSG)}</div>`;
  } else {
    const ac = cockpitSnap.b2?.accounts_summary;
    if (!ac || ac.status !== "ok") {
      accBody = `<div class="banner"><span>帳號額度摘要不可用（${esc(ac?.status || "unavailable")}）：${esc(
        ac?.reason || "尚未讀取快取",
      )}</span></div>`;
    } else {
      const list = cleanArr<NonNullable<typeof ac.accounts>[number]>(ac.accounts);
      const rows = list
        .map((a) => {
          if (a.provider === "agy") {
            const rejection = a.rejection;
            const rejectionNote = rejection ? [
              rejection.active ? "供應商拒絕" : "上次供應商拒絕", fmtShortTime(rejection.at),
              rejection.model, rejection.bucket || "模型範圍待確認", "耗盡視窗待確認",
              rejection.source === "t3_failure" ? "T3 用量拒絕紀錄" : "",
              rejection.resets_at ? (rejection.resets_at_source === "message" ? "供應商重置提示 " : "本機冷卻期限 ") + fmtShortTime(rejection.resets_at) : "",
            ].filter(Boolean).join(" · ") : "";
            const buckets = Object.entries(a.buckets ?? {}).map(([key, bucket]) => {
              if (!bucket || typeof bucket !== "object") return "";
              const label = key === "gemini" ? "Gemini" : key === "3p" ? "第三方模型" : key;
              const windows = [
                [bucket.five_hour_remaining_pct, bucket.five_hour_resets_at],
                [bucket.weekly_remaining_pct, bucket.weekly_resets_at],
              ] as const;
              const exhausted = windows.some(([pct, reset]) => pct === 0 && reset && Date.parse(reset) > Date.now());
              const denied = rejection?.active && (!rejection.bucket || rejection.bucket === key);
              const state = denied ? "供應商拒絕" : exhausted || bucket.quota_state === "known_exhausted" ? "已達上限" : bucket.stale ? "歷史觀測"
                : bucket.quota_state === "known_available" ? "最近觀測可用" : "待確認";
              const windowText = (pct?: number | null, reset?: string | null) => {
                if (reset && Date.parse(reset) <= Date.now()) return "100%";
                const value = typeof pct === "number" && Number.isFinite(pct) ? pct + "%" : "未知";
                return reset ? value + "（重置 " + fmtShortTime(reset) + "）" : value;
              };
              const observationLabel = denied ? "上次觀測剩餘" : "剩餘";
              return `<div class="row-sub">${esc(label)} · ${esc(state)} · ${observationLabel} · 5 小時 ${esc(windowText(bucket.five_hour_remaining_pct, bucket.five_hour_resets_at))} · 週 ${esc(windowText(bucket.weekly_remaining_pct, bucket.weekly_resets_at))}</div>`;
            });
            return `<li class="data-row"><div class="row-main"><div class="row-title-line"><span class="pill mono">agy</span><span class="row-title mono">${esc(a.instance || "default")}</span></div>
              ${rejectionNote ? `<div class="row-sub">${esc(rejectionNote)}</div>` : ""}
              <div class="row-sub">最後觀測 ${a.observed_at ? esc(fmtShortTime(a.observed_at)) : "未知"} · 來源 ${esc(a.source || "未知")}</div>
              ${buckets.join("") || '<div class="row-sub">缺少分桶觀測，額度待確認</div>'}</div></li>`;
          }
          const view = quotaRowView(a, deskAccounts, Math.floor(Date.now() / 1000));
          const tight = tightestWindow(view);
          const winLabel = (label: string | null) => (label == null ? "視窗未標示" : label === "5h" ? "5 小時" : label === "Wk" ? "週" : label);
          const resetText = (sec: number | null) => (sec ? fmtShortTime(new Date(sec * 1000).toISOString()) : "");
          const headline = tight
            ? `${winLabel(tight.label)} 剩餘 ${tight.remainingPercent}%`
            : view.windows.some((w) => w.pending)
              ? "已過重設時間，待更新"
              : "無快取百分比";
          const cls = !tight ? "" : tight.remainingPercent! <= 15 ? "bad" : tight.remainingPercent! <= 35 ? "warn" : "good";
          const windowRows = view.windows
            .map((w) => {
              const value = w.pending ? "待更新" : w.remainingPercent != null ? `剩餘 ${w.remainingPercent}%` : "未知";
              const reset = w.resetAt ? ` · ${w.pending ? "已於" : "重設於"} ${resetText(w.resetAt)}${w.pending ? " 重設" : ""}` : "";
              return `<div class="row-sub" data-quota-window="${esc(w.label ?? "unlabeled")}"${w.pending ? ' data-quota-pending="1"' : ""}>${esc(winLabel(w.label))} · ${esc(value)}${esc(reset)}</div>`;
            })
            .join("");
          const sourceNote =
            view.source === "deskcat"
              ? `最後觀測 ${view.observedAt ? esc(resetText(view.observedAt)) : "未知"} · 來源 DeskCat 面板`
              : "來源 OmniKit 採集器（各視窗取最大使用率，未標示是哪個視窗）";
          return `<li class="data-row" data-quota-source="${view.source}">
            <div class="row-main">
              <div class="row-title-line">
                <span class="pill mono">${esc(a.provider || "agent")}</span>
                <span class="row-title mono">${esc(a.instance || "default")}</span>
                <span class="meta-text">${esc(headline)}</span>
              </div>
              ${tight ? `<div class="meter"><i class="${cls}" style="width:${tight.remainingPercent}%"></i></div>` : ""}
              ${windowRows}
              <div class="row-sub">${sourceNote}</div>
            </div>
          </li>`;
        })
        .join("");
      accBody = rows ? `<ul class="data-list">${rows}</ul>` : `<div class="empty-hint">無已登記帳號快取紀錄。</div>`;
    }
  }

  host.innerHTML = `${warRoomHtml}${projectsHtml}
    <div class="two-col">
      <section class="surface">
        <div class="surface-head">
          <h2>OmniKeep 雙向待辦收件匣</h2>
          <span class="meta-text">b2.omnikeep_inbox</span>
        </div>
        ${inboxBody}
      </section>
      <section class="surface">
        <div class="surface-head">
          <h2>多帳號額度快取總覽</h2>
          <span class="meta-text">只讀 T3 usageLimits · 零 OAuth 接觸</span>
        </div>
        ${accBody}
      </section>
    </div>`;

  const defBox = document.getElementById("deferred-drawer") as HTMLDetailsElement | null;
  if (defBox) {
    defBox.addEventListener("toggle", () => {
      deferredDrawerOpen = defBox.open;
    });
  }
}

// ------------------------------------------------------------------ Tab 2: Preview Gallery (PR #61)

function renderPreviewPackCard(proj: NonNullable<CockpitSnapshot["projects"]>[number], pack: PreviewPack): string {
  const pid = String(proj.id || proj.name || "");
  const draft = getPreviewDraft(pid, pack);
  const items = cleanArr<PreviewItem>(pack.items);
  const groups = [...new Set(items.map((it) => it.group || "").filter(Boolean))];
  const visibleItems = items.filter((it) => {
    if (draft.group !== "all" && (it.group || "") !== draft.group) return false;
    if (draft.hideRejected && draft.rejected.has(it.id)) return false;
    return true;
  });
  const isPending = pack.status === "pending";
  const statusCls = isPending
    ? "pill-accent"
    : pack.status === "decided" || pack.status === "resolved"
      ? "pill-good"
      : "";
  const pickedCount = draft.picked.size;
  const rejectedCount = draft.rejected.size;
  const writable = !isRemote && !isTauri;
  const saveKey = pvKey(pid, pack.id);
  const isBusy = previewSaving.has(saveKey);

  const groupBar = groups.length
    ? `<div class="seg-group" role="group" aria-label="樣品分組">
        <button type="button" class="seg-btn ${draft.group === "all" ? "is-active" : ""}" data-pv-group="${esc(pid)}" data-pack="${esc(pack.id)}" data-val="all" aria-pressed="${draft.group === "all"}">全部 (${items.length})</button>
        ${groups.map((g) => `<button type="button" class="seg-btn ${draft.group === g ? "is-active" : ""}" data-pv-group="${esc(pid)}" data-pack="${esc(pack.id)}" data-val="${esc(g)}" aria-pressed="${draft.group === g}">${esc(g)}</button>`).join("")}
      </div>`
    : "";

  const cardsHtml = visibleItems
    .map((it) => {
      const picked = draft.picked.has(it.id);
      const rejected = draft.rejected.has(it.id);
      const noteVal = draft.itemNotes[it.id] || "";
      const simHint =
        Array.isArray(it.similar_to) && it.similar_to.length
          ? `<span class="pill pill-warn" title="與 ${esc(it.similar_to.join(", "))} 多項特徵重疊">近似 ${esc(it.similar_to[0])}</span>`
          : "";
      const safeU = safePreviewUrl(it.url);
      return `<article class="pv-card ${picked ? "is-picked" : ""} ${rejected ? "is-rejected" : ""}">
        <div class="pv-card-top">
          <div>
            <div class="pv-card-title">${esc(it.label || it.id)}</div>
            <div class="pv-card-meta">
              ${it.is_baseline ? `<span class="pill pill-accent">現行基準</span>` : ""}
              ${it.group ? `<span class="pill">${esc(it.group)}</span>` : ""}
              ${simHint}
            </div>
          </div>
          <div class="pv-toolbar-group">
            <button type="button" class="btn btn-sm ${picked ? "btn-primary" : "btn-subtle"}" data-pv-pick="${esc(pid)}" data-pack="${esc(pack.id)}" data-item="${esc(it.id)}" aria-pressed="${picked}" title="勾選為候選版本">${picked ? "★ 已選" : "☆ 候選"}</button>
            <button type="button" class="btn btn-sm btn-subtle" data-pv-reject="${esc(pid)}" data-pack="${esc(pack.id)}" data-item="${esc(it.id)}" aria-pressed="${rejected}" title="${rejected ? "取消淘汰" : "淘汰此版"}">${rejected ? "復原" : "淘汰"}</button>
          </div>
        </div>
        ${it.desc ? `<p class="pv-card-desc">${esc(it.desc)}</p>` : ""}
        <div class="pv-card-actions">
          ${safeU ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-open-dlg="${esc(pid)}" data-pack="${esc(pack.id)}" data-item="${esc(it.id)}" data-mode="single">預覽</button>` : ""}
          ${safeU ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-popup="${esc(safeU)}" data-vp="phone" data-title="${esc(it.id)}">手機窗</button>` : ""}
          ${safeU ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-popup="${esc(safeU)}" data-vp="desktop" data-title="${esc(it.id)}">桌機窗</button>` : ""}
        </div>
        <input type="text" class="pv-card-note" data-pv-item-note="${esc(pid)}" data-pack="${esc(pack.id)}" data-item="${esc(it.id)}" value="${esc(noteVal)}" placeholder="這版單獨短評（例：喜歡底部導覽列）" />
      </article>`;
    })
    .join("");

  const decidedBanner =
    pack.decision && !isPending
      ? `<div class="pv-decided-summary">
          <span>上次拍板：<strong>${esc(PV_ACTION_LABEL[pack.decision.action || ""] || pack.decision.action || "已拍板")}</strong>${
            pack.decision.picked_ids?.length ? ` · 選定 ${esc(pack.decision.picked_ids.join("、"))}` : ""
          }${pack.decision.note ? ` · ${esc(pack.decision.note)}` : ""}</span>
          <div class="pv-toolbar-group">
            <button type="button" class="btn btn-sm btn-subtle" data-pv-copy="${esc(pid)}" data-pack="${esc(pack.id)}">複製拍板指令</button>
            ${writable ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-quick-act="${esc(pid)}" data-pack="${esc(pack.id)}" data-act="reopen" ${isBusy ? "disabled" : ""}>重新打開待選</button>` : ""}
            ${writable && pack.status !== "archived" ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-quick-act="${esc(pid)}" data-pack="${esc(pack.id)}" data-act="archive" ${isBusy ? "disabled" : ""}>歸檔</button>` : ""}
          </div>
        </div>`
      : "";

  const actionOptions = Object.entries(PV_ACTION_LABEL)
    .map(([k, lbl]) => `<option value="${k}" ${draft.action === k ? "selected" : ""}>${esc(lbl)}</option>`)
    .join("");

  const safeIndexUrl = safePreviewUrl(pack.index_url);

  return `<article class="pv-pack ${isPending ? "is-pending" : ""}" data-pv-pack-root="${esc(pid)}::${esc(pack.id)}">
    <div class="pv-pack-head">
      <div>
        <div class="pv-pack-title-row">
          <span class="pill">${esc(proj.name || pid)}</span>
          <h3 class="pv-pack-title">${esc(pack.title || pack.id)}</h3>
          <span class="pill ${statusCls}">${esc(PV_STATUS_LABEL[pack.status || ""] || pack.status || "待挑選")}</span>
          <span class="pill">${esc(PV_KIND_LABEL[pack.kind || ""] || pack.kind || "多版比較")}</span>
          <span class="pill num">${items.length} 項</span>
          ${pickedCount ? `<span class="pill pill-good num">已選 ${pickedCount}</span>` : ""}
          ${rejectedCount ? `<span class="pill num">已淘汰 ${rejectedCount}</span>` : ""}
        </div>
        <p class="pv-pack-sub">${pack.summary ? `${esc(pack.summary)} · ` : ""}<code class="mono">${esc(pack.rel_dir || pack.id)}</code></p>
        ${pack.question ? `<p class="pv-question">${esc(pack.question)}</p>` : ""}
      </div>
      <div class="pv-toolbar-group">
        ${items.length >= 2 ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-open-dlg="${esc(pid)}" data-pack="${esc(pack.id)}" data-mode="compare">同頁雙欄並排</button>` : ""}
        ${writable && items.length >= 1 ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-chrome="${esc(pid)}" data-pack="${esc(pack.id)}" data-layout="phone_row" title="用本機 Chrome 獨立視窗並排開啟">Chrome 手機列${pickedCount ? ` (${pickedCount})` : ""}</button>` : ""}
        ${writable && items.length >= 1 ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-chrome="${esc(pid)}" data-pack="${esc(pack.id)}" data-layout="side_by_side" title="用本機 Chrome 雙欄獨立視窗並排開啟">Chrome 雙欄</button>` : ""}
        ${safeIndexUrl ? `<a class="btn btn-sm btn-subtle" href="${esc(safeIndexUrl)}" target="_blank" rel="noopener noreferrer">原啟動頁</a>` : ""}
      </div>
    </div>

    <div class="pv-toolbar">
      ${groupBar || `<span class="meta-text">先點「預覽」或「同頁雙欄並排」比對，再勾選候選與留備註拍板</span>`}
      <div class="pv-toolbar-group">
        ${rejectedCount ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-hide-rej="${esc(pid)}" data-pack="${esc(pack.id)}">${draft.hideRejected ? `顯示已淘汰 (${rejectedCount})` : `隱藏已淘汰 (${rejectedCount})`}</button>` : ""}
      </div>
    </div>

    <div class="pv-grid">${cardsHtml || `<div class="empty-hint">此篩選條件下沒有項目</div>`}</div>

    ${decidedBanner}

    <div class="pv-decision-bar">
      <div class="pv-decision-row">
        <select class="ctrl-select" aria-label="拍板動作" data-pv-action="${esc(pid)}" data-pack="${esc(pack.id)}">${actionOptions}</select>
        <input type="text" class="ctrl-input pv-note-input" data-pv-note="${esc(pid)}" data-pack="${esc(pack.id)}" value="${esc(draft.note)}" placeholder="總體拍板／混搭備註（例：主採 OKX 版，卡片間距改採 Neon-3）" />
        ${
          writable
            ? `<button type="button" class="btn btn-sm btn-primary" data-pv-submit="${esc(pid)}" data-pack="${esc(pack.id)}" ${isBusy ? "disabled" : ""}>${isBusy ? "儲存中…" : "儲存拍板並複製指令"}</button>`
            : `<button type="button" class="btn btn-sm btn-primary" data-pv-copy="${esc(pid)}" data-pack="${esc(pack.id)}">複製拍板回覆（唯讀模式）</button>`
        }
      </div>
    </div>
  </article>`;
}

function renderPreviewsPane() {
  const host = $("previews-content");
  if (isTauri) {
    host.innerHTML = `<section class="surface"><div class="empty-hint">樣品預覽畫廊與沙盒託管由 Web 版指揮中心（<code>:8765</code>）提供；請由瀏覽器開啟 Web 版指揮中心檢視與拍板。</div></section>`;
    return;
  }
  if (!cockpitSnap || !cockpitSnap.exists || cockpitSnap.corrupted) {
    host.innerHTML = `<div class="surface"><div class="empty-hint">目前無可用快照資料，請先刷新快照。</div></div>`;
    return;
  }
  const entries = allPreviewEntries();
  const projectNames = [...new Map(entries.map((e) => [String(e.project.id || ""), String(e.project.name || e.project.id || "")])).entries()];
  const filtered = previewProjectFilter
    ? entries.filter((e) => String(e.project.id || "").toLowerCase() === previewProjectFilter.toLowerCase())
    : entries;
  const pending = filtered.filter((e) => e.pack.status === "pending");
  const others = filtered.filter((e) => e.pack.status !== "pending");

  const filterBar = projectNames.length > 1
    ? `<div class="seg-group" role="group" aria-label="依專案篩選預覽包">
        <button type="button" class="seg-btn ${!previewProjectFilter ? "is-active" : ""}" data-pv-proj-filter="">全部專案 (${entries.length})</button>
        ${projectNames.map(([id, name]) => `<button type="button" class="seg-btn ${previewProjectFilter.toLowerCase() === id.toLowerCase() ? "is-active" : ""}" data-pv-proj-filter="${esc(id)}">${esc(name)}</button>`).join("")}
      </div>`
    : "";

  const bodyHtml = !filtered.length
    ? `<div class="empty-hint">目前沒有跨專案樣品預覽包。於專案內輸出靜態頁至 <code>.omnikit/previews/&lt;pack&gt;/</code> 或執行 <code>cockpit.py preview init</code> 後刷新快照即可顯示。</div>`
    : `
      ${pending.length ? `<div class="stack-lg">${pending.map((e) => renderPreviewPackCard(e.project, e.pack)).join("")}</div>` : `<div class="empty-hint">目前沒有待挑選的預覽包。</div>`}
      ${
        others.length
          ? `<details class="pv-archived-details" id="pv-archived-global"${previewArchivedOpen.has("__all__") || pending.length === 0 ? " open" : ""}>
              <summary>已拍板／歸檔預覽包（${others.length} 組）</summary>
              <div class="pv-archived-list">${others.map((e) => renderPreviewPackCard(e.project, e.pack)).join("")}</div>
            </details>`
          : ""
      }`;

  host.innerHTML = `<section class="surface">
    <div class="surface-head">
      <div>
        <h2>跨專案待挑選樣品與靜態預覽</h2>
        <span class="meta-text">單埠 :8765 沙盒隔離託管 · 拍板同步寫入 omnikit.preview.decision.json 供 Agent 接續</span>
      </div>
      ${filterBar}
    </div>
    ${bodyHtml}
  </section>`;

  const archBox = document.getElementById("pv-archived-global") as HTMLDetailsElement | null;
  if (archBox) {
    archBox.addEventListener("toggle", () => {
      if (archBox.open) previewArchivedOpen.add("__all__");
      else previewArchivedOpen.delete("__all__");
    });
  }
}

function openPreviewDialog(pid: string, packId: string, opts: { mode?: "single" | "compare"; itemId?: string; viewport?: "desktop" | "phone" } = {}) {
  const found = findPreviewPack(pid, packId);
  if (!found) return;
  const { pack } = found;
  const items = cleanArr<PreviewItem>(pack.items);
  if (!items.length) return;
  const draft = getPreviewDraft(pid, pack);
  const mode: "single" | "compare" = opts.mode === "compare" && items.length >= 2 ? "compare" : "single";
  const vp: "desktop" | "phone" = opts.viewport || (pack.default_viewport === "phone" ? "phone" : "desktop");
  const activeId = opts.itemId && items.some((x) => x.id === opts.itemId) ? opts.itemId : items[0].id;
  const compareIds = [...draft.picked].filter((id) => items.some((x) => x.id === id)).slice(0, 2);
  for (const it of items) {
    if (compareIds.length >= 2) break;
    if (!compareIds.includes(it.id)) compareIds.push(it.id);
  }
  previewDialogState = { open: true, pid, packId, mode, viewport: vp, activeId, compareIds };
  renderPreviewDialog();
  const dlg = $("dlg-preview") as HTMLDialogElement;
  if (dlg && !dlg.open) dlg.showModal();
}

function closePreviewDialog() {
  previewDialogState.open = false;
  const dlg = $("dlg-preview") as HTMLDialogElement;
  if (dlg?.open) dlg.close();
}

function renderPreviewDialog() {
  const d = previewDialogState;
  if (!d.open) return;
  const found = findPreviewPack(d.pid, d.packId);
  if (!found) return;
  const { project, pack } = found;
  const items = cleanArr<PreviewItem>(pack.items);
  if (!items.length) return;
  const draft = getPreviewDraft(d.pid, pack);
  const activeItem = items.find((x) => x.id === d.activeId) || items[0];

  $("pv-dlg-title").textContent = `${project.name || project.id} · ${pack.title || pack.id}`;
  $("pv-dlg-sub").textContent = d.mode === "compare" ? "同頁雙欄對比（沙盒隔離）" : `${activeItem.label || activeItem.id}（沙盒隔離）`;
  const extBtn = $("pv-dlg-ext") as HTMLAnchorElement;
  const extUrl = safePreviewUrl(activeItem.url);
  extBtn.href = extUrl || "#";
  extBtn.hidden = !extUrl;

  for (const b of document.querySelectorAll<HTMLButtonElement>("#pv-mode-switch [data-pv-mode]")) {
    const on = b.dataset.pvMode === d.mode;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
    if (b.dataset.pvMode === "compare") b.disabled = items.length < 2;
  }
  for (const b of document.querySelectorAll<HTMLButtonElement>("#pv-vp-switch [data-pv-vp]")) {
    const on = b.dataset.pvVp === d.viewport;
    b.classList.toggle("is-active", on);
    b.setAttribute("aria-pressed", String(on));
  }

  $("pv-dlg-chips").innerHTML = items
    .map((it, idx) => {
      const isAct = d.mode === "single" ? it.id === d.activeId : d.compareIds.includes(it.id);
      const cls = [
        "pv-chip",
        isAct ? "is-active" : "",
        draft.picked.has(it.id) ? "is-picked" : "",
        draft.rejected.has(it.id) ? "is-rejected" : "",
      ]
        .filter(Boolean)
        .join(" ");
      return `<button type="button" class="${cls}" data-pv-dlg-chip="${esc(it.id)}">${idx < 9 ? `<span class="num">${idx + 1}</span>` : ""}${esc(it.label || it.id)}${it.is_baseline ? " · 基準" : ""}</button>`;
    })
    .join("");

  const stage = $("pv-dlg-stage");
  const desiredSlots =
    d.mode === "compare"
      ? [
          items.find((x) => x.id === d.compareIds[0]) || items[0],
          items.find((x) => x.id === d.compareIds[1]) || items[1] || items[0],
        ]
      : [activeItem];
  const curPanes = Array.from(stage.querySelectorAll<HTMLElement>("[data-pv-pane-wrap]"));
  const sameStructure = stage.dataset.pvMode === d.mode && curPanes.length === desiredSlots.length;
  const vpCls = d.viewport === "phone" ? "vp-phone" : "";

  if (sameStructure) {
    desiredSlots.forEach((slotItem, idx) => {
      const wrap = curPanes[idx];
      wrap.classList.toggle("vp-phone", d.viewport === "phone");
      const pickBtn = wrap.querySelector<HTMLButtonElement>("[data-pv-dlg-pick]");
      const rejBtn = wrap.querySelector<HTMLButtonElement>("[data-pv-dlg-rej]");
      if (pickBtn) {
        pickBtn.dataset.pvDlgPick = slotItem.id;
        const isPk = draft.picked.has(slotItem.id);
        pickBtn.classList.toggle("btn-primary", isPk);
        pickBtn.classList.toggle("btn-subtle", !isPk);
        pickBtn.textContent = isPk ? "★ 已選" : "☆ 候選";
      }
      if (rejBtn) {
        rejBtn.dataset.pvDlgRej = slotItem.id;
        rejBtn.textContent = draft.rejected.has(slotItem.id) ? "復原" : "淘汰";
      }
      const sel = wrap.querySelector<HTMLSelectElement>("[data-pv-pane-slot]");
      if (sel && sel.value !== slotItem.id) sel.value = slotItem.id;
      const ttl = wrap.querySelector<HTMLElement>("[data-pv-pane-title]");
      if (ttl) ttl.textContent = slotItem.label || slotItem.id;
      if (wrap.dataset.itemId !== slotItem.id) {
        wrap.dataset.itemId = slotItem.id;
        const fr = wrap.querySelector<HTMLIFrameElement>("iframe.pv-frame");
        const safeU = safePreviewUrl(slotItem.url);
        if (fr) {
          fr.title = slotItem.label || "樣品預覽";
          fr.src = safeU;
        }
      }
    });
  } else {
    stage.dataset.pvMode = d.mode;
    stage.innerHTML = desiredSlots
      .map((item, slotIdx) => {
        const safeU = safePreviewUrl(item.url);
        const optsHtml = items
          .map((x) => `<option value="${esc(x.id)}" ${x.id === item.id ? "selected" : ""}>${esc(x.label || x.id)}${x.is_baseline ? "（基準）" : ""}</option>`)
          .join("");
        const isPk = draft.picked.has(item.id);
        return `<div class="pv-pane ${vpCls}" data-pv-pane-wrap="${slotIdx}" data-item-id="${esc(item.id)}">
          <div class="pv-pane-bar">
            ${
              d.mode === "compare"
                ? `<select class="ctrl-select" aria-label="第 ${slotIdx + 1} 欄版本" data-pv-pane-slot="${slotIdx}">${optsHtml}</select>`
                : `<strong data-pv-pane-title="${slotIdx}">${esc(item.label || item.id)}</strong>`
            }
            <div class="pv-toolbar-group">
              <button type="button" class="btn btn-sm ${isPk ? "btn-primary" : "btn-subtle"}" data-pv-dlg-pick="${esc(item.id)}">${isPk ? "★ 已選" : "☆ 候選"}</button>
              <button type="button" class="btn btn-sm btn-subtle" data-pv-dlg-rej="${esc(item.id)}">${draft.rejected.has(item.id) ? "復原" : "淘汰"}</button>
            </div>
          </div>
          <iframe class="pv-frame" title="${esc(item.label || "樣品預覽")}" sandbox="allow-scripts allow-forms allow-modals" src="${esc(safeU)}"></iframe>
        </div>`;
      })
      .join("");
  }

  const focusItem = d.mode === "compare" ? desiredSlots[1] || desiredSlots[0] : activeItem;
  const focusUrl = safePreviewUrl(focusItem.url);
  $("pv-dlg-foot-actions").innerHTML = focusUrl
    ? `<button type="button" class="btn btn-sm btn-subtle" data-pv-popup="${esc(focusUrl)}" data-vp="phone" data-title="${esc(focusItem.id)}">開手機獨立窗</button>
       <button type="button" class="btn btn-sm btn-subtle" data-pv-popup="${esc(focusUrl)}" data-vp="desktop" data-title="${esc(focusItem.id)}">開桌機獨立窗</button>`
    : "";
}

async function submitThreadDeferred(threadId: string, deferred: boolean, projectId: string, title = "") {
  if (!threadId || deferInflight.has(threadId)) return;
  deferInflight.add(threadId);
  renderOverviewPane();
  try {
    const res = await call<{ ok?: boolean; cockpit?: CockpitSnapshot }>("set_omnikit_thread_deferred", {
      threadId,
      deferred,
      projectId,
      title,
    });
    if (res?.cockpit) {
      cockpitSnap = res.cockpit;
      renderTopChrome();
    } else {
      await loadCockpit(false);
    }
    showToast(deferred ? "已移入「稍後處理」抽屜" : "已從「稍後處理」恢復回戰情佇列");
  } catch (err) {
    showToast(`更新暫緩狀態失敗：${(err as Error).message}`);
  } finally {
    deferInflight.delete(threadId);
    renderOverviewPane();
  }
}

async function submitPreviewDecision(pid: string, packId: string, overrideAction?: string) {
  const found = findPreviewPack(pid, packId);
  if (!found) return;
  const { project, pack } = found;
  const draft = getPreviewDraft(pid, pack);
  const action = overrideAction || draft.action || "use";
  const key = pvKey(pid, packId);
  if (previewSaving.has(key)) return;
  previewSaving.add(key);
  renderPreviewsPane();
  try {
    const res = await call<{ ok?: boolean; copy_prompt?: string; cockpit?: CockpitSnapshot }>("save_omnikit_preview_decision", {
      projectId: pid,
      packId,
      action,
      picked_ids: [...draft.picked],
      rejected_ids: [...draft.rejected],
      item_notes: draft.itemNotes,
      note: draft.note,
    });
    if (res?.cockpit) {
      cockpitSnap = res.cockpit;
      renderTopChrome();
    } else {
      await loadCockpit(false);
    }
    if (overrideAction === "reopen") {
      showToast("已重新開啟為待挑選");
    } else if (overrideAction === "archive") {
      showToast("已歸檔預覽包");
    } else {
      const prompt = res?.copy_prompt || buildPreviewCopyPrompt(String(project.name || pid), pack, draft);
      const copied = await copyTextSafe(prompt);
      showToast(copied ? "已儲存拍板並複製指令到剪貼簿" : "已儲存拍板至決策檔");
    }
  } catch (err) {
    showToast(`儲存拍板失敗：${(err as Error).message}`);
  } finally {
    previewSaving.delete(key);
    renderOverviewPane();
    renderPreviewsPane();
  }
}

// ------------------------------------------------------------------ Tab 2: Rules & Memory Hub

function populateMemProjectSelect() {
  const sel = $("mem-project-select") as HTMLSelectElement;
  const current = sel.value;
  const projects = cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap?.projects);
  const opts = [`<option value="">全部專案（跨專案檢索）</option>`];
  for (const p of projects) {
    const id = String(p.id || "");
    if (!id) continue;
    opts.push(`<option value="${esc(id)}">${esc(p.name || id)}</option>`);
  }
  sel.innerHTML = opts.join("");
  if (current && Array.from(sel.options).some((o) => o.value === current)) {
    sel.value = current;
  } else if (projects.some((p) => p.id === "OmniKit")) {
    sel.value = "OmniKit";
  }
}

async function runMemQuery() {
  const sel = $("mem-project-select") as HTMLSelectElement;
  const inp = $("mem-query-input") as HTMLInputElement;
  const btn = $("btn-mem-search") as HTMLButtonElement;
  const box = $("mem-results");
  btn.disabled = true;
  box.innerHTML = `<div class="skeleton-block"></div>`;
  try {
    const res = await call<MemSearchPayload>("search_omnikit_mem", {
      projectId: sel.value,
      query: inp.value.trim(),
    });
    if (!res.ok) {
      box.innerHTML = `<div class="banner banner-bad"><span>記憶檢索失敗：${esc(res.error || "未知錯誤")}</span></div>`;
      return;
    }
    if (!inp.value.trim()) {
      const hotText = (res.hot || "").trim();
      box.innerHTML = hotText
        ? `<div class="sub-heading">專案凍結開場熱頭（&lt;= 1 KB · 無動態秒級時間戳）</div><pre class="hot-pre">${esc(hotText)}</pre>`
        : `<div class="empty-hint">此專案目前無有效定案熱頭，請輸入關鍵詞進行全文檢索。</div>`;
      return;
    }
    const items = cleanArr<NonNullable<MemSearchPayload["items"]>[number]>(res.items);
    if (!items.length) {
      box.innerHTML = `<div class="empty-hint">找不到符合「${esc(inp.value.trim())}」的決策、規格或報告。</div>`;
      return;
    }
    box.innerHTML = `<ul class="data-list">${items
      .map(
        (it) => `<li class="data-row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill ${it.kind === "decision" ? "pill-accent" : ""}">${esc(it.kind || "doc")}</span>
              <span class="pill mono">${esc(it.project_id || "")}</span>
              <span class="row-title">${esc(it.title || it.doc_id || "")}</span>
              ${it.valid_from ? `<span class="meta-text">${esc(it.valid_from)}</span>` : ""}
            </div>
            ${it.why ? `<div class="row-sub"><strong>理由：</strong>${esc(it.why)}</div>` : ""}
            ${it.revisit_when ? `<div class="row-sub"><strong>改判條件：</strong>${esc(it.revisit_when)}</div>` : ""}
            ${it.snippet ? `<div class="row-sub">${esc(it.snippet.slice(0, 220))}</div>` : ""}
            ${it.tree_context ? `<div class="meta-text mono">${esc(it.tree_context)}</div>` : ""}
          </div>
        </li>`,
      )
      .join("")}</ul>`;
  } catch (err) {
    box.innerHTML = `<div class="banner banner-bad"><span>呼叫檢索介面失敗：${esc((err as Error).message)}</span></div>`;
  } finally {
    btn.disabled = false;
  }
}

function renderMemoryGovernance() {
  const host = $("memory-governance");
  const projects = cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap?.projects);

  let bridgeTable = "";
  if (!cockpitSnap?.b2_ready) {
    bridgeTable = `<div class="empty-hint">${esc(W4_UNCOMPUTED_MSG)}</div>`;
  } else {
    const rows = projects
      .map((p) => {
        const pid = String(p.id || "");
        const b2p = lookupB2Project(pid);
        const rb = b2p?.rules_bridge;
        const mm = b2p?.mem;
        const badge = rb?.status === "ok" ? bridgeLabel(rb.state) : { label: rb?.reason || "不可用", cls: "pill-warn" };
        return `<tr>
          <td><strong>${esc(p.name || pid)}</strong></td>
          <td><span class="pill ${badge.cls}">${esc(badge.label)}</span></td>
          <td class="mono">${rb?.status === "ok" ? fmtBytes(rb.agents_bytes) : "—"}</td>
          <td class="mono">${rb?.status === "ok" ? fmtBytes(rb.claude_bytes) : "—"}</td>
          <td class="num">${mm?.status === "ok" ? `${finiteNum(mm.decisions_active, 0)} 筆（熱頭 ${fmtBytes(mm.hot_bytes)}）` : esc(mm?.reason || "—")}</td>
        </tr>`;
      })
      .join("");
    bridgeTable = `<div class="table-wrap"><table class="data-table">
      <thead><tr><th>專案</th><th>AGENTS.md ↔ CLAUDE.md 狀態</th><th>AGENTS.md</th><th>CLAUDE.md</th><th>有效定案與熱頭</th></tr></thead>
      <tbody>${rows || `<tr><td colspan="5">無專案資料</td></tr>`}</tbody>
    </table></div>`;
  }

  const patches = cleanArr<Record<string, string>>(cockpitSnap?.patches);
  const patchRows = patches
    .map((pt) => {
      const id = pt.id || pt.rule || pt.target || "patch";
      const due = pt.review_after || pt.expires || pt.until || "";
      const desc = pt.reason || pt.note || pt.description || "";
      return `<li class="data-row">
        <div class="row-main">
          <div class="row-title-line">
            <span class="row-title mono">${esc(id)}</span>
            ${pt.target ? `<span class="pill">${esc(pt.target)}</span>` : ""}
            ${due ? `<span class="pill pill-warn">複查／到期：${esc(due)}</span>` : ""}
          </div>
          ${desc ? `<div class="row-sub">${esc(desc)}</div>` : ""}
        </div>
      </li>`;
    })
    .join("");

  const rulesDoctor = cleanArr<NonNullable<DoctorPayload["rules_rows"]>[number]>(doctorData?.rules_rows);
  const rulesDocHtml = rulesDoctor.length
    ? `<ul class="data-list">${rulesDoctor
        .map(
          (r) => `<li class="data-row">
            <div class="row-main">
              <div class="row-title-line">
                <span class="pill ${r.status === "ok" ? "pill-good" : r.status === "warn" ? "pill-warn" : "pill-bad"}">${esc(r.status)}</span>
                <span class="pill">${esc(r.area)}</span>
                ${r.agent ? `<span class="row-title">${esc(r.agent)}</span>` : ""}
                <span>${esc(r.item)}</span>
              </div>
              <div class="row-sub">${esc(r.detail)}</div>
            </div>
          </li>`,
        )
        .join("")}</ul>`
    : "";

  host.innerHTML = `
    <section class="surface">
      <div class="surface-head">
        <h2>全域＋各專案 AGENTS.md 雙層橋接對帳</h2>
        <span class="meta-text">單一真源 AGENTS.md ＋ 12B @AGENTS.md 橋接</span>
      </div>
      ${bridgeTable}
      ${rulesDocHtml ? `<div class="sub-heading">三家全域規則與記憶核心接線（Doctor 實測）</div>${rulesDocHtml}` : ""}
    </section>
    <section class="surface">
      <div class="surface-head">
        <h2>規則補丁旁註與到期追蹤（patches.yaml）</h2>
        <span class="meta-text">防臨時修補永久滯留常駐規則</span>
      </div>
      ${patchRows ? `<ul class="data-list">${patchRows}</ul>` : `<div class="empty-hint">目前 patches.yaml 無待追蹤補丁項目。</div>`}
    </section>`;
}

// ------------------------------------------------------------------ Tab 3: Workbench & Startup Token Budget

const STALE_RETRY_MS = 2000;
const STALE_MAX_TRIES = 15;
const staleTimers: Partial<Record<TabKey, number>> = {};
/** 每個慢分頁的請求序號：晚到的舊回應（序號不是最新）整份丟掉，不寫資料、不重畫、不排下一次。 */
const slowSeq: Partial<Record<TabKey, number>> = {};
/** 正在等使用者按下的「重新載入」（force）的那個序號；期間一般載入不發請求，免得把它擠掉。 */
const slowForceSeq: Partial<Record<TabKey, number>> = {};
/** 上一次畫上去的內容（分頁用到的狀態的 JSON）；內容沒變就不重畫，避免打斷正在操作的控制項。 */
const slowPainted: Partial<Record<TabKey, string>> = {};
/** 補取到上限仍是上一份：停止自動補取，畫面要說清楚（不能一直寫更新中）。 */
const slowGaveUp: Partial<Record<TabKey, boolean>> = {};

/** 結果的取得時間；server 正在背景重跑、重跑失敗或沒有在更新時，說清楚畫面上是哪一份。 */
function staleNote(d: SwrMeta | null | undefined, tab: TabKey): string {
  if (!d?.cached_at) return "";
  const at = esc(fmtShortTime(d.cached_at));
  if (d.refresh_error) return `<span class="pill pill-warn" data-stale-note="error">更新失敗（${esc(d.refresh_error)}），顯示 ${at} 的結果</span>`;
  if (d.stale && (d.refreshing === false || slowGaveUp[tab])) {
    return `<span class="pill pill-warn" data-stale-note="stuck">顯示 ${at} 的舊結果，尚未更新</span>`;
  }
  if (d.stale) return `<span class="pill pill-warn" data-stale-note="stale">顯示 ${at} 的結果，更新中…</span>`;
  return `<span class="meta-text" data-stale-note="fresh">結果時間 ${at}</span>`;
}

/**
 * 慢分頁（背後是 1–13 秒的 OmniKit 腳本）：手上有資料就先畫，不出現骨架；再向 server 取一次（新鮮期內是瞬回）。
 * 回來的是上一份（stale）而且 server 正在重跑，就每 2 秒再取，直到換成新資料或到上限。
 *
 * @param current 這個分頁畫面用到的狀態（第一個是主資料）。用它的內容判斷要不要重畫，不靠時間戳：
 *   Tauri 版的回應沒有 cached_at，一起抓回來的次要資料（Doctor 列、設定）變了也要重畫。
 * @param fetchAll 只抓資料、不寫任何狀態（回應可能因為過期而被丟掉）
 * @param apply 把這份回應寫進狀態，回主資料（用它的 stale／refreshing 決定要不要補取）
 */
async function loadSlowTab<T>(
  tab: TabKey,
  hostId: string,
  force: boolean,
  tries: number,
  current: () => unknown[],
  fetchAll: () => Promise<T>,
  apply: (data: T) => SwrMeta | null,
  render: () => void,
  again: (tries: number) => void,
) {
  // 使用者按的重新載入還沒回來：一般載入（切分頁、自動補取）不另外發請求，等它回來畫。
  if (!force && slowForceSeq[tab] != null) return;
  window.clearTimeout(staleTimers[tab]);
  const seq = (slowSeq[tab] ?? 0) + 1;
  slowSeq[tab] = seq;
  if (force) slowForceSeq[tab] = seq;
  const signature = () => JSON.stringify([current(), slowGaveUp[tab] ?? false]);
  if (current()[0] && !force) {
    if (tries === 0) {
      render();
      slowPainted[tab] = signature();
    }
  } else {
    $(hostId).innerHTML = `<div class="surface"><div class="skeleton-block"></div></div>`;
    slowPainted[tab] = undefined;
  }
  let data: T;
  try {
    data = await fetchAll();
  } finally {
    if (slowForceSeq[tab] === seq) slowForceSeq[tab] = undefined; // 失敗也要放開，不然這個分頁再也載不了
  }
  if (slowSeq[tab] !== seq) return; // 已經有更新的請求：這份不算數
  const main = apply(data);
  const waiting = Boolean(main?.stale) && main?.refreshing !== false && !main?.refresh_error;
  slowGaveUp[tab] = waiting && tries >= STALE_MAX_TRIES;
  const now = signature();
  if (now !== slowPainted[tab]) {
    slowPainted[tab] = now;
    render();
  }
  if (waiting && !slowGaveUp[tab]) {
    window.clearTimeout(staleTimers[tab]);
    staleTimers[tab] = window.setTimeout(() => {
      if (activeTab === tab) again(tries + 1);
    }, STALE_RETRY_MS);
  }
}

async function ensureWorkbenchLoaded(force = false, tries = 0) {
  await loadSlowTab(
    "workbench",
    "workbench-content",
    force,
    tries,
    () => [workbenchData, doctorData],
    () =>
      Promise.all([
        call<WorkbenchPayload>("get_omnikit_workbench", { force }).catch((e): WorkbenchPayload => ({ ok: false, error: (e as Error).message })),
        doctorData && !force ? Promise.resolve(doctorData) : call<DoctorPayload>("get_omnikit_doctor", { force }).catch(() => null),
      ]),
    ([wb, doc]) => {
      workbenchData = wb;
      if (doc) doctorData = doc;
      return wb;
    },
    renderWorkbenchPane,
    (n) => void ensureWorkbenchLoaded(false, n),
  );
}
function renderWorkbenchPane() {
  const host = $("workbench-content");
  if (!workbenchData || !workbenchData.ok) {
    host.innerHTML = `<div class="surface"><div class="banner banner-bad"><span>讀取工作台失敗：${esc(
      workbenchData?.error || "無法執行 kit.py show",
    )}</span></div></div>`;
    return;
  }

  const budgetEntries = Object.entries(workbenchData.budget ?? {});
  const budgetRows = budgetEntries
    .map(([agent, b]) => {
      const tok = finiteNum(b?.tokens, 0);
      const pct200k = finiteNum(b?.percent_of_200k, 0);
      const warnAt = Math.max(1, finiteNum(b?.warn_at, 10000));
      const dangerAt = Math.max(warnAt, finiteNum(b?.danger_at, 20000));
      const barWidth = Math.min(100, Math.round((tok * 100) / dangerAt));
      const cls = tok >= dangerAt ? "bad" : tok >= warnAt ? "warn" : "good";
      return `<li class="data-row">
        <div class="row-main">
          <div class="row-title-line">
            <span class="row-title">${esc(agent)}</span>
            <span class="pill ${cls === "good" ? "pill-good" : cls === "warn" ? "pill-warn" : "pill-bad"}">${tok.toLocaleString()} tok（佔 200k 之 ${pct200k}%）</span>
            <span class="meta-text">警戒線 ${warnAt.toLocaleString()} / 危險線 ${dangerAt.toLocaleString()} tok</span>
          </div>
          <div class="meter"><i class="${cls}" style="width:${barWidth}%"></i></div>
        </div>
      </li>`;
    })
    .join("");

  const auditRows = cleanArr<NonNullable<DoctorPayload["startup_budget"]>[number]>(doctorData?.startup_budget);
  const auditHtml = auditRows.length
    ? `<div class="sub-heading">全機真實開局總 Token 審計（含專案規則、自動 Skills、Eager MCP）</div>
       <ul class="data-list">${auditRows
         .map(
           (r) => `<li class="data-row">
             <div class="row-main">
               <div class="row-title-line">
                 <span class="pill ${r.status === "ok" ? "pill-good" : "pill-warn"}">${esc(r.agent || r.item)}</span>
                 <span class="row-title">${esc(r.item)}</span>
               </div>
               <div class="row-sub">${esc(r.detail)}</div>
             </div>
           </li>`,
         )
         .join("")}</ul>`
    : "";

  const items = cleanArr<Record<string, unknown>>(workbenchData.items);
  const itemRows = items
    .slice(0, 40)
    .map((it) => {
      const enabled = it.enabled !== false && it.status !== "disabled" && it.status !== "retired";
      return `<li class="data-row">
        <div class="row-main">
          <div class="row-title-line">
            <span class="pill ${enabled ? "pill-good" : ""}">${enabled ? "啟用" : esc(it.status || "停用")}</span>
            <span class="row-title mono">${esc(it.id || it.name || "tool")}</span>
            ${it.slot ? `<span class="pill">${esc(it.slot)}</span>` : ""}
            ${it.tier ? `<span class="meta-text">${esc(it.tier)}</span>` : ""}
          </div>
          ${it.summary || it.description ? `<div class="row-sub">${esc(it.summary || it.description)}</div>` : ""}
        </div>
      </li>`;
    })
    .join("");

  host.innerHTML = `
    <section class="surface">
      <div class="surface-head">
        <h2>啟動常駐 Token 預算治理</h2>
        <div class="row-actions">${staleNote(workbenchData, "workbench")}<button type="button" class="btn btn-subtle btn-sm" id="btn-reload-workbench">重新審計</button></div>
      </div>
      <div class="stat-strip">
        <span class="stat-pair"><span>目前 Profile</span><strong>${esc(workbenchData.active_profile || "default")}</strong></span>
        <span class="stat-pair"><span>完工回執閘門（done_check）</span><strong>${esc(workbenchData.done_check || "log")}</strong></span>
        <span class="stat-pair"><span>納管套件數</span><strong>${items.length}</strong></span>
      </div>
      ${budgetRows ? `<ul class="data-list">${budgetRows}</ul>` : `<div class="empty-hint">無常駐規則預算資料。</div>`}
      ${auditHtml}
    </section>
    <section class="surface">
      <div class="surface-head">
        <h2>工作台套件名冊（kit.yaml）</h2>
        <span class="meta-text">純手動斜線技能保持 0 常駐描述開銷</span>
      </div>
      ${itemRows ? `<ul class="data-list">${itemRows}</ul>` : `<div class="empty-hint">工作台名冊尚無套件條目。</div>`}
    </section>`;
}

// ------------------------------------------------------------------ Tab 4: Dispatch Stats & Self-Evolution

async function ensureDispatchLoaded(force = false, tries = 0) {
  await loadSlowTab(
    "dispatch",
    "dispatch-content",
    force,
    tries,
    () => [dispatchData, doctorData],
    () =>
      Promise.all([
        call<DispatchStatsPayload>("get_omnikit_dispatch_stats", { force }).catch((e): DispatchStatsPayload => ({ ok: false, error: (e as Error).message })),
        doctorData && !force ? Promise.resolve(doctorData) : call<DoctorPayload>("get_omnikit_doctor", { force }).catch(() => null),
      ]),
    ([ds, doc]) => {
      dispatchData = ds;
      if (doc) doctorData = doc;
      return ds;
    },
    renderDispatchPane,
    (n) => void ensureDispatchLoaded(false, n),
  );
}
function renderDispatchPane() {
  const host = $("dispatch-content");
  if (!dispatchData || !dispatchData.ok || !dispatchData.stats) {
    host.innerHTML = `<div class="surface"><div class="banner banner-bad"><span>讀取分派統計失敗：${esc(
      dispatchData?.error || "無法執行 dispatch.py stats",
    )}</span></div></div>`;
    return;
  }

  const st = dispatchData.stats;
  const vs = st.verify_summary ?? {};
  const tableRows = cleanArr<NonNullable<typeof st.clean_table>[number]>(st.clean_table)
    .map(
      (r) => `<tr>
        <td><span class="pill mono">${esc(r.level || "—")}</span></td>
        <td class="mono">${esc(r.model || "—")}</td>
        <td class="mono">${esc(r.thinking || "—")}</td>
        <td class="num">${finiteNum(r.ok, 0)} / ${finiteNum(r.n, 0)}</td>
        <td class="num">${fmtPct(r.model_ok_rate, true)}</td>
        <td class="num">${typeof r.median_duration_sec === "number" ? `${Math.round(r.median_duration_sec)}s` : "—"}</td>
        <td>${r.ceiling_warn ? `<span class="pill pill-warn">天花板警訊</span>` : r.low_sample ? `<span class="meta-text">樣本累積中</span>` : `<span class="pill pill-good">穩定</span>`}</td>
      </tr>`,
    )
    .join("");

  const dueCards = cleanArr<Record<string, unknown>>(dispatchData.due_cards);
  const pendingCards = cleanArr<Record<string, unknown>>(dispatchData.pending_cards);
  const evoRows = cleanArr<NonNullable<DoctorPayload["self_evolution"]>[number]>(doctorData?.self_evolution);

  const renderCardList = (cards: Array<Record<string, unknown>>, tag: string) =>
    cards
      .map(
        (c) => `<li class="data-row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="pill pill-warn">${esc(tag)}</span>
              <span class="row-title mono">${esc(c.id || c.name || c.tool || "card")}</span>
              ${c.review_after || c.revisit_at || c.due ? `<span class="meta-text">到期日：${esc(c.review_after || c.revisit_at || c.due)}</span>` : ""}
            </div>
            ${c.summary || c.reason || c.note ? `<div class="row-sub">${esc(c.summary || c.reason || c.note)}</div>` : ""}
          </div>
        </li>`,
      )
      .join("");

  host.innerHTML = `
    <section class="surface">
      <div class="surface-head">
        <h2>跨模型子任務分派與審查統計（Clean View）</h2>
        <div class="row-actions">${staleNote(dispatchData, "dispatch")}<button type="button" class="btn btn-subtle btn-sm" id="btn-reload-dispatch">重新統計</button></div>
      </div>
      <div class="stat-strip">
        <span class="stat-pair"><span>總委派紀錄</span><strong>${finiteNum(st.total, 0)}</strong></span>
        <span class="stat-pair"><span>排除環境因素有效判定</span><strong>${finiteNum(st.clean_judged, 0)}</strong></span>
        <span class="stat-pair"><span>跨家審查輪數</span><strong>${finiteNum(vs.evaluated_n, 0)}</strong></span>
        <span class="stat-pair"><span>審查實質抓漏率</span><strong>${fmtPct(vs.catch_rate, true)}（${finiteNum(vs.caught_n, 0)} 次）</strong></span>
      </div>
      <div class="table-wrap">
        <table class="data-table">
          <thead><tr><th>任務級別</th><th>模型</th><th>思考程度</th><th>通過 / 樣本</th><th>模型成功率</th><th>中位耗時</th><th>降檔閘狀態</th></tr></thead>
          <tbody>${tableRows || `<tr><td colspan="7">尚無分派統計樣本</td></tr>`}</tbody>
        </table>
      </div>
    </section>
    <section class="surface">
      <div class="surface-head">
        <h2>自進化到期實驗與工具決定帳（dispositions.py）</h2>
        <span class="meta-text">試行到期結算 · 待決工具卡巡檢</span>
      </div>
      ${
        evoRows.length
          ? `<ul class="data-list">${evoRows
              .map(
                (r) => `<li class="data-row"><div class="row-main">
                  <div class="row-title-line"><span class="pill ${r.status === "ok" ? "pill-good" : "pill-warn"}">${esc(r.status)}</span><span class="row-title">${esc(r.item)}</span></div>
                  <div class="row-sub">${esc(r.detail)}</div>
                </div></li>`,
              )
              .join("")}</ul>`
          : ""
      }
      ${
        dueCards.length || pendingCards.length
          ? `<div class="sub-heading">待結算／逾期項目</div><ul class="data-list">${renderCardList(dueCards, "改判日到期")}${renderCardList(pendingCards, "Pending 逾時")}</ul>`
          : `<div class="empty-hint" style="margin-top:12px">目前無逾期未結算的工具實驗卡。</div>`
      }
    </section>`;
}

// ------------------------------------------------------------------ Tab 5: Doctor & DeskCat Module

async function ensureDoctorLoaded(force = false, tries = 0) {
  // 設定只從 loadDeskSnapshot() 這一條路進來（它有序號保護）。這裡以前會自己另抓一次 get_snapshot，
  // 而且要等慢的 doctor 指令回來才寫進 appSettings：使用者在這段時間改的開關會被那份舊設定蓋回去。
  if (!appSettings && deskSnapshotInFlight === 0) void loadDeskSnapshot();
  await loadSlowTab(
    "doctor",
    "doctor-content",
    force,
    tries,
    () => [doctorData, appSettings],
    () =>
      Promise.all([
        call<DoctorPayload>("get_omnikit_doctor", { force }).catch((e): DoctorPayload => ({
          ok: false,
          error: (e as Error).message,
          counts: { ok: 0, warn: 0, fail: 0, unknown: 0 },
          rows: [],
        })),
      ]),
    ([doc]) => {
      doctorData = doc;
      return doc;
    },
    () => {
      updateDoctorBadge();
      renderDoctorPane();
    },
    (n) => void ensureDoctorLoaded(false, n),
  );
}
function updateDoctorBadge() {
  const badge = $("badge-doctor");
  const issues = finiteNum(doctorData?.counts?.fail, 0) + finiteNum(doctorData?.counts?.warn, 0);
  if (issues > 0) {
    badge.textContent = String(issues);
    badge.hidden = false;
  } else {
    badge.hidden = true;
  }
}

function renderDoctorPane() {
  const host = $("doctor-content");
  const showPet = appSettings?.showPet !== false;
  const privacyMask = appSettings?.petPrivacyMask !== false;
  const drawerHk = appSettings?.drawerHotkey ?? "Alt+O";
  const panelHk = appSettings?.hotkey ?? "Ctrl+T";
  const legacyListening = Boolean(cockpitSnap?.legacy_server?.listening);
  const legacyWatchdog = Boolean(cockpitSnap?.legacy_server?.watchdog_installed);
  const legacyActive = legacyListening || legacyWatchdog;
  const legacyStatusText = legacyListening
    ? `舊 :3780 伺服器執行中${legacyWatchdog ? "（含看門狗排程）" : ""}`
    : legacyWatchdog
      ? "舊看門狗排程仍啟用（可能自動拉起 :3780）"
      : "已退役收斂（本指揮中心每 90 秒自動採集快照）";

  const deskcatSection = `<section class="surface">
    <div class="surface-head">
      <div class="row-title-line">
        <svg class="ic" style="color:var(--accent)"><use href="#i-cat" /></svg>
        <h2>DeskCat 桌寵陪伴擴充模組與單一宿主治理</h2>
      </div>
      <span class="meta-text">OmniKit 指揮中心內建模組</span>
    </div>
    ${
      isRemote
        ? `<div class="empty-hint">目前為 Tailscale 遠端唯讀檢視；桌面浮動卡片與本機伺服器控制僅限本機操作。</div>`
        : `
      <div>
        <label class="toggle-row">
          <div class="row-main">
            <span class="row-title">啟用 DeskCat 桌面浮動卡片／桌寵模組</span>
            <span class="row-sub">關閉後隱藏桌面常駐浮動卡片，僅保留系統匣與指揮中心主視窗</span>
          </div>
          <input type="checkbox" class="switch-input" id="chk-deskcat-pet" ${showPet ? "checked" : ""} />
        </label>
        <label class="toggle-row">
          <div class="row-main">
            <span class="row-title">密碼輸入自動遮蔽貓爪（Privacy Paw Shield）</span>
            <span class="row-sub">聚焦密碼或敏感欄位時，桌寵與浮動 HUD 自動遮眼並暫停氣泡提示</span>
          </div>
          <input type="checkbox" class="switch-input" id="chk-deskcat-privacy" ${privacyMask ? "checked" : ""} />
        </label>
        <div class="data-row">
          <div class="row-main">
            <span class="row-title">密碼遮爪即時體驗測試</span>
            <span class="row-sub">點進右側密碼框即可觸發 <code>set_pet_privacy_shield</code>，離開焦點自動恢復</span>
          </div>
          <input type="password" id="test-password-shield" class="ctrl-input" style="max-width:220px" placeholder="點此測試自動遮爪…" autocomplete="off" />
        </div>
        <div class="data-row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">全域快捷鍵配置</span>
              <span class="pill mono">戰情抽屜：${esc(drawerHk || "未設定")}</span>
              <span class="pill mono">額度面板：${esc(panelHk || "未設定")}</span>
            </div>
            <span class="row-sub">按 <code>${esc(drawerHk || "Alt+O")}</code> 可隨時喚出輕量戰情抽屜快簽待拍板對話與額度</span>
          </div>
          <a href="/panel.html" class="btn btn-subtle btn-sm"${isTauri ? " hidden" : ""}>開啟輕量額度抽屜</a>
        </div>
        <div class="data-row">
          <div class="row-main">
            <div class="row-title-line">
              <span class="row-title">舊版常駐伺服器與看門狗收斂（127.0.0.1:3780）</span>
              <span class="pill ${legacyActive ? "pill-warn" : "pill-good"}">${esc(legacyStatusText)}</span>
            </div>
            <span class="row-sub">一鍵卸載舊 Startup 自啟與看門狗排程、停止 :3780，並由本單一宿主接管定期快照採集與按需 Tailscale 唯讀檢視</span>
          </div>
          ${
            legacyActive
              ? `<button type="button" class="btn btn-subtle btn-sm" id="btn-retire-3780">退役舊 :3780 與看門狗</button>`
              : ""
          }
        </div>
      </div>`
    }
  </section>`;

  if (!doctorData) {
    host.innerHTML = deskcatSection;
    return;
  }

  const c = doctorData.counts ?? { ok: 0, warn: 0, fail: 0, unknown: 0 };
  const sortedRows = [...cleanArr<DoctorPayload["rows"][number]>(doctorData.rows)].sort((a, b) => {
    const rank = (s: string) => (s === "fail" ? 0 : s === "warn" ? 1 : 2);
    return rank(a.status) - rank(b.status);
  });

  const docRows = sortedRows
    .map(
      (r) => `<li class="data-row">
        <div class="row-main">
          <div class="row-title-line">
            <span class="pill ${r.status === "ok" ? "pill-good" : r.status === "warn" ? "pill-warn" : "pill-bad"}">${esc(r.status)}</span>
            <span class="pill">${esc(r.area)}</span>
            ${r.agent ? `<span class="row-title">${esc(r.agent)}</span>` : ""}
            <span>${esc(r.item)}</span>
          </div>
          <div class="row-sub">${esc(r.detail)}</div>
          ${r.item === "snapshot.json" && r.status === "warn" ? '<button type="button" class="btn btn-subtle btn-sm" data-show-warroom>查看戰情佇列</button>' : ""}
        </div>
      </li>`,
    )
    .join("");

  const doctorSection = `<section class="surface">
    <div class="surface-head">
      <h2>OmniKit Doctor 無帳本端到端健檢</h2>
      <div class="row-actions">
        ${staleNote(doctorData, "doctor")}<button type="button" class="btn btn-subtle btn-sm" id="btn-rerun-doctor">重新檢查</button>
        ${
          !isRemote
            ? `<button type="button" class="btn btn-primary btn-sm" id="btn-fix-doctor">執行三家同步修補</button>`
            : ""
        }
      </div>
    </div>
    ${
      doctorData.error
        ? `<div class="banner banner-bad"><span>${esc(doctorData.error)}</span></div>`
        : `<div class="stat-strip">
            <span class="stat-pair"><span>通過（OK）</span><strong>${c.ok}</strong></span>
            <span class="stat-pair"><span>提醒（WARN）</span><strong>${c.warn}</strong></span>
            <span class="stat-pair"><span>異常（FAIL）</span><strong>${c.fail}</strong></span>
          </div>
          <ul class="data-list">${docRows}</ul>`
    }
  </section>`;

  host.innerHTML = `${deskcatSection}${doctorSection}`;
}

// ------------------------------------------------------------------ Launch Worktree Drawer

function slugifyBranch(specId: string, projectId: string): string {
  const base = (specId || projectId || "task")
    .toLowerCase()
    .replace(/^s-\d{4}-\d{2}-\d{2}-/, "")
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 38);
  return `feat/${base || "cockpit-task"}`;
}

function openLaunchDrawer(projectId: string, specId = "", nextAc = "") {
  if (isRemote) return;
  const proj = cleanArr<NonNullable<CockpitSnapshot["projects"]>[number]>(cockpitSnap?.projects).find(
    (p) => String(p.id || "").toLowerCase() === projectId.toLowerCase(),
  );
  if (!proj) {
    showToast(`找不到專案 ${projectId}`);
    return;
  }
  ($("launch-project-id") as HTMLInputElement).value = String(proj.id || projectId);
  ($("launch-spec-id") as HTMLInputElement).value = specId;
  ($("launch-next-ac") as HTMLInputElement).value = nextAc;
  ($("launch-project-display") as HTMLInputElement).value = `${proj.name || proj.id}（${proj.path || "本機倉庫"}）`;
  ($("launch-base-ref") as HTMLInputElement).value = "origin/main";
  ($("launch-branch") as HTMLInputElement).value = slugifyBranch(specId, String(proj.id || projectId));
  ($("launch-prompt") as HTMLTextAreaElement).value = specId
    ? `請先讀取專案 NOW.md、AGENTS.md 與規格檔 ${specId}${
        nextAc ? `（優先落地驗收項 ${nextAc}）` : ""
      }，於本獨立 git worktree 完成實作、跑過確定性測試閘門並附上可重查證據。`
    : `請先讀取 ${proj.name || projectId} 的 NOW.md 與 AGENTS.md，於本獨立 git worktree 推進目前待辦任務並附上驗證證據。`;

  const fb = $("launch-feedback");
  fb.hidden = true;
  fb.innerHTML = "";
  $("launch-drawer").hidden = false;
  ($("launch-branch") as HTMLInputElement).focus();
}

function closeLaunchDrawer() {
  $("launch-drawer").hidden = true;
}

// ------------------------------------------------------------------ Tab Navigation & Events

function switchTab(next: TabKey) {
  if (next === "previews" && isTauri) {
    next = "overview";
    notifyTauriPreviewsFallback(previewProjectFilter);
  }
  activeTab = next;
  for (const btn of document.querySelectorAll<HTMLButtonElement>(".ctab[data-tab]")) {
    const on = btn.dataset.tab === next;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-selected", on ? "true" : "false");
  }
  for (const pane of document.querySelectorAll<HTMLElement>(".tab-pane[data-pane]")) {
    pane.hidden = pane.dataset.pane !== next;
  }

  if (next === "previews") {
    renderPreviewsPane();
  } else if (next === "memory") {
    populateMemProjectSelect();
    renderMemoryGovernance();
    if (!$("mem-results").innerHTML.trim()) {
      void runMemQuery();
    }
    if (!doctorData) {
      void call<DoctorPayload>("get_omnikit_doctor", { force: false })
        .then((d) => {
          doctorData = d;
          updateDoctorBadge();
          if (activeTab === "memory") renderMemoryGovernance();
        })
        .catch(() => {});
    }
  } else if (next === "workbench") {
    void ensureWorkbenchLoaded(false);
  } else if (next === "dispatch") {
    void ensureDispatchLoaded(false);
  } else if (next === "doctor") {
    void ensureDoctorLoaded(false);
  }
}

let deskSnapshotSeq = 0;
let deskSnapshotInFlight = 0;
/** 讓所有在途的 `loadDeskSnapshot()` 作廢，回傳新的序號。 */
function bumpDeskSnapshotSeq(): number {
  deskSnapshotSeq += 1;
  return deskSnapshotSeq;
}

/**
 * DeskCat 面板的帳號視窗與外觀設定。總覽的 Claude／Codex 額度列靠它逐視窗顯示，
 * 所以開頁、按「刷新快照」、每 30 秒輪詢都要重抓：只抓開頁那一次的話，頁面開著跨過重設時間後
 * 會一直卡在「已過重設時間，待更新」，開頁那次剛好失敗也永遠切不回逐視窗。失敗就沿用上一份。
 */
async function loadDeskSnapshot(): Promise<void> {
  // 開頁、手動刷新、輪詢會同時發出好幾個請求，回來的順序不一定：只採用最後發出的那一個。
  // 使用者在 Doctor 分頁改設定時也會把序號往前推（見 bumpDeskSnapshotSeq），在途的舊快照就不會把剛改的值蓋回去。
  const seq = bumpDeskSnapshotSeq();
  let snap: DashboardSnapshot;
  deskSnapshotInFlight += 1;
  try {
    snap = await call<DashboardSnapshot>("get_snapshot");
  } catch {
    return;
  } finally {
    deskSnapshotInFlight -= 1;
  }
  if (seq !== deskSnapshotSeq) return;
  if (snap?.settings && JSON.stringify(snap.settings) !== JSON.stringify(appSettings)) {
    appSettings = snap.settings;
    applyAppearance(appSettings);
    if (activeTab === "doctor") renderDoctorPane();
  }
  if (Array.isArray(snap?.accounts) && JSON.stringify(snap.accounts) !== JSON.stringify(deskAccounts)) {
    deskAccounts = snap.accounts;
    if (activeTab === "overview" && cockpitSnap) renderOverviewPane();
  }
}

async function loadCockpit(refresh = false) {
  const btn = $("btn-refresh-cockpit") as HTMLButtonElement;
  if (refresh) {
    btn.disabled = true;
    btn.querySelector("span")!.textContent = "採集中…";
  }
  try {
    // 快照與處置紀錄互不相依，同時發出：首畫只等最慢的那一個，不是三個往返相加。
    const [data] = await Promise.all([
      call<CockpitSnapshot>(refresh ? "refresh_omnikit_cockpit" : "get_omnikit_cockpit"),
      loadDispositions(),
      refresh ? loadDeskSnapshot() : null, // 開頁那次由 init 另外發出，不擋首畫
    ]);
    cockpitSnap = data;
    renderTopChrome();
    renderOverviewPane();
    if (activeTab === "previews") renderPreviewsPane();
    populateMemProjectSelect();
    if (activeTab === "memory") renderMemoryGovernance();
    if (activeTab === "doctor") renderDoctorPane();
    if (refresh) {
      showToast(data.refresh?.ok === false ? `刷新失敗：${data.refresh.message}` : "已同步最新 snapshot.json");
    }
  } catch (err) {
    showToast(`讀取快照失敗：${(err as Error).message}`);
  } finally {
    if (refresh) {
      btn.disabled = false;
      btn.querySelector("span")!.textContent = "刷新快照";
    }
  }
}

function bindEvents() {
  bindDispositionEvents();
  document.querySelector(".cockpit-tabs")?.addEventListener("click", (ev) => {
    const tabBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>(".ctab[data-tab]");
    if (!tabBtn) return;
    const t = tabBtn.dataset.tab as TabKey;
    if (t) switchTab(t);
  });

  $("btn-refresh-cockpit").addEventListener("click", () => {
    void loadCockpit(true);
  });

  $("mem-search-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    void runMemQuery();
  });

  $("mem-project-select").addEventListener("change", () => {
    void runMemQuery();
  });

  // Note: clicking #drawer-backdrop intentionally does NOT close the form (prevents accidental data loss).
  $("btn-drawer-close").addEventListener("click", closeLaunchDrawer);
  $("btn-drawer-cancel").addEventListener("click", closeLaunchDrawer);
  $("btn-pv-dlg-close").addEventListener("click", closePreviewDialog);
  ($("dlg-preview") as HTMLDialogElement).addEventListener("close", () => {
    previewDialogState.open = false;
  });

  $("launch-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const submitBtn = $("btn-drawer-submit") as HTMLButtonElement;
    const fb = $("launch-feedback");
    submitBtn.disabled = true;
    fb.hidden = true;
    try {
      const res = await call<{
        ok: boolean;
        error?: string | null;
        branch?: string;
        threadId?: string | null;
        openUrl?: string | null;
      }>("launch_omnikit_worktree", {
        projectId: ($("launch-project-id") as HTMLInputElement).value,
        specId: ($("launch-spec-id") as HTMLInputElement).value,
        nextAc: ($("launch-next-ac") as HTMLInputElement).value,
        baseRef: ($("launch-base-ref") as HTMLInputElement).value.trim(),
        branch: ($("launch-branch") as HTMLInputElement).value.trim(),
        prompt: ($("launch-prompt") as HTMLTextAreaElement).value.trim(),
      });
      if (!res.ok) {
        fb.className = "banner banner-bad";
        fb.hidden = false;
        fb.innerHTML = `<span>派工失敗：${esc(res.error || "t3 thread start 返回非零狀態")}</span>`;
        return;
      }
      closeLaunchDrawer();
      showToast(`已建立分支 ${res.branch || ""} 並啟動 T3 對話`);
      if (res.openUrl) openSafeLink(res.openUrl);
      void loadCockpit(true);
    } catch (err) {
      fb.className = "banner banner-bad";
      fb.hidden = false;
      fb.innerHTML = `<span>派工請求失敗：${esc((err as Error).message)}</span>`;
    } finally {
      submitBtn.disabled = false;
    }
  });

  // Delegated actions inside panes
  document.addEventListener("click", async (ev) => {
    const target = ev.target as HTMLElement;

    if (target.closest("[data-dismiss-tauri-pv-notice]")) {
      tauriPreviewsFallbackNotice = null;
      renderTopChrome();
      return;
    }

    if (target.closest("[data-show-warroom]")) {
      switchTab("overview");
      document.getElementById("warroom-heading")?.focus();
      return;
    }

    const urlBtn = target.closest<HTMLElement>("[data-open-url]");
    if (urlBtn) {
      openSafeLink(urlBtn.dataset.openUrl);
      return;
    }

    const launchBtn = target.closest<HTMLElement>("[data-launch-project]");
    if (launchBtn) {
      openLaunchDrawer(
        launchBtn.dataset.launchProject || "",
        launchBtn.dataset.launchSpec || "",
        launchBtn.dataset.launchAc || "",
      );
      return;
    }

    const jumpMem = target.closest<HTMLElement>("[data-jump-mem]");
    if (jumpMem) {
      const pid = jumpMem.dataset.jumpMem || "";
      switchTab("memory");
      const sel = $("mem-project-select") as HTMLSelectElement;
      if (pid && Array.from(sel.options).some((o) => o.value === pid)) {
        sel.value = pid;
      }
      void runMemQuery();
      return;
    }

    const jumpPv = target.closest<HTMLElement>("[data-jump-previews]");
    if (jumpPv) {
      previewProjectFilter = jumpPv.dataset.jumpPreviews || "";
      switchTab("previews");
      return;
    }

    const deferBtn = target.closest<HTMLElement>("[data-defer-thread]");
    if (deferBtn) {
      void submitThreadDeferred(
        deferBtn.dataset.deferThread || "",
        true,
        deferBtn.dataset.deferProject || "",
        deferBtn.dataset.deferTitle || "",
      );
      return;
    }

    const resumeBtn = target.closest<HTMLElement>("[data-resume-thread]");
    if (resumeBtn) {
      void submitThreadDeferred(
        resumeBtn.dataset.resumeThread || "",
        false,
        resumeBtn.dataset.deferProject || "",
      );
      return;
    }

    const pvProjFilter = target.closest<HTMLElement>("[data-pv-proj-filter]");
    if (pvProjFilter) {
      previewProjectFilter = pvProjFilter.dataset.pvProjFilter || "";
      renderPreviewsPane();
      return;
    }

    const pvGrp = target.closest<HTMLElement>("[data-pv-group]");
    if (pvGrp) {
      const found = findPreviewPack(pvGrp.dataset.pvGroup || "", pvGrp.dataset.pack || "");
      if (found) {
        getPreviewDraft(pvGrp.dataset.pvGroup || "", found.pack).group = pvGrp.dataset.val || "all";
        renderPreviewsPane();
      }
      return;
    }

    const pvHideRej = target.closest<HTMLElement>("[data-pv-hide-rej]");
    if (pvHideRej) {
      const found = findPreviewPack(pvHideRej.dataset.pvHideRej || "", pvHideRej.dataset.pack || "");
      if (found) {
        const dr = getPreviewDraft(pvHideRej.dataset.pvHideRej || "", found.pack);
        dr.hideRejected = !dr.hideRejected;
        renderPreviewsPane();
      }
      return;
    }

    const pvPick = target.closest<HTMLElement>("[data-pv-pick]");
    if (pvPick) {
      const pid = pvPick.dataset.pvPick || "";
      const packId = pvPick.dataset.pack || "";
      const iid = pvPick.dataset.item || "";
      const found = findPreviewPack(pid, packId);
      if (found && iid) {
        const dr = getPreviewDraft(pid, found.pack);
        if (dr.picked.has(iid)) {
          dr.picked.delete(iid);
        } else {
          dr.picked.add(iid);
          dr.rejected.delete(iid);
        }
        renderPreviewsPane();
        if (previewDialogState.open) renderPreviewDialog();
      }
      return;
    }

    const pvRej = target.closest<HTMLElement>("[data-pv-reject]");
    if (pvRej) {
      const pid = pvRej.dataset.pvReject || "";
      const packId = pvRej.dataset.pack || "";
      const iid = pvRej.dataset.item || "";
      const found = findPreviewPack(pid, packId);
      if (found && iid) {
        const dr = getPreviewDraft(pid, found.pack);
        if (dr.rejected.has(iid)) {
          dr.rejected.delete(iid);
        } else {
          dr.rejected.add(iid);
          dr.picked.delete(iid);
        }
        renderPreviewsPane();
        if (previewDialogState.open) renderPreviewDialog();
      }
      return;
    }

    const pvOpenDlg = target.closest<HTMLElement>("[data-pv-open-dlg]");
    if (pvOpenDlg) {
      openPreviewDialog(pvOpenDlg.dataset.pvOpenDlg || "", pvOpenDlg.dataset.pack || "", {
        mode: pvOpenDlg.dataset.mode === "compare" ? "compare" : "single",
        itemId: pvOpenDlg.dataset.item || undefined,
      });
      return;
    }

    const pvPopup = target.closest<HTMLElement>("[data-pv-popup]");
    if (pvPopup) {
      const url = safePreviewUrl(pvPopup.dataset.pvPopup);
      if (url) {
        const vp = pvPopup.dataset.vp === "phone";
        const w = vp ? 420 : 1280;
        const h = vp ? 880 : 860;
        window.open(url, `omnikit-pv-${pvPopup.dataset.title || "view"}`, `width=${w},height=${h},noopener,noreferrer`);
      }
      return;
    }

    const pvChrome = target.closest<HTMLButtonElement>("[data-pv-chrome]");
    if (pvChrome) {
      const pid = pvChrome.dataset.pvChrome || "";
      const packId = pvChrome.dataset.pack || "";
      const layout = pvChrome.dataset.layout || "phone_row";
      const found = findPreviewPack(pid, packId);
      const picked = found ? [...getPreviewDraft(pid, found.pack).picked] : [];
      pvChrome.disabled = true;
      try {
        const res = await call<{ ok?: boolean; opened?: number }>("open_omnikit_preview_windows", {
          projectId: pid,
          packId,
          layout,
          item_ids: picked,
        });
        showToast(`已在 Chrome 開啟 ${res?.opened ?? 0} 個並排預覽視窗`);
      } catch (err) {
        showToast(`開啟 Chrome 視窗失敗：${(err as Error).message}`);
      } finally {
        pvChrome.disabled = false;
      }
      return;
    }

    const pvCopy = target.closest<HTMLElement>("[data-pv-copy]");
    if (pvCopy) {
      const pid = pvCopy.dataset.pvCopy || "";
      const packId = pvCopy.dataset.pack || "";
      const found = findPreviewPack(pid, packId);
      if (found) {
        const draft = getPreviewDraft(pid, found.pack);
        const copied = await copyTextSafe(buildPreviewCopyPrompt(String(found.project.name || pid), found.pack, draft));
        showToast(copied ? "已複製拍板指令，可直接貼進 Agent 對話" : "無法存取剪貼簿");
      }
      return;
    }

    const pvSubmit = target.closest<HTMLElement>("[data-pv-submit]");
    if (pvSubmit) {
      void submitPreviewDecision(pvSubmit.dataset.pvSubmit || "", pvSubmit.dataset.pack || "");
      return;
    }

    const pvQuick = target.closest<HTMLElement>("[data-pv-quick-act]");
    if (pvQuick) {
      void submitPreviewDecision(pvQuick.dataset.pvQuickAct || "", pvQuick.dataset.pack || "", pvQuick.dataset.act || "");
      return;
    }

    // Preview modal internal buttons
    const pvModeBtn = target.closest<HTMLElement>("[data-pv-mode]");
    if (pvModeBtn && previewDialogState.open) {
      previewDialogState.mode = pvModeBtn.dataset.pvMode === "compare" ? "compare" : "single";
      renderPreviewDialog();
      return;
    }

    const pvVpBtn = target.closest<HTMLElement>("[data-pv-vp]");
    if (pvVpBtn && previewDialogState.open) {
      previewDialogState.viewport = pvVpBtn.dataset.pvVp === "phone" ? "phone" : "desktop";
      renderPreviewDialog();
      return;
    }

    const pvChip = target.closest<HTMLElement>("[data-pv-dlg-chip]");
    if (pvChip && previewDialogState.open) {
      const iid = pvChip.dataset.pvDlgChip || "";
      if (iid) {
        if (previewDialogState.mode === "single") {
          previewDialogState.activeId = iid;
        } else if (!previewDialogState.compareIds.includes(iid)) {
          previewDialogState.compareIds = [previewDialogState.compareIds[0] || iid, iid];
        }
        renderPreviewDialog();
      }
      return;
    }

    const pvDlgPick = target.closest<HTMLElement>("[data-pv-dlg-pick]");
    if (pvDlgPick && previewDialogState.open) {
      const iid = pvDlgPick.dataset.pvDlgPick || "";
      const found = findPreviewPack(previewDialogState.pid, previewDialogState.packId);
      if (found && iid) {
        const dr = getPreviewDraft(previewDialogState.pid, found.pack);
        if (dr.picked.has(iid)) dr.picked.delete(iid);
        else {
          dr.picked.add(iid);
          dr.rejected.delete(iid);
        }
        renderPreviewDialog();
        renderPreviewsPane();
      }
      return;
    }

    const pvDlgRej = target.closest<HTMLElement>("[data-pv-dlg-rej]");
    if (pvDlgRej && previewDialogState.open) {
      const iid = pvDlgRej.dataset.pvDlgRej || "";
      const found = findPreviewPack(previewDialogState.pid, previewDialogState.packId);
      if (found && iid) {
        const dr = getPreviewDraft(previewDialogState.pid, found.pack);
        if (dr.rejected.has(iid)) dr.rejected.delete(iid);
        else {
          dr.rejected.add(iid);
          dr.picked.delete(iid);
        }
        renderPreviewDialog();
        renderPreviewsPane();
      }
      return;
    }

    if (target.closest("#btn-reload-workbench")) {
      void ensureWorkbenchLoaded(true);
      return;
    }

    if (target.closest("#btn-reload-dispatch")) {
      void ensureDispatchLoaded(true);
      return;
    }

    if (target.closest("#btn-rerun-doctor")) {
      void ensureDoctorLoaded(true);
      return;
    }

    const fixBtn = target.closest<HTMLButtonElement>("#btn-fix-doctor");
    if (fixBtn) {
      fixBtn.disabled = true;
      fixBtn.textContent = "同步修補中…";
      try {
        const res = await call<{ ok: boolean; message?: string; doctor?: DoctorPayload }>("fix_omnikit_doctor");
        if (res.doctor) {
          doctorData = res.doctor;
          updateDoctorBadge();
          renderDoctorPane();
        }
        showToast(res.message || (res.ok ? "同步完成" : "同步過程有警告"));
      } catch (err) {
        showToast(`同步失敗：${(err as Error).message}`);
        fixBtn.disabled = false;
        fixBtn.textContent = "執行三家同步修補";
      }
      return;
    }

    const retireBtn = target.closest<HTMLButtonElement>("#btn-retire-3780");
    if (retireBtn) {
      retireBtn.disabled = true;
      retireBtn.textContent = "正在退役…";
      try {
        const res = await call<{
          ok: boolean;
          stopped: boolean;
          listening: boolean;
          watchdog_installed?: boolean;
          message: string;
        }>("retire_legacy_cockpit_server");
        if (cockpitSnap) {
          cockpitSnap.legacy_server = {
            port: 3780,
            listening: Boolean(res.listening),
            watchdog_installed: Boolean(res.watchdog_installed),
            periodic_collector_active: true,
          };
        }
        renderDoctorPane();
        showToast(res.message || "已更新 :3780 退役狀態");
      } catch (err) {
        showToast(`退役失敗：${(err as Error).message}`);
        retireBtn.disabled = false;
        retireBtn.textContent = "退役舊 :3780 與看門狗";
      }
    }
  });

  document.addEventListener("input", (ev) => {
    const target = ev.target as HTMLInputElement;
    if (target.dataset.pvItemNote) {
      const pid = target.dataset.pvItemNote;
      const packId = target.dataset.pack || "";
      const iid = target.dataset.item || "";
      const found = findPreviewPack(pid, packId);
      if (found && iid) {
        getPreviewDraft(pid, found.pack).itemNotes[iid] = target.value;
      }
    } else if (target.dataset.pvNote) {
      const pid = target.dataset.pvNote;
      const packId = target.dataset.pack || "";
      const found = findPreviewPack(pid, packId);
      if (found) {
        getPreviewDraft(pid, found.pack).note = target.value;
      }
    }
  });

  document.addEventListener("change", async (ev) => {
    const target = ev.target as HTMLInputElement;
    if (target.dataset.pvAction) {
      const pid = target.dataset.pvAction;
      const packId = target.dataset.pack || "";
      const found = findPreviewPack(pid, packId);
      if (found) {
        getPreviewDraft(pid, found.pack).action = target.value;
      }
      return;
    }
    if (target.dataset.pvPaneSlot != null && previewDialogState.open) {
      const idx = Number(target.dataset.pvPaneSlot);
      if (idx === 0 || idx === 1) {
        previewDialogState.compareIds[idx] = target.value;
        renderPreviewDialog();
      }
      return;
    }
    if (target.id === "chk-deskcat-pet" || target.id === "chk-deskcat-privacy") {
      if (!appSettings) {
        const snap = await call<DashboardSnapshot>("get_snapshot").catch(() => null);
        appSettings = snap?.settings ?? null;
      }
      if (!appSettings) return;
      const next: AppSettings = {
        ...appSettings,
        showPet: target.id === "chk-deskcat-pet" ? target.checked : appSettings.showPet,
        petPrivacyMask: target.id === "chk-deskcat-privacy" ? target.checked : appSettings.petPrivacyMask,
      };
      appSettings = next;
      bumpDeskSnapshotSeq(); // 在途的快照是改之前的設定，不能讓它蓋回來
      const patch = target.id === "chk-deskcat-pet" ? { showPet: next.showPet } : { petPrivacyMask: next.petPrivacyMask };
      try {
        await saveSettings(patch, next as unknown as Record<string, unknown>);
        showToast(target.id === "chk-deskcat-pet" ? (target.checked ? "已開啟桌面浮動卡片" : "已關閉桌面浮動卡片") : "已更新密碼遮爪設定");
      } catch (err) {
        showToast(`儲存設定失敗：${(err as Error).message}`);
      } finally {
        bumpDeskSnapshotSeq(); // 儲存期間發出的快照可能比寫入早到伺服器，一樣不採用
      }
    }
  });

  // Password field auto-mask paw shield
  const syncShield = (active: boolean) => {
    if (isRemote || appSettings?.petPrivacyMask === false) return;
    void call("set_pet_privacy_shield", { active }).catch(() => {});
  };
  document.addEventListener("focusin", (ev) => {
    const el = ev.target as HTMLElement | null;
    if (el instanceof HTMLInputElement && el.type === "password") syncShield(true);
  });
  document.addEventListener("focusout", (ev) => {
    const el = ev.target as HTMLElement | null;
    if (el instanceof HTMLInputElement && el.type === "password") syncShield(false);
  });
}

function applyUrlRoute() {
  const params = new URLSearchParams(window.location.search);
  const t = params.get("tab") as TabKey | null;
  const proj = params.get("project") || "";
  const spec = params.get("spec") || "";
  const ac = params.get("ac") || "";
  focusProjectId = proj;
  if (proj && spec && !isRemote) {
    pendingLaunch = { projectId: proj, specId: spec, nextAc: ac };
  }
  if (t && ["overview", "previews", "memory", "workbench", "dispatch", "doctor"].includes(t)) {
    if (t === "previews" && isTauri) {
      switchTab("overview");
      notifyTauriPreviewsFallback(proj);
    } else {
      if (t === "previews" && proj) previewProjectFilter = proj;
      switchTab(t);
    }
  }
  if (proj) {
    requestAnimationFrame(() => {
      document.getElementById(`proj-${proj.toLowerCase()}`)?.scrollIntoView({ block: "nearest" });
    });
  }
}

async function init() {
  renderTopChrome();
  bindEvents();
  void loadDeskSnapshot(); // 要排在 applyUrlRoute 前面：直接開在 Doctor 分頁時，它看到已有一個在途就不會再發一次
  applyUrlRoute();

  await loadCockpit(false);

  if (focusProjectId) {
    document.getElementById(`proj-${focusProjectId.toLowerCase()}`)?.scrollIntoView({ block: "nearest" });
  }
  if (pendingLaunch) {
    const req = pendingLaunch;
    pendingLaunch = null;
    openLaunchDrawer(req.projectId, req.specId, req.nextAc);
  }

  await subscribe<{ tab?: string; projectId?: string; specId?: string; nextAc?: string }>("cockpit-navigate", (nav) => {
    if (nav?.projectId) focusProjectId = nav.projectId;
    if (nav?.tab && ["overview", "previews", "memory", "workbench", "dispatch", "doctor"].includes(nav.tab)) {
      if (nav.tab === "previews" && isTauri) {
        switchTab("overview");
        notifyTauriPreviewsFallback(nav.projectId || "");
      } else {
        if (nav.tab === "previews" && nav.projectId) previewProjectFilter = nav.projectId;
        switchTab(nav.tab as TabKey);
      }
    } else {
      renderOverviewPane();
    }
    if (nav?.projectId) {
      requestAnimationFrame(() => {
        document.getElementById(`proj-${nav.projectId!.toLowerCase()}`)?.scrollIntoView({ block: "nearest" });
      });
    }
    if (nav?.projectId && nav?.specId && !isRemote) {
      openLaunchDrawer(nav.projectId, nav.specId, nav.nextAc || "");
    }
  });

  await subscribe<CockpitSnapshot>("cockpit-updated", (snap) => {
    cockpitSnap = snap;
    renderTopChrome();
    if (activeTab === "overview") renderOverviewPane();
    if (activeTab === "previews" && !previewDialogState.open) {
      const ae = document.activeElement;
      const typing = ae instanceof HTMLInputElement || ae instanceof HTMLTextAreaElement || ae instanceof HTMLSelectElement;
      if (!typing) renderPreviewsPane();
    }
    void loadDispositions().then(() => {
      if (activeTab === "overview") renderOverviewPane();
    });
    void loadDeskSnapshot();
  }, { cmd: "get_omnikit_cockpit", everyMs: 30_000 });
}

void init();
