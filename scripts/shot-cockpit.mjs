// Deterministic dual-viewport (Chromium Desktop + WebKit iPhone 15) verification for OmniKit Desktop Cockpit (`cockpit.html`).
// Verifies:
// 1. All 5 core tabs render with 0 console/page/network errors.
// 2. §5 W4 downgraded snapshot (`contract_version: "2.0"`) renders the mandatory uncomputed banner and never fabricates 0 counts.
// 3. Pending spec callout opens the slide-over Worktree Launch Drawer, and backdrop click does NOT dismiss the form.
// 4. DeskCat module toggle & Password Privacy Paw Shield (`set_pet_privacy_shield`) fire on focusin/focusout.
// 5. WebKit iPhone 15 mobile guardrails: overflowX === 0, input fontSize >= 16px, touch targets >= 44px, vertical scroll works.

import { chromium, devices, webkit } from "playwright";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const dist = join(repo, "dist");
const args = process.argv.slice(2);
let outDir = join(tmpdir(), "omnikit-cockpit-shots");
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") outDir = resolve(args[++i]);
}
mkdirSync(outDir, { recursive: true });

if (!existsSync(join(dist, "cockpit.html"))) {
  console.error("dist/cockpit.html missing: run `npm run build` first.");
  process.exit(1);
}

const TYPES = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json",
};
const ORIGIN = "http://cockpit.fixture";

let contractMode = "v2.1";
// 模擬 server 先回上一份結果（stale）、背景重跑完再回新結果：剩幾次回 stale。
let workbenchStaleLeft = 0;
/** 慢分頁競態檢核用：設了就由它決定 get_omnikit_workbench 的回應（可以卡住不回）。 */
let workbenchOverride = null;
/** 測試用：非 null 時 `get_snapshot` 改回它的結果；回 `{ __status: 503 }` 表示讓這次請求失敗。 */
let snapshotOverride = null;
/** 測試用：非 null 時 `get_omnikit_doctor` 改回它的結果（可以是 async，用來模擬慢的健檢）。 */
let doctorOverride = null;
const shieldEvents = [];
let lastLaunchedPayload = null;
let lastDeferredPayload = null;
let lastPreviewDecisionPayload = null;

const COCKPIT_V21 = {
  exists: true,
  corrupted: false,
  stale: false,
  schema_version: 2,
  contract_version: "2.1",
  b2_ready: true,
  writer: { name: "collector", code_rev: "1df0e48", contract_version: "2.1" },
  generated_at: "2026-12-02T12:30:00Z",
  attention_queue: [
    {
      kind: "needs_me",
      project_id: "OmniKit",
      project_name: "OmniKit",
      thread_id: "th-1",
      title: "Wave 3 Tauri 指揮中心與 DeskCat 模組整併驗收",
      is_mainline: true,
      status_tag: "【等你決定】",
      reason: "待檢視雙視口驗收報告",
      provider_instance_id: "cl_a",
      model: "claude-opus-5-5",
      updated_at: "2026-12-02T12:28:00Z",
      open_url: "t3://thread/th-1",
    },
  ],
  running_threads: [
    {
      kind: "running",
      project_id: "t3-deskcat",
      project_name: "t3-deskcat",
      thread_id: "th-2",
      title: "Rust unit tests & bundle verification",
      is_mainline: false,
      reason: "執行中",
      provider_instance_id: "codex_a",
      model: "gpt-5.4",
      updated_at: "2026-12-02T12:29:00Z",
      open_url: "t3://thread/th-2",
    },
  ],
  sick_threads: [],
  deferred_threads: [
    {
      kind: "deferred",
      project_id: "OmniKit",
      project_name: "OmniKit",
      thread_id: "th-def-1",
      title: "OpenCode 重構評估（稍後處理）",
      is_mainline: false,
      status_tag: "【進行中】",
      reason: "手動暫緩",
      manual_deferred: true,
      provider_instance_id: "ag_main",
      model: "gemini-4-neon",
      updated_at: "2026-12-07T02:00:00Z",
      open_url: "t3://thread/th-def-1",
    },
  ],
  previews_summary: { pending_count: 1, total_count: 1 },
  projects: [
    {
      id: "OmniKit",
      name: "OmniKit",
      path: "C:/workspace/OmniKit",
      lane: "active",
      lane_label: "推進中",
      local_available: true,
      primary_t3_url: "t3://thread/main-omnikit",
      git: { branch: "main", dirty: false },
      previews: {
        pending_count: 1,
        total_count: 1,
        packs: [
          {
            id: "ui-comps",
            project_id: "OmniKit",
            title: "範例改版樣品 2 版",
            summary: "基準版與新方案並排比較",
            question: "偏好哪一版的資訊密度？",
            kind: "variants",
            status: "pending",
            default_viewport: "phone",
            baseline: "v1",
            rel_dir: "outputs/ui-comps",
            index_url: "/previews/0123456789abcdef01234567/OmniKit/ui-comps/index.html",
            item_count: 2,
            items: [
              {
                id: "v1",
                label: "基準版 V1",
                group: "基準",
                entry: "v1/index.html",
                url: "/previews/0123456789abcdef01234567/OmniKit/ui-comps/v1/index.html",
                desc: "既有排版基準。",
                is_baseline: true,
              },
              {
                id: "v2",
                label: "精簡版 V2",
                group: "新方案",
                entry: "v2/index.html",
                url: "/previews/0123456789abcdef01234567/OmniKit/ui-comps/v2/index.html",
                desc: "強化數字階層與卡片留白。",
                is_baseline: false,
              },
            ],
            decision: null,
          },
        ],
      },
    },
    {
      id: "t3-deskcat",
      name: "t3-deskcat",
      path: "C:/workspace/t3-deskcat",
      lane: "active",
      lane_label: "推進中",
      local_available: true,
      primary_t3_url: "t3://thread/main-deskcat",
      git: { branch: "feat/wave3-b-omnikit-cockpit", dirty: false },
    },
    {
      id: "OmniKeep",
      name: "OmniKeep",
      path: "C:/workspace/OmniKeep",
      lane: "parked",
      lane_label: "待命",
      local_available: true,
      primary_t3_url: null,
      git: { branch: "main", dirty: false },
    },
  ],
  b2: {
    generated_at: "2026-12-02T12:30:00Z",
    projects: {
      omnikit: {
        specs: {
          status: "ok",
          total_specs: 3,
          items_total: 21,
          items_passed: 18,
          overall_pct: 86,
          specs: [
            { id: "S-2026-12-02-wave2-b2", status: "ok", total: 7, passed: 7, pct: 100, next_ac: null },
            { id: "S-2026-12-02-wave3-b3-cockpit", status: "ok", total: 7, passed: 4, pct: 57, next_ac: "AC-5 真機雙視口驗收" },
          ],
        },
        now: { status: "ok", bytes: 4680, limit: 6144, over: false, managed_block: "ok", archive_count: 2 },
        mem: { status: "ok", decisions_active: 5, lint_errors: 0, hot_bytes: 712, index_present: true, index_stale: false },
        rules_bridge: { status: "ok", state: "synced", agents_bytes: 5980, claude_bytes: 12 },
        considered: { status: "ok", open: 2, items: [{ id: "C-01", title: "tobi/qmd 預設安裝改判追蹤" }] },
      },
      "t3-deskcat": {
        specs: { status: "ok", total_specs: 0, items_total: 0, items_passed: 0, overall_pct: 100, specs: [] },
        now: { status: "ok", bytes: 5120, limit: 6144, over: false, managed_block: "ok", archive_count: 1 },
        mem: { status: "ok", decisions_active: 3, lint_errors: 0, hot_bytes: 480, index_present: true, index_stale: false },
        rules_bridge: { status: "ok", state: "synced", agents_bytes: 3910, claude_bytes: 11 },
        considered: { status: "ok", open: 0, items: [] },
      },
      omnikeep: {
        specs: { status: "unavailable", reason: "尚未建立 specs 目錄" },
        now: { status: "ok", bytes: 3190, limit: 6144, over: false, managed_block: "ok", archive_count: 1 },
        mem: { status: "ok", decisions_active: 2, lint_errors: 0, hot_bytes: 340, index_present: true, index_stale: false },
        rules_bridge: { status: "ok", state: "synced", agents_bytes: 2800, claude_bytes: 12 },
        considered: { status: "ok", open: 1, items: [{ id: "C-09", title: "Telegram 批次匯入壓測" }] },
      },
    },
    omnikeep_inbox: {
      status: "ok",
      live_total: 56,
      kept_total: 8,
      must_total: 3,
      ledger_total: 1195,
      items: [
        {
          item_id: "ok-101",
          source: "github",
          title: "trycua/cua — Headless isolated GUI sandbox",
          url: "https://github.com/trycua/cua",
          kept: true,
          lenses: ["must"],
          decision: "approve_l2",
          target_project: "OmniKit",
        },
        {
          item_id: "ok-102",
          source: "web",
          title: "Perch — Quiet edge status indicator for coding agents",
          url: "https://perchapp.dev",
          kept: true,
          lenses: [],
          decision: "watch",
          target_project: "t3-deskcat",
        },
      ],
    },
    accounts_summary: {
      status: "ok",
      accounts: [
        { instance: "cl_a", provider: "claude", used_pct: 22, resets_at: "2026-12-06T04:00:00Z" },
        { instance: "codex_main", provider: "codex", used_pct: 14, resets_at: "2026-12-07T00:00:00Z" },
        { instance: "ag_main", provider: "agy", used_pct: null, source: "deskcat", observed_at: "2026-12-02T10:52:00Z",
          rejection: { at: "2026-12-02T14:34:48Z", bucket: "gemini", active: true, model: "gemini-4-carbon", source: "t3_failure" },
          buckets: { gemini: { stale: true, weekly_remaining_pct: 54, quota_state: "known_exhausted" } } },
      ],
    },
  },
  patches: [
    { id: "P-2026-11-28-impeccable", target: "AGENTS.md", review_after: "2026-12-11", reason: "工具介面預設試用 impeccable 實驗期" },
  ],
  legacy_server: { port: 3780, listening: true, watchdog_installed: true, periodic_collector_active: true },
};

const COCKPIT_DOWNGRADED_V20 = {
  ...COCKPIT_V21,
  contract_version: "2.0",
  b2_ready: false,
  b2: null,
};

const DOCTOR_FIXTURE = {
  ok: true,
  error: null,
  counts: { ok: 28, warn: 1, fail: 0, unknown: 0 },
  rows: [
    { area: "規則", agent: "Claude / Codex / Antigravity", item: "全域規則版本 2026-12-02-1", status: "ok", detail: "三家皆已同步且低於硬上限" },
    { area: "專案規則", agent: "t3-deskcat", item: "AGENTS.md ↔ CLAUDE.md 單一真源橋接", status: "ok", detail: "11 bytes @AGENTS.md 對齊" },
    { area: "開局預算審計", agent: "Claude Code", item: "真實開局總 Token 估算", status: "ok", detail: "6,420 tok（含 9 個自動 Skills，0 Eager 重型 MCP）" },
    { area: "自我迭代", agent: "OmniKit", item: "試用工具卡到期巡檢", status: "warn", detail: "deja-vu 與 impeccable 將於 2026-12-11 結算" },
  ],
  startup_budget: [
    { area: "開局預算審計", agent: "Claude Code", item: "真實開局總 Token 估算", status: "ok", detail: "6,420 tok（含 9 個自動 Skills，0 Eager 重型 MCP）" },
    { area: "開局預算審計", agent: "Codex", item: "真實開局總 Token 估算", status: "ok", detail: "5,890 tok（零信任附掛正常）" },
  ],
  self_evolution: [
    { area: "自我迭代", agent: "OmniKit", item: "試用工具卡到期巡檢", status: "warn", detail: "deja-vu 與 impeccable 將於 2026-12-11 結算" },
  ],
  rules_rows: [
    { area: "規則", agent: "Claude / Codex / Antigravity", item: "全域規則版本 2026-12-02-1", status: "ok", detail: "三家皆已同步且低於硬上限" },
    { area: "專案規則", agent: "t3-deskcat", item: "AGENTS.md ↔ CLAUDE.md 單一真源橋接", status: "ok", detail: "11 bytes @AGENTS.md 對齊" },
  ],
};

const WORKBENCH_FIXTURE = {
  ok: true,
  active_profile: "example",
  done_check: "log",
  budget: {
    "Claude Code": { tokens: 6420, percent_of_200k: 3.2, warn_at: 12000, danger_at: 20000 },
    Codex: { tokens: 5890, percent_of_200k: 2.9, warn_at: 12000, danger_at: 20000 },
    Antigravity: { tokens: 5410, percent_of_200k: 2.7, warn_at: 12000, danger_at: 20000 },
  },
  items: [
    { id: "omnikit-mem", slot: "memory", tier: "builtin-manual", status: "enabled", summary: "跨對話雙時序 FTS5 記憶核心（0 常駐描述開銷）" },
    { id: "impeccable", slot: "ui-craft", tier: "trial", status: "enabled", summary: "Operate 模式工具介面打磨與機械檢測" },
  ],
};

const DISPATCH_FIXTURE = {
  ok: true,
  stats: {
    total: 186,
    judged: 172,
    clean_judged: 164,
    verify_summary: { reviewer_total: 150, evaluated_n: 138, caught_n: 64, catch_rate: 0.4638 },
    clean_table: [
      { level: "high", model: "claude-opus-5-5", thinking: "xhigh", n: 48, ok: 45, model_ok_rate: 0.9375, median_duration_sec: 142 },
      { level: "medium", model: "gpt-5.4", thinking: "high", n: 36, ok: 33, model_ok_rate: 0.9167, median_duration_sec: 95 },
    ],
  },
  due_cards: [{ id: "impeccable", review_after: "2026-12-11", summary: "工具介面試用期結算" }],
  pending_cards: [],
};

const SNAPSHOT_SETTINGS = {
  // cl_a 在 DeskCat 面板有逐視窗資料；codex_main 沒有（只剩採集器的單一數字，且重設時間已過）。
  accounts: [
    {
      id: "claude:cl_a", provider: "claude", name: "cl_a", plan: null, effectiveRemaining: 22, extraWindows: [], status: "ok", error: null,
      updatedAt: Math.floor(Date.now() / 1000) - 120,
      primaryWindows: [
        { label: "5h", remainingPercent: 78, resetAt: Math.floor(Date.now() / 1000) + 3600 },
        { label: "Wk", remainingPercent: 22, resetAt: Math.floor(Date.now() / 1000) + 4 * 86400 },
      ],
    },
  ],
  picks: [],
  overallScore: 80,
  mood: "working",
  tooltipText: "ok",
  lastRefreshedAt: Math.floor(Date.now() / 1000),
  settings: {
    appearance: "dark",
    language: "zh-TW",
    showPet: true,
    petPrivacyMask: true,
    hotkey: "Ctrl+Alt+Q",
    drawerHotkey: "Alt+O",
  },
};

async function openCockpit(browserType, contextOpts, path = "/cockpit.html?host=desktop", readySelector = ".project-block, .empty-hint") {
  const browser = await browserType.launch();
  const ctx = await browser.newContext({ ...contextOpts, colorScheme: "dark" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${String(e)}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  page.on("response", (res) => {
    if (res.status() >= 400) errors.push(`http ${res.status()}: ${res.url()}`);
  });

  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === "/manifest.webmanifest") {
      return route.fulfill({ contentType: "application/manifest+json", body: JSON.stringify({ name: "DeskCat", start_url: "/panel.html" }) });
    }
    if (url.pathname.startsWith("/api/invoke/")) {
      const cmd = url.pathname.slice("/api/invoke/".length);
      const payload = route.request().postDataJSON?.() ?? {};
      let body = {};
      if (cmd === "get_snapshot") {
        body = snapshotOverride ? await snapshotOverride() : SNAPSHOT_SETTINGS;
        if (body?.__status) return route.fulfill({ status: body.__status, contentType: "text/plain", body: "unavailable" });
      }
      else if (cmd === "get_omnikit_cockpit" || cmd === "refresh_omnikit_cockpit") {
        body = contractMode === "v2.0" ? COCKPIT_DOWNGRADED_V20 : COCKPIT_V21;
      } else if (cmd === "get_omnikit_doctor") body = doctorOverride ? await doctorOverride() : DOCTOR_FIXTURE;
      else if (cmd === "get_omnikit_workbench") {
        if (workbenchOverride) body = await workbenchOverride(payload);
        else if (workbenchStaleLeft > 0) {
          workbenchStaleLeft -= 1;
          body = { ...WORKBENCH_FIXTURE, active_profile: "old-profile", cached_at: "2026-12-02T12:00:00Z", stale: true, refreshing: true };
        } else body = { ...WORKBENCH_FIXTURE, cached_at: "2026-12-02T12:30:00Z", stale: false };
      }
      else if (cmd === "get_omnikit_dispatch_stats") body = DISPATCH_FIXTURE;
      else if (cmd === "search_omnikit_mem") {
        body = payload.query
          ? {
              ok: true,
              items: [
                {
                  doc_id: "D-20261202-02",
                  project_id: "OmniKit",
                  kind: "decision",
                  title: "snapshot 維持 schema v2 加 contract 2.1 獨立 b2 命名空間",
                  why: "防舊碼洗欄位與偽造 0 筆",
                  revisit_when: "Wave 4 全面淘汰舊消費端時評估升 v3",
                  valid_from: "2026-12-02",
                },
              ],
            }
          : { ok: true, hot: "⟦omnikit-mem hv1 OmniKit⟧\n- D-20261202-02: snapshot v2.1 b2 命名空間", items: [] };
      } else if (cmd === "launch_omnikit_worktree") {
        lastLaunchedPayload = payload;
        body = { ok: true, branch: payload.branch || "feat/wave3", threadId: "th-launched", openUrl: "t3://thread/th-launched" };
      } else if (cmd === "set_pet_privacy_shield") {
        shieldEvents.push(Boolean(payload.active));
        body = { ok: true, active: Boolean(payload.active) };
      } else if (cmd === "retire_legacy_cockpit_server") {
        COCKPIT_V21.legacy_server.listening = false;
        COCKPIT_V21.legacy_server.watchdog_installed = false;
        body = {
          ok: true,
          stopped: true,
          listening: false,
          watchdog_removed: true,
          watchdog_installed: false,
          collector_ok: true,
          message: "已卸載舊看門狗排程、停止 :3780 伺服器，並由本指揮中心接管定期快照採集",
        };
      } else if (cmd === "set_omnikit_thread_deferred") {
        lastDeferredPayload = payload;
        body = { ok: true, thread_id: payload.threadId, deferred: payload.deferred, cockpit: COCKPIT_V21 };
      } else if (cmd === "save_omnikit_preview_decision") {
        lastPreviewDecisionPayload = payload;
        body = { ok: true, copy_prompt: "【OmniKit 預覽拍板】OK", cockpit: COCKPIT_V21 };
      } else if (cmd === "open_omnikit_preview_windows") {
        body = { ok: true, opened: 2 };
      } else if (cmd === "update_settings" || cmd === "open_omnikit_url") {
        body = { ok: true };
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    if (url.pathname.startsWith("/previews/")) {
      return route.fulfill({
        status: 200,
        contentType: "text/html; charset=utf-8",
        headers: {
          "Content-Security-Policy": `sandbox allow-scripts allow-forms allow-modals; default-src 'none'; style-src 'unsafe-inline'; connect-src 'none'; frame-ancestors ${ORIGIN}`,
        },
        body: `<!doctype html><html><body style="font-family:sans-serif;padding:16px"><h1>Mock Sample</h1><p>${url.pathname}</p></body></html>`,
      });
    }
    const rel = url.pathname === "/" ? "cockpit.html" : decodeURIComponent(url.pathname).replace(/^\/+/, "");
    const file = join(dist, rel);
    if (!file.startsWith(dist) || !existsSync(file)) return route.fulfill({ status: 404, body: "not found" });
    return route.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });

  await page.goto(`${ORIGIN}${path}`);
  await page.waitForSelector(readySelector, { timeout: 10000 });
  await page.waitForTimeout(250);
  return { browser, page, errors };
}

const report = { outDir, shots: [], checks: {} };
let failed = false;

// 1. Desktop Chromium (1280x860): 5 tabs + launch drawer + W4 guard + privacy paw shield
{
  contractMode = "v2.1";
  const { browser, page, errors } = await openCockpit(
    chromium,
    { viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 },
    "/cockpit.html?host=desktop",
  );

  const shotOverview = join(outDir, "cockpit-desktop-1-overview.png");
  await page.screenshot({ path: shotOverview, fullPage: true });
  report.shots.push(shotOverview);

  const overviewMetrics = await page.evaluate(() => ({
    overflowX: Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth),
    projectCount: document.querySelectorAll(".project-block").length,
    specCallouts: document.querySelectorAll(".spec-callout").length,
    unavailReasonShown: document.body.textContent?.includes("尚未建立 specs 目錄") ?? false,
  }));
  report.checks.desktopOverview = overviewMetrics;
  const evidence = await page.locator("body").innerText();
  report.checks.quotaEvidence = ["T3 用量拒絕紀錄", "gemini-4-carbon", "耗盡視窗待確認", "來源 deskcat", "Gemini · 供應商拒絕 · 上次觀測剩餘"].every((s) => evidence.includes(s));
  if (!report.checks.quotaEvidence) failed = true;
  // 12-02 驗收「額度取值混桶」：Claude／Codex 列要標出視窗；過了重設時間的舊數字不能當現況。
  const quotaRows = await page.evaluate(() =>
    [...document.querySelectorAll("li[data-quota-source]")].map((li) => ({
      instance: li.querySelector(".row-title")?.textContent?.trim(),
      source: li.dataset.quotaSource,
      windows: [...li.querySelectorAll("[data-quota-window]")].map((w) => w.dataset.quotaWindow),
      pending: [...li.querySelectorAll("[data-quota-pending]")].length,
      hasMeter: !!li.querySelector(".meter"),
      text: li.textContent.replace(/\s+/g, " ").trim(),
    })),
  );
  const claudeRow = quotaRows.find((r) => r.instance === "cl_a");
  const codexRow = quotaRows.find((r) => r.instance === "codex_main");
  report.checks.quotaWindows = {
    claudeUsesDeskcatWindows: claudeRow?.source === "deskcat" && claudeRow.windows.join(",") === "5h,Wk",
    claudeHeadlineIsTightestWindow: !!claudeRow && claudeRow.text.includes("週 剩餘 22%") && claudeRow.text.includes("5 小時 · 剩餘 78%"),
    codexFallsBackUnlabeled: codexRow?.source === "collector" && codexRow.windows.join(",") === "unlabeled",
    codexPastResetIsPending: codexRow?.pending === 1 && codexRow.hasMeter === false && !/剩餘 \d+%/.test(codexRow.text),
  };
  if (Object.values(report.checks.quotaWindows).some((v) => v !== true)) failed = true;
  if (overviewMetrics.overflowX > 0 || overviewMetrics.projectCount !== 3 || overviewMetrics.specCallouts !== 1 || !overviewMetrics.unavailReasonShown) {
    failed = true;
  }

  // Click [立即派工] on pending spec callout -> verify slide-over drawer + backdrop non-dismissal
  await page.click(".spec-callout [data-launch-project]");
  await page.waitForSelector("#launch-drawer:not([hidden])");
  const shotDrawer = join(outDir, "cockpit-desktop-launch-drawer.png");
  await page.screenshot({ path: shotDrawer });
  report.shots.push(shotDrawer);

  // Click backdrop at (40, 200) -> drawer MUST stay open (omnikit-mobile-web UX rule #1)
  await page.mouse.click(40, 200);
  await page.waitForTimeout(100);
  const stillOpenAfterBackdrop = await page.evaluate(() => !document.getElementById("launch-drawer")?.hidden);
  await page.click("#btn-drawer-submit");
  await page.waitForTimeout(200);
  const closedAfterSubmit = await page.evaluate(() => Boolean(document.getElementById("launch-drawer")?.hidden));
  report.checks.launchDrawer = {
    stillOpenAfterBackdrop,
    closedAfterSubmit,
    launchedProject: lastLaunchedPayload?.projectId ?? null,
    launchedSpec: lastLaunchedPayload?.specId ?? null,
  };
  if (!stillOpenAfterBackdrop || !closedAfterSubmit || lastLaunchedPayload?.specId !== "S-2026-12-02-wave3-b3-cockpit") {
    failed = true;
  }

  // Verify PR #65 Deferred Drawer & Defer Action on Overview
  await page.click("#deferred-drawer summary");
  await page.waitForSelector("[data-deferred-row='th-def-1']");
  await page.click("[data-defer-thread='th-1']");
  await page.waitForTimeout(150);
  report.checks.deferredDrawer = {
    hasDeferredRow: (await page.locator("[data-deferred-row='th-def-1']").count()) === 1,
    deferredCallThreadId: lastDeferredPayload?.threadId ?? null,
    deferredCallFlag: lastDeferredPayload?.deferred ?? null,
  };
  if (!report.checks.deferredDrawer.hasDeferredRow || lastDeferredPayload?.threadId !== "th-1" || lastDeferredPayload?.deferred !== true) {
    failed = true;
  }

  // Tab 1.5: Preview Gallery (PR #61) + Compare Dialog + Decision Save
  await page.click('.ctab[data-tab="previews"]');
  await page.waitForSelector(".pv-pack");
  await page.click('[data-pv-pick="OmniKit"][data-item="v2"]');
  await page.click('[data-pv-open-dlg="OmniKit"][data-mode="compare"]');
  await page.waitForSelector("#dlg-preview[open] iframe.pv-frame");
  await page.waitForTimeout(200);
  const previewDlgCheck = await page.evaluate(() => {
    const frames = Array.from(document.querySelectorAll("#dlg-preview iframe.pv-frame"));
    return {
      frameCount: frames.length,
      allSandboxedWithoutSameOrigin: frames.every(
        (f) => f.getAttribute("sandbox")?.includes("allow-scripts") && !f.getAttribute("sandbox")?.includes("allow-same-origin"),
      ),
    };
  });
  const shotPreviewsDlg = join(outDir, "cockpit-desktop-preview-compare.png");
  await page.screenshot({ path: shotPreviewsDlg });
  report.shots.push(shotPreviewsDlg);
  await page.click("#btn-pv-dlg-close");
  await page.click('[data-pv-submit="OmniKit"][data-pack="ui-comps"]');
  await page.waitForTimeout(150);
  const shotPreviews = join(outDir, "cockpit-desktop-previews.png");
  await page.screenshot({ path: shotPreviews, fullPage: true });
  report.shots.push(shotPreviews);
  report.checks.previewGallery = {
    ...previewDlgCheck,
    savedPackId: lastPreviewDecisionPayload?.packId ?? null,
    savedPickedIds: lastPreviewDecisionPayload?.picked_ids ?? [],
  };
  if (
    previewDlgCheck.frameCount !== 2 ||
    !previewDlgCheck.allSandboxedWithoutSameOrigin ||
    lastPreviewDecisionPayload?.packId !== "ui-comps" ||
    !lastPreviewDecisionPayload?.picked_ids?.includes("v2")
  ) {
    failed = true;
  }

  // Tab 2: Rules & Memory Hub
  await page.click('.ctab[data-tab="memory"]');
  await page.waitForSelector("#memory-governance table");
  await page.fill("#mem-query-input", "snapshot");
  await page.click("#btn-mem-search");
  await page.waitForTimeout(200);
  const shotMem = join(outDir, "cockpit-desktop-2-memory.png");
  await page.screenshot({ path: shotMem, fullPage: true });
  report.shots.push(shotMem);

  // Tab 3: Workbench & Startup Budget
  await page.click('.ctab[data-tab="workbench"]');
  await page.waitForSelector("#workbench-content .meter");
  const shotWb = join(outDir, "cockpit-desktop-3-workbench.png");
  await page.screenshot({ path: shotWb, fullPage: true });
  report.shots.push(shotWb);

  // 慢指令先回上一份：要標明是哪個時間的結果，並在背景重跑完成後自己換成新資料（不用使用者再按）。
  workbenchStaleLeft = 1;
  await page.click('.ctab[data-tab="overview"]');
  await page.click('.ctab[data-tab="workbench"]');
  await page.waitForSelector('#workbench-content [data-stale-note="stale"]', { timeout: 5000 });
  const staleText = await page.locator("#workbench-content").innerText();
  const noSkeletonWhileStale = (await page.locator("#workbench-content .skeleton-block").count()) === 0;
  await page.waitForSelector('#workbench-content [data-stale-note="fresh"]', { timeout: 8000 });
  const freshText = await page.locator("#workbench-content").innerText();
  report.checks.staleWhileRevalidate = {
    staleNoteShown: /更新中/.test(staleText),
    staleShowsOldData: staleText.includes("old-profile"),
    noSkeletonWhileStale,
    autoUpdatedToFresh: /結果時間/.test(freshText) && !freshText.includes("old-profile"),
  };
  if (Object.values(report.checks.staleWhileRevalidate).some((v) => v !== true)) failed = true;

  // PR #18 審查 R1：慢分頁的四個競態／狀態回歸
  const wbText = () => page.locator("#workbench-content").innerText();
  const wbNote = () => page.locator("#workbench-content [data-stale-note]").getAttribute("data-stale-note");
  const reenterWorkbench = async () => {
    await page.click('.ctab[data-tab="overview"]');
    await page.click('.ctab[data-tab="workbench"]');
  };
  const wb = (profile, extra) => ({ ...WORKBENCH_FIXTURE, active_profile: profile, ...extra });
  const races = {};

  // (1) 舊回應晚到：使用者按重新載入已拿到新資料後，卡住的舊請求回來不能蓋掉它
  let releaseOld;
  let n = 0;
  workbenchOverride = async (payload) => {
    n += 1;
    if (payload.force) return wb("NEW-FRESH", { cached_at: "2026-12-09T02:00:00Z", stale: false });
    await new Promise((r) => (releaseOld = r));
    return wb("OLD-LATE", { cached_at: "2026-12-09T01:00:00Z", stale: true, refreshing: true });
  };
  await reenterWorkbench();
  await page.waitForTimeout(80);
  await page.click("#btn-reload-workbench");
  await page.waitForFunction(() => document.getElementById("workbench-content")?.innerText.includes("NEW-FRESH"));
  releaseOld();
  await page.waitForTimeout(200);
  races.lateOldResponseDropped = (await wbText()).includes("NEW-FRESH") && (await wbNote()) === "fresh";

  // (2) 重疊的補取：兩筆卡住的 stale 回應都回來、再按重新載入拿到新資料後，不能還有計時器在背景偷打
  const held = [];
  let afterFresh = 0;
  let gotFresh = false;
  workbenchOverride = async (payload) => {
    if (payload.force) {
      gotFresh = true;
      return wb("FRESH-DONE", { cached_at: "2026-12-09T03:00:00Z", stale: false });
    }
    if (gotFresh) {
      afterFresh += 1;
      return wb("FRESH-DONE", { cached_at: "2026-12-09T03:00:00Z", stale: false });
    }
    await new Promise((r) => held.push(r));
    return wb("STALE-P", { cached_at: "2026-12-09T01:00:00Z", stale: true, refreshing: true });
  };
  await reenterWorkbench();
  await reenterWorkbench();
  await page.waitForTimeout(80);
  for (const r of held.splice(0)) {
    r();
    await page.waitForTimeout(100);
  }
  await page.click("#btn-reload-workbench");
  await page.waitForFunction(() => document.getElementById("workbench-content")?.innerText.includes("FRESH-DONE"));
  await page.waitForTimeout(2400);
  races.noGhostPollAfterFresh = afterFresh === 0;

  // (3) 回應沒有 cached_at（Tauri 版）：失敗後恢復、內容更新，切回分頁都要畫出來
  const tauriLike = [{ ok: false, error: "kit.py 暫時失敗" }, wb("TAURI-V1"), wb("TAURI-V2")];
  workbenchOverride = async () => tauriLike.shift() ?? wb("TAURI-V2");
  await page.click("#btn-reload-workbench");
  await page.waitForFunction(() => document.getElementById("workbench-content")?.innerText.includes("kit.py 暫時失敗"));
  await reenterWorkbench();
  await page.waitForFunction(() => document.getElementById("workbench-content")?.innerText.includes("TAURI-V1"), null, { timeout: 3000 }).catch(() => {});
  races.recoversWithoutCachedAt = (await wbText()).includes("TAURI-V1");
  await reenterWorkbench();
  await page.waitForFunction(() => document.getElementById("workbench-content")?.innerText.includes("TAURI-V2"), null, { timeout: 3000 }).catch(() => {});
  races.repaintsChangedContentWithoutCachedAt = (await wbText()).includes("TAURI-V2");

  // (4) server 說是上一份、但沒有在重跑：不能寫「更新中」，也不該空轉補取
  let stuckCalls = 0;
  workbenchOverride = async () => {
    stuckCalls += 1;
    return wb("STUCK", { cached_at: "2026-12-09T01:00:00Z", stale: true, refreshing: false });
  };
  await reenterWorkbench();
  await page.waitForSelector('#workbench-content [data-stale-note="stuck"]', { timeout: 3000 }).catch(() => {});
  const stuckText = await wbText();
  await page.waitForTimeout(2400);
  races.staleNotRefreshingSaysSo = (await wbNote()) === "stuck" && !stuckText.includes("更新中");
  races.staleNotRefreshingStopsPolling = stuckCalls === 1;

  workbenchOverride = null;
  await page.click("#btn-reload-workbench");
  await page.waitForSelector('#workbench-content [data-stale-note="fresh"]');
  report.checks.slowTabRaces = races;
  if (Object.values(races).some((v) => v !== true)) failed = true;

  // Tab 4: Dispatch Stats & Self-Evolution
  await page.click('.ctab[data-tab="dispatch"]');
  await page.waitForSelector("#dispatch-content table");
  const shotDisp = join(outDir, "cockpit-desktop-4-dispatch.png");
  await page.screenshot({ path: shotDisp, fullPage: true });
  report.shots.push(shotDisp);

  // Tab 5: Doctor & DeskCat Module + Password Privacy Paw Shield + Retire :3780
  await page.click('.ctab[data-tab="doctor"]');
  await page.waitForSelector("#test-password-shield");
  shieldEvents.length = 0;
  await page.focus("#test-password-shield");
  await page.waitForTimeout(100);
  await page.click("#btn-retire-3780");
  await page.waitForTimeout(200);
  const shotDoc = join(outDir, "cockpit-desktop-5-doctor.png");
  await page.screenshot({ path: shotDoc, fullPage: true });
  report.shots.push(shotDoc);
  report.checks.privacyShieldEvents = [...shieldEvents];
  if (!shieldEvents.includes(true) || !shieldEvents.includes(false)) failed = true;

  // Verify §5 W4 downgraded contract_version ("2.0") banner
  contractMode = "v2.0";
  await page.click('.ctab[data-tab="overview"]');
  await page.click("#btn-refresh-cockpit");
  await page.waitForTimeout(200);
  const w4Check = await page.evaluate(() => ({
    bannerVisible: !document.getElementById("global-alert")?.hidden,
    bannerText: document.getElementById("global-alert")?.textContent?.trim() ?? "",
    projectShowsUncomputed: document.getElementById("overview-content")?.textContent?.includes("未計算（請升級或重啟採集器）") ?? false,
  }));
  report.checks.w4DowngradeGuard = w4Check;
  if (!w4Check.bannerVisible || !w4Check.projectShowsUncomputed) failed = true;
  contractMode = "v2.1";

  report.checks.desktopErrors = errors;
  if (errors.length > 0) failed = true;
  await browser.close();
}

// 2. Mobile Safari / WebKit (iPhone 15 — Tailscale remote read-only view)
{
  contractMode = "v2.1";
  const { browser, page, errors } = await openCockpit(webkit, { ...devices["iPhone 15"] }, "/cockpit.html");
  const shotPhone = join(outDir, "cockpit-phone-iphone15.png");
  await page.screenshot({ path: shotPhone, fullPage: true });
  report.shots.push(shotPhone);

  // Switch to Memory tab on phone so search input & select are visible and measured
  await page.click('.ctab[data-tab="memory"]');
  await page.waitForTimeout(250);
  const mobileMetrics = await page.evaluate(() => {
    const de = document.documentElement;
    const overflowX = Math.max(0, de.scrollWidth - de.clientWidth);
    const remoteBadgeVisible = !document.getElementById("remote-badge")?.hidden;
    const launchBtnsCount = document.querySelectorAll("[data-launch-project]").length;
    const inputs = Array.from(document.querySelectorAll("input:not([type=hidden]):not([type=checkbox]), select, textarea"))
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({
        id: el.id,
        fontPx: Number.parseFloat(getComputedStyle(el).fontSize),
        heightPx: Math.round(el.getBoundingClientRect().height),
      }));
    const minInputFontPx = inputs.length ? Math.min(...inputs.map((i) => i.fontPx)) : null;
    const minInputHeightPx = inputs.length ? Math.min(...inputs.map((i) => i.heightPx)) : null;
    const before = window.scrollY;
    window.scrollTo(0, 220);
    const scrolled = window.scrollY > before || de.scrollHeight <= de.clientHeight + 4;
    window.scrollTo(0, 0);
    return { overflowX, remoteBadgeVisible, launchBtnsCount, minInputFontPx, minInputHeightPx, scrolled };
  });
  const shotPhoneMem = join(outDir, "cockpit-phone-memory.png");
  await page.screenshot({ path: shotPhoneMem });
  report.shots.push(shotPhoneMem);

  // Switch to Previews tab on phone (iPhone 15 WebKit) to verify 0 overflow & >= 16px inputs in read-only mode
  await page.click('.ctab[data-tab="previews"]');
  await page.waitForSelector(".pv-pack");
  await page.waitForTimeout(200);
  const phonePreviewMetrics = await page.evaluate(() => {
    const de = document.documentElement;
    const overflowX = Math.max(0, de.scrollWidth - de.clientWidth);
    const inputs = Array.from(document.querySelectorAll("#pane-previews input, #pane-previews select"))
      .filter((el) => el.offsetParent !== null)
      .map((el) => ({ fontPx: Number.parseFloat(getComputedStyle(el).fontSize), heightPx: Math.round(el.getBoundingClientRect().height) }));
    return {
      overflowX,
      hasReadOnlyCopyBtn: Boolean(document.querySelector("#pane-previews [data-pv-copy]")),
      hasWriteSubmitBtn: Boolean(document.querySelector("#pane-previews [data-pv-submit]")),
      minInputFontPx: inputs.length ? Math.min(...inputs.map((i) => i.fontPx)) : null,
      minInputHeightPx: inputs.length ? Math.min(...inputs.map((i) => i.heightPx)) : null,
    };
  });
  const shotPhonePrev = join(outDir, "cockpit-phone-previews.png");
  await page.screenshot({ path: shotPhonePrev, fullPage: true });
  report.shots.push(shotPhonePrev);
  report.checks.phonePreviews = phonePreviewMetrics;
  if (
    phonePreviewMetrics.overflowX > 0 ||
    !phonePreviewMetrics.hasReadOnlyCopyBtn ||
    phonePreviewMetrics.hasWriteSubmitBtn ||
    (phonePreviewMetrics.minInputFontPx != null && phonePreviewMetrics.minInputFontPx < 16) ||
    (phonePreviewMetrics.minInputHeightPx != null && phonePreviewMetrics.minInputHeightPx < 44)
  ) {
    failed = true;
  }

  report.checks.phoneWebKit = { ...mobileMetrics, errors };
  // Hold the first settings response until both taps have been delivered.
  let releaseSettings;
  const gate = new Promise((resolve) => { releaseSettings = resolve; });
  await page.route("**/api/invoke/get_settings", async (route) => {
    await gate;
    await route.fulfill({ json: { language: "zh-TW" } });
  });
  const periods = [];
  await page.route("**/api/invoke/usage_report", async (route) => {
    periods.push(route.request().postDataJSON().period);
    await route.fulfill({ json: { slot: "day", from: 0, to: 0, models: [], rows: [] } });
  });
  await page.goto(ORIGIN + "/analytics.html", { waitUntil: "domcontentloaded" });
  await page.locator('#seg-metric [data-v="tokens"]').tap();
  await page.locator('#seg-period [data-v="month"]').tap();
  releaseSettings();
  await page.locator("#kpis > *").first().waitFor();
  report.checks.analyticsEarlyTaps = {
    metric: await page.locator("#seg-metric .active").getAttribute("data-v"),
    period: await page.locator("#seg-period .active").getAttribute("data-v"),
    requested: periods,
  };
  if (report.checks.analyticsEarlyTaps.metric !== "tokens" || report.checks.analyticsEarlyTaps.period !== "month" || periods[0] !== "month") failed = true;
  if (
    errors.length > 0 ||
    mobileMetrics.overflowX > 0 ||
    !mobileMetrics.remoteBadgeVisible ||
    mobileMetrics.launchBtnsCount !== 0 ||
    (mobileMetrics.minInputFontPx != null && mobileMetrics.minInputFontPx < 16) ||
    (mobileMetrics.minInputHeightPx != null && mobileMetrics.minInputHeightPx < 44) ||
    !mobileMetrics.scrolled
  ) {
    failed = true;
  }
  await browser.close();
}

// 3. PR #19 審查 R1：額度列靠的面板帳號資料原本只在開頁抓一次。
//    (a) 開著頁面跨過重設時間後按「刷新快照」，要換成新視窗的數字，不能卡在「待更新」。
//    (b) 開頁那次 get_snapshot 失敗，按「刷新快照」後要切回逐視窗顯示。
{
  contractMode = "v2.1";
  const nowSec = () => Math.floor(Date.now() / 1000);
  const claudeWith = (updatedAt, remainingPercent, resetAt) => ({
    ...SNAPSHOT_SETTINGS,
    accounts: SNAPSHOT_SETTINGS.accounts.map((a) =>
      a.id === "claude:cl_a" ? { ...a, updatedAt, primaryWindows: [{ label: "5h", remainingPercent, resetAt }] } : a,
    ),
  });
  const claudeRowOf = (page) =>
    page.evaluate(() => {
      const li = [...document.querySelectorAll("li[data-quota-source]")].find((el) => el.querySelector(".row-title")?.textContent?.trim() === "cl_a");
      return li ? { source: li.dataset.quotaSource, pending: li.querySelectorAll("[data-quota-pending]").length, text: li.textContent.replace(/\s+/g, " ").trim() } : null;
    });
  const refreshAndWait = async (page, predicate) => {
    await page.click("#btn-refresh-cockpit");
    for (let i = 0; i < 40; i += 1) {
      const row = await claudeRowOf(page);
      if (row && predicate(row)) return row;
      await page.waitForTimeout(100);
    }
    return claudeRowOf(page);
  };

  // (a) 第一次給「2 秒後重設」的舊視窗，之後給重設後的新視窗
  let calls = 0;
  let resetAt = 0; // 第一次回應的當下才決定「3 秒後重設」，啟動瀏覽器花多久都不影響
  snapshotOverride = () => {
    calls += 1;
    if (calls === 1) {
      resetAt = nowSec() + 3;
      return claudeWith(nowSec() - 30, 40, resetAt);
    }
    return claudeWith(nowSec(), 95, nowSec() + 18000);
  };
  const a = await openCockpit(chromium, { viewport: { width: 1280, height: 860 } }, "/cockpit.html?host=desktop");
  const beforeReset = await claudeRowOf(a.page);
  await a.page.waitForTimeout(Math.max(0, (resetAt + 1) * 1000 - Date.now()) + 200); // 等到確定過了重設時間
  const afterRefresh = await refreshAndWait(a.page, (row) => row.pending === 0 && row.text.includes("剩餘 95%"));
  const callsA = calls;
  await a.browser.close();

  // (b) 開頁那次失敗，之後正常
  calls = 0;
  snapshotOverride = () => {
    calls += 1;
    return calls === 1 ? { __status: 503 } : SNAPSHOT_SETTINGS;
  };
  const b = await openCockpit(chromium, { viewport: { width: 1280, height: 860 } }, "/cockpit.html?host=desktop");
  const afterFailedLoad = await claudeRowOf(b.page);
  const afterRecovery = await refreshAndWait(b.page, (row) => row.source === "deskcat");
  // 503 那一次瀏覽器會記一筆資源載入失敗，那是這個情境刻意造成的；其他錯誤照樣算
  const unexpectedErrors = [...a.errors, ...b.errors].filter((e) => !/503/.test(e));
  await b.browser.close();

  // (c) PR #19 審查 R2：開頁那次的 get_snapshot 很慢，比手動刷新的那一次晚回來，不能把新視窗蓋回舊的
  calls = 0;
  let releaseSlow;
  const slowGate = new Promise((r) => (releaseSlow = r));
  snapshotOverride = async () => {
    calls += 1;
    if (calls === 1) {
      await slowGate;
      return claudeWith(nowSec() - 300, 12, nowSec() - 60); // 已過重設時間的舊視窗
    }
    return claudeWith(nowSec(), 95, nowSec() + 18000);
  };
  const c = await openCockpit(chromium, { viewport: { width: 1280, height: 860 } }, "/cockpit.html?host=desktop");
  const freshFirst = await refreshAndWait(c.page, (row) => row.source === "deskcat" && row.text.includes("剩餘 95%"));
  releaseSlow();
  await c.page.waitForTimeout(500);
  const afterLateOld = await claudeRowOf(c.page);
  await c.browser.close();

  // (d) 使用者在 Doctor 分頁關掉開關時，剛好有一個輪詢的 get_snapshot 在途（帶著舊設定），回來後不能把開關彈回去
  let blockNext = false;
  let releasePoll;
  const pollGate = new Promise((r) => (releasePoll = r));
  let blocked = 0;
  snapshotOverride = async () => {
    if (blockNext) {
      blockNext = false;
      blocked += 1;
      await pollGate;
    }
    return SNAPSHOT_SETTINGS; // showPet: true
  };
  const d = await openCockpit(chromium, { viewport: { width: 1280, height: 860 } }, "/cockpit.html?host=desktop");
  await d.page.click('.ctab[data-tab="doctor"]');
  await d.page.waitForSelector("#chk-deskcat-pet", { timeout: 10000 });
  await d.page.waitForTimeout(300);
  const checkedAtStart = await d.page.locator("#chk-deskcat-pet").isChecked();
  blockNext = true;
  await d.page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  for (let i = 0; i < 30 && blocked === 0; i += 1) await d.page.waitForTimeout(100);
  await d.page.click("#chk-deskcat-pet");
  await d.page.waitForTimeout(300);
  const checkedAfterUser = await d.page.locator("#chk-deskcat-pet").isChecked();
  releasePoll();
  await d.page.waitForTimeout(500);
  const checkedAfterLatePoll = await d.page.locator("#chk-deskcat-pet").isChecked();
  unexpectedErrors.push(...[...c.errors, ...d.errors].filter((e) => !/503/.test(e)));
  await d.browser.close();
  snapshotOverride = null;

  // (e) PR #19 審查 R3：直接開在 Doctor 分頁，健檢指令很慢；使用者在它回來之前把開關關掉，
  //     健檢回來後不能用開頁時那份舊設定把開關彈回去。
  let releaseDoctor;
  const doctorGate = new Promise((r) => (releaseDoctor = r));
  let snapshotCallsE = 0;
  snapshotOverride = () => {
    snapshotCallsE += 1;
    return SNAPSHOT_SETTINGS; // showPet: true
  };
  doctorOverride = async () => {
    await doctorGate;
    return DOCTOR_FIXTURE;
  };
  const e = await openCockpit(chromium, { viewport: { width: 1280, height: 860 } }, "/cockpit.html?host=desktop&tab=doctor", "#chk-deskcat-pet");
  const snapshotCallsOnOpen = snapshotCallsE;
  const eCheckedAtStart = await e.page.locator("#chk-deskcat-pet").isChecked();
  await e.page.click("#chk-deskcat-pet");
  await e.page.waitForTimeout(300);
  const eCheckedAfterUser = await e.page.locator("#chk-deskcat-pet").isChecked();
  releaseDoctor();
  await e.page.waitForSelector("#btn-rerun-doctor", { timeout: 10000 });
  await e.page.waitForTimeout(300);
  const eCheckedAfterDoctor = await e.page.locator("#chk-deskcat-pet").isChecked();
  unexpectedErrors.push(...e.errors.filter((x) => !/503/.test(x)));
  await e.browser.close();
  snapshotOverride = null;
  doctorOverride = null;

  report.checks.deskSnapshotRefresh = {
    startsOnOldWindow: beforeReset?.source === "deskcat" && beforeReset.text.includes("剩餘 40%"),
    refreshAfterResetShowsNewWindow: afterRefresh?.source === "deskcat" && afterRefresh.pending === 0 && afterRefresh.text.includes("剩餘 95%"),
    refreshRefetchesSnapshot: callsA >= 2,
    failedFirstLoadFallsBackToCollector: afterFailedLoad?.source === "collector",
    refreshRecoversDeskcatWindows: afterRecovery?.source === "deskcat",
    lateOldSnapshotDoesNotRevert: freshFirst?.pending === 0 && afterLateOld?.pending === 0 && !!afterLateOld?.text.includes("剩餘 95%"),
    pollWasInFlightDuringToggle: blocked === 1 && checkedAtStart === true && checkedAfterUser === false,
    lateSnapshotKeepsUserToggle: checkedAfterLatePoll === false,
    slowDoctorScenarioHolds: eCheckedAtStart === true && eCheckedAfterUser === false,
    slowDoctorKeepsUserToggle: eCheckedAfterDoctor === false,
    doctorTabOpenFetchesSnapshotOnce: snapshotCallsOnOpen === 1,
    noUnexpectedErrors: unexpectedErrors.length === 0,
  };
  if (unexpectedErrors.length) report.checks.deskSnapshotRefreshErrors = unexpectedErrors;
  if (Object.values(report.checks.deskSnapshotRefresh).some((v) => v !== true)) failed = true;
}

console.log(JSON.stringify(report, null, 2));
process.exit(failed ? 1 : 0);
