// Headless screenshot + checks of the built quota panel (dist/), for "done" evidence.
//
//   npm run build            # or deploy:local, so dist/ is current
//   npm run shot -- [--out <dir>] [--set key=value ...] [--warroom none|fixture|stalls]
//   --warroom fixture: feed the OmniKit War Room card a v2 snapshot view (long titles,
//   running threads, a blocked URL); default none = no snapshot.json (card hidden).
//
// - Display settings come from the real %APPDATA%\t3-deskcat\settings.json (the user's actual
//   theme / layout / appearance / usage display); account-private fields are dropped.
// - Accounts are a fixed fixture covering every state (usable, low, out of quota, idle, error),
//   so colours and sort order can be checked without touching any provider.
// - Runs the desktop panel in Chromium (same engine as WebView2) and the phone page in WebKit
//   (iPhone 15), and prints the checks as JSON. Exit code 1 when a check fails.
import { chromium, devices, webkit } from "playwright";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const dist = join(repo, "dist");
const args = process.argv.slice(2);
let outDir = join(tmpdir(), "t3-deskcat-shots");
const overrides = {};
let warroomMode = "none";
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--out") outDir = resolve(args[++i]);
  else if (args[i] === "--warroom") warroomMode = args[++i];
  else if (args[i] === "--set") {
    const [k, ...v] = args[++i].split("=");
    const raw = v.join("=");
    overrides[k] = raw === "true" ? true : raw === "false" ? false : /^\d+$/.test(raw) ? Number(raw) : raw;
  }
}
mkdirSync(outDir, { recursive: true });
if (!existsSync(join(dist, "panel.html"))) {
  console.error("dist/panel.html missing: run npm run build first.");
  process.exit(1);
}

// ---- settings: the user's real display choices, minus anything account-private
const PRIVATE = [
  "accountPrefs", "accountOrder", "customImageWorking", "customImageSweating", "customImageSleeping",
  "extraAccountDirs", "modelPrices", "picksPinnedIds", "hudPinnedIds",
];
let settings = {};
const settingsPath = join(process.env.APPDATA ?? "", "t3-deskcat", "settings.json");
if (existsSync(settingsPath)) {
  try {
    settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    settings = {};
  }
}
for (const k of PRIVATE) delete settings[k];
settings = {
  workingThreshold: 50, sleepingThreshold: 20, scoreMode: "max_avg", refreshIntervalSecs: 120,
  notifyEnabled: true, showAntigravityExtra: false, launchAtStartup: false, petSize: 64, petX: null, petY: null,
  ...settings,
  ...overrides,
  accountPrefs: {},
  accountOrder: [],
};

// ---- fixture accounts (fake names; times relative to now, in seconds)
const now = Math.floor(Date.now() / 1000);
const h = 3600;
const win = (label, remainingPercent, resetIn) => ({ label, remainingPercent, resetAt: resetIn == null ? null : now + resetIn });
const acc = (id, provider, name, status, windows, extra = {}) => ({
  id, provider, name, plan: provider === "claude" ? "max" : null,
  effectiveRemaining: windows.length ? Math.min(...windows.map((w) => w.remainingPercent)) : 0,
  primaryWindows: windows, extraWindows: [], status, error: null, updatedAt: now - 60, ...extra,
});
const accounts = [
  acc("c-ok", "claude", "claude-usable", "ok", [win("5h", 82, 3 * h), win("Wk", 64, 4 * 24 * h)]),
  acc("c-low", "claude", "claude-low", "ok", [win("5h", 12, 2 * h), win("Wk", 35, 3 * 24 * h)]),
  acc("c-out", "claude", "claude-out", "ok", [win("5h", 0, 1 * h), win("Wk", 41, 5 * 24 * h)]),
  acc("ag:agy", "antigravity", "agy CLI", "ok", [win("5h", 100, 3 * h), win("Wk", 88, 6 * 24 * h)]),
  acc("a-ok", "antigravity", "ag-usable", "ok", [win("5h", 100, 5 * h), win("Wk", 90, 6 * 24 * h)]),
  acc("a-idle", "antigravity", "ag-idle", "idle", [win("5h", 100, null), win("Wk", 77, 2 * 24 * h)]),
  acc("a-wk-out", "antigravity", "ag-wk-out", "ok", [win("5h", 98, 4 * h), win("Wk", 0, 3 * 24 * h)]),
  acc("a-out", "antigravity", "ag-out", "ok", [win("5h", 0, null), win("Wk", 0, 3 * 24 * h + 1800)]),
  acc("ag:local-heavy", "antigravity", "ag-heavy", "idle", [], { error: "無官方額度（本機統計）" }),
  acc("ag:local-light", "antigravity", "ag-light", "idle", [], { error: "無官方額度（本機統計）" }),
  acc("ag:local-empty", "antigravity", "ag-empty", "idle", [], { error: "無官方額度（本機統計）" }),
  acc("a-err", "antigravity", "ag-error", "error", [], { error: "fixture: read failed" }),
  // Windows past reset roll over to 100% green automatically; >24h un-reset windows stay history.
  acc("ag:obs-pending", "antigravity", "ag-obs-pending", "ok", [win("5h", 20, -h), win("Wk", 70, 4 * 24 * h)],
    { updatedAt: now - 3 * h, quotaSource: "agy_statusline", effectiveRemaining: 70 }),
  acc("ag:obs-history", "antigravity", "ag-obs-history", "stale", [win("Wk", 55, 2 * 24 * h)],
    { error: "顯示上次記錄的額度", updatedAt: now - 30 * h, quotaSource: "t3_cache" }),
  acc("ag:obs-out-reset", "antigravity", "ag-obs-out-reset", "ok", [win("5h", 0, -600), win("Wk", 40, 5 * 24 * h)],
    { updatedAt: now - 2 * h, quotaSource: "agy_statusline", effectiveRemaining: 40 }),
];
const usageSummary = {
  "ag:local-heavy": {
    accountId: "ag:local-heavy",
    tokens5h: 30_967_035,
    requests5h: 106,
    tokensToday: 45_200_000,
    requestsToday: 150,
    tokensWeek: 326_090_452,
    requestsWeek: 1351,
    costWeekUsd: 142.8,
    lastActiveAt: now - 120,
  },
  "ag:local-light": {
    accountId: "ag:local-light",
    tokens5h: 0,
    requests5h: 0,
    tokensToday: 0,
    requestsToday: 0,
    tokensWeek: 23_271_009,
    requestsWeek: 137,
    costWeekUsd: 11.4,
    lastActiveAt: now - 3 * h,
  },
};
const forecasts = {
  "c-ok": { label: "Wk", exhaustAt: now + 2 * 24 * h, resetAt: now + 4 * 24 * h, ratePerHour: 1.3 },
  "c-low": { label: "5h", exhaustAt: now + 40 * 60, resetAt: now + 2 * h, ratePerHour: 18.0 },
};
const snapshot = {
  windowsWarning: "Windows 通知被關閉。請到「設定 → 系統 → 通知 → Windows PowerShell」確認通知與通知中心權限。",
  upcoming: { summary:"固定重置倒數 1h 0m · claude-out 5h 剩 0% 未用將作廢", fixed:[], errors:"Gemini 預告讀不到", notices:[] },
  quotaHint: "剛重置 ag-usable · 重活先給 ag-usable，平均分配",
  accounts, picks: [], overallScore: 64, mood: "working", tooltipText: "fixture",
  lastRefreshedAt: now, settings, offline: false, forecasts, usageToday: {}, usageSummary,
  agyProfileSignedIn: { "ag:local-heavy": false, "ag:local-light": false, "ag:local-empty": false },
  burnRates: {},
};

const TYPES = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml",
  ".png": "image/png", ".ttf": "font/ttf", ".woff2": "font/woff2", ".json": "application/json", ".ico": "image/x-icon" };
const ORIGIN = "http://deskcat.fixture";

const WARROOM_FIXTURE = {
  present: true, stale: false, unsupported_schema: false, schema_version: 2, contract_version: "2.1", b2_ready: true, generated_at: "2026-12-01T01:00:00Z",
  attention: [
    { kind: "needs_me", project_id: "t3-deskcat", project_name: "t3-deskcat", thread_id: "t1", title: "M1 cache quota + war room HUD acceptance review with a very long title",
      is_mainline: true, status_tag: "【等你決定】", reason: "等你回答", provider_instance_id: "claude_ryan", model: "claude-opus-5-5",
      updated_at: "2026-12-01T00:59:00Z", open_url: "t3://thread/t1" },
    { kind: "harvestable", project_id: "omnikit", project_name: "OmniKit", thread_id: "t2", title: "研究結果可以收進主線",
      is_mainline: false, status_tag: "【完成待收尾】", reason: "可收尾", provider_instance_id: "antigravity_ryan", model: "gemini-3-pro",
      updated_at: "2026-12-01T00:30:00Z", open_url: "javascript:alert(1)" },
    { kind: "sick", project_id: "catos", project_name: "CatOS", thread_id: "t5", title: "卡住的對話",
      is_mainline: false, status_tag: "【卡住】", reason: "超過 2 小時沒動靜", provider_instance_id: "codex_a", model: "gpt-6.2",
      updated_at: "2026-12-01T00:10:00Z", open_url: "http://127.0.0.1:3773/t5" },
  ],
  running: [
    { kind: "running", project_id: "brand", project_name: "brand", thread_id: "t3", title: "跑測試", is_mainline: false, status_tag: "",
      reason: "", provider_instance_id: "codex_a", model: "gpt-6.2", updated_at: "2026-12-01T00:58:00Z", open_url: "https://example.com/t3" },
  ],
  pending_specs: [
    { project_id: "OmniKit", project_name: "OmniKit", spec_id: "S-2026-12-02-wave3-cockpit", path: "specs/S-2026-12-02-wave3-cockpit.md", passed: 0, total: 7, pct: 0, next_ac: "AC-1", local_available: true },
  ],
  sick_count: 1, error: null,
};
// Auto-relay card: two executors (one cooling down), one relay of each outcome. No real ids or URLs.
const RELAY_FIXTURE = {
  enabled: true, configured: true, inFlight: 1, needsManual: 1, projectCount: 4, lastThreadsSeen: 120,
  lastScanAt: new Date(Date.now() - 20_000).toISOString(), lastError: null,
  executors: [
    { id: "codex-a", label: "Codex A", lastOkAt: new Date(Date.now() - 600_000).toISOString(), lastFailAt: null, fails: 0, coolingDown: false },
    { id: "agy-b", label: "Antigravity B", lastOkAt: null, lastFailAt: new Date(Date.now() - 120_000).toISOString(), fails: 1, coolingDown: true },
  ],
  recentEvents: [
    { at: new Date(Date.now() - 60_000).toISOString(), title: "長標題的一般開發任務：把面板改成可以切換自動與手動接力並且顯示執行器狀態", from: "antigravity_alpha", to: "antigravity_beta", status: "dispatched" },
    { at: new Date(Date.now() - 3_600_000).toISOString(), title: "Refactor quota parser", from: "antigravity_gamma", to: "antigravity_delta", resolvedInstance: "antigravity_delta", status: "relayed" },
    { at: new Date(Date.now() - 7_200_000).toISOString(), title: "研究任務", from: "antigravity_beta", to: "antigravity_alpha", status: "needs_manual", reason: "executors_exhausted" },
  ],
};
let relayEnabled = true;
let relayRev = 1;
const relayBody = () => snapshot.accounts !== accounts ? {configured:false,enabled:false} :
  ({ ...RELAY_FIXTURE, enabled: relayEnabled, rev: relayRev });
// Stale-poll check: the next status poll is held, answered with what it would have said when it left.
let relayHoldArmed = false;
let relayHeld = null;

const warroomBody = () => (["fixture", "stalls"].includes(warroomMode) ? WARROOM_FIXTURE : { present: false, stale: false, unsupported_schema: false,
  schema_version: 1, generated_at: null, attention: [], running: [], sick_count: 0, error: null });

async function open(browserType, contextOpts, path = "/panel.html") {
  const browser = await browserType.launch();
  const ctx = await browser.newContext({ ...contextOpts, colorScheme: settings.appearance === "light" ? "light" : "dark" });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("console", (m) => m.type() === "error" && errors.push(`console: ${m.text()}`));
  await page.route(`${ORIGIN}/**`, async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/api/invoke/")) {
      const cmd = url.pathname.slice("/api/invoke/".length);
      const step = route.request().postDataJSON()?.action;
      const connect = { id: "shot-flow", phase: "waiting", url: "https://accounts.google.com/", method: "code" };
      const body = cmd === "get_snapshot" || cmd === "rescan_accounts" ? {
        ...snapshot, windowsWarning: path.includes("host=desktop") ? snapshot.windowsWarning : "",
      } : cmd === "get_settings" ? settings
        : cmd === "test_phone_notification" ? "模擬 Discord 已接收，請在 iPhone 確認是否收到"
        : cmd === "test_notification" ? snapshot.windowsWarning
        : cmd === "agy_connect_start" ? connect
        : cmd === "agy_connect_update" ? (step === "complete" ? { ...connect, phase: "connected", url: null, method: null } : connect)
        : cmd === "get_omnikit_warroom" || cmd === "refresh_omnikit_warroom" ? warroomBody()
        : cmd === "get_auto_relay_status" ? relayBody()
        : cmd === "set_auto_relay_enabled" ? ((relayEnabled = JSON.parse(route.request().postData() || "{}").enabled === true), (relayRev += 1), relayBody())
        : {};
      if (cmd === "get_auto_relay_status" && relayHoldArmed) {
        relayHoldArmed = false;
        relayHeld = { route, body };
        return;
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    }
    const file = join(dist, url.pathname === "/" ? "panel.html" : decodeURIComponent(url.pathname));
    if (!file.startsWith(dist) || !existsSync(file)) return route.fulfill({ status: 404, body: "" });
    return route.fulfill({ status: 200, contentType: TYPES[extname(file)] ?? "application/octet-stream", body: readFileSync(file) });
  });
  // Show the relay card expanded, the way it looks after one tap.
  await page.addInitScript(() => { try { localStorage.setItem("deskcat.relay.collapsed", "0"); } catch {} });
  await page.goto(`${ORIGIN}${path}`);
  await page.waitForSelector("[data-acc-id]", { timeout: 10000 });
  await page.waitForTimeout(400);
  return { browser, page, errors };
}

async function warroomChecks(page) {
  return page.evaluate(() => {
    const root = document.getElementById("sec-warroom");
    const de = document.documentElement;
    const visible = !!root && !root.hidden && root.offsetParent !== null;
    const over = (el) => Math.max(0, el.scrollWidth - el.clientWidth);
    return {
      visible,
      attentionRows: visible ? root.querySelectorAll(".wr-row, .wr-stall").length : 0,
      runningRows: visible ? root.querySelectorAll(".wr-run-row").length : 0,
      openButtons: visible ? Array.from(root.querySelectorAll(".wr-open")).map((b) => b.dataset.url) : [],
      cardOverflowX: visible ? over(root) : 0,
      pageOverflowX: Math.max(0, de.scrollWidth - de.clientWidth),
    };
  });
}

async function relayChecks(page) {
  await page.waitForSelector("#sec-relay .rl-switch", { timeout: 5000 }).catch(() => {});
  return page.evaluate(() => {
    const root = document.getElementById("sec-relay");
    const visible = !!root && !root.hidden && root.offsetParent !== null;
    const sw = visible ? root.querySelector(".rl-switch") : null;
    const over = (el) => Math.max(0, el.scrollWidth - el.clientWidth);
    const row = visible ? root.querySelector(".rl-row") : null;
    const lists = visible ? root.querySelectorAll(".rl-body .rl-list") : [];
    return {
      visible,
      switchChecked: sw ? sw.checked : null,
      rowHeight: row ? Math.round(row.getBoundingClientRect().height) : 0,
      executorRows: lists[0] ? lists[0].querySelectorAll(".rl-item").length : 0,
      eventRows: visible ? root.querySelectorAll(".rl-status").length : 0,
      alerts: visible ? Array.from(root.querySelectorAll(".notice")).map((n) => n.textContent.trim()) : [],
      cardOverflowX: visible ? over(root) : 0,
    };
  });
}

async function toggleRelay(page) {
  await page.click("#sec-relay .rl-row");
  await page.waitForTimeout(250);
  return page.evaluate(() => {
    const root = document.getElementById("sec-relay");
    return { checked: root.querySelector(".rl-switch").checked, hint: root.querySelector(".rl-text .row-hint").textContent.trim() };
  });
}

// A poll that left before a switch and lands after it must not paint the old state back.
async function staleRelayPoll(page) {
  relayHoldArmed = true;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  for (let i = 0; i < 40 && !relayHeld; i += 1) await page.waitForTimeout(50);
  const held = relayHeld;
  relayHeld = null;
  relayHoldArmed = false;
  const toggled = await toggleRelay(page);
  if (held) await held.route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(held.body) });
  await page.waitForTimeout(300);
  const after = await page.evaluate(() => document.querySelector("#sec-relay .rl-switch").checked);
  return { held: Boolean(held), staleEnabled: held ? held.body.enabled : null, toggledTo: toggled.checked, afterStalePoll: after };
}

async function rowChecks(page) {
  return page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll("[data-acc-id]")).filter((e) => e.offsetParent !== null);
    return rows.map((r) => {
      const vals = Array.from(r.querySelectorAll(".d-wval, .g-big-pct, .g-sub-val, .lu-val, .lu-big-val")).map((v) => ({
        text: v.textContent.trim(), cls: v.className, color: getComputedStyle(v).color,
      }));
      const localUsage = !!r.querySelector(".local-usage, .lu-empty, .lu-ios");
      return { id: r.dataset.accId, cls: r.className.replace(/\s+/g, " ").trim(), opacity: getComputedStyle(r).opacity, localUsage, vals };
    });
  });
}

// Antigravity windows past reset must auto-recover to 100% green (never "待更新" / grey); >24h keeps history.
async function agyObservationChecks(page) {
  const out = await page.evaluate(() => {
    const row = (id) => document.querySelector(`[data-acc-id="${id}"]`);
    const text = (el) => (el ? el.textContent.replace(/\s+/g, " ").trim() : null);
    const pending = row("ag:obs-pending");
    const history = row("ag:obs-history");
    const outReset = row("ag:obs-out-reset");
    return {
      pendingText: text(pending),
      historyText: text(history),
      outResetText: text(outReset),
      pendingMarked: pending ? pending.querySelectorAll(".obs-pending, .hist").length : 0,
      historyMarked: history ? history.querySelectorAll(".obs-history, .hist").length : 0,
      outResetExhaustedChip: outReset ? outReset.querySelectorAll(".exhausted-chip").length : 0,
      classicWeeklyExhausted: text(row("a-wk-out")?.querySelector(".exhausted-chip")),
    };
  });
  const fullVal = settings.usageDisplay === "used" ? /(?:^|\D)0\s*%(?:\D|$)/ : /(?:^|\D)100\s*%(?:\D|$)/;
  const pendingOk = !/待更新|已過重置|歷史|—/.test(out.pendingText ?? "") && out.pendingMarked === 0 && fullVal.test(out.pendingText ?? "");
  const historyOk = /歷史/.test(out.historyText ?? "") && out.historyMarked > 0;
  const noGuessedFull = !/待更新|已過重置/.test(out.outResetText ?? "") && fullVal.test(out.outResetText ?? "");
  const classicQuotaOk = settings.panelTheme !== "default" || settings.panelLayout === "dense" ||
    out.classicWeeklyExhausted === "每週用完";
  return { ...out, pendingOk, historyOk, noGuessedFull, noFalseExhausted: out.outResetExhaustedChip === 0, classicQuotaOk };
}

const report = { warroomMode, settingsSource: existsSync(settingsPath) ? settingsPath : "(none, defaults)", look: {
  panelTheme: settings.panelTheme, panelLayout: settings.panelLayout, appearance: settings.appearance,
  usageDisplay: settings.usageDisplay, panelOpacity: settings.panelOpacity }, overrides, shots: [], checks: {} };
let failed = false;

// Exercise the built panel through its normal bridge, with no connection to a real T3 instance.
if (warroomMode === "stalls") {
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  const quota = { ...WARROOM_FIXTURE.attention[0], project_name: "CatOS", title: "結帳頁重構與金額驗證",
    stall_reason: "quota_exhausted", provider_instance_id: "AGY 主帳", model: "gemini-4-neon", updated_at: ago(42) };
  const wait = { ...quota, thread_id: "t2", open_url: "t3://thread/t2", is_mainline: false,
    title: "資料庫遷移前檢查", stall_reason: "waiting_approval", provider_instance_id: "Claude 主帳", model: "opus-4.6", updated_at: ago(8) };
  Object.assign(WARROOM_FIXTURE, { pending_specs: [], sick_count: 0, running: [{ ...WARROOM_FIXTURE.running[0],
    project_name: "t3-deskcat", title: "停住通知單元測試", provider_instance_id: "Codex A", updated_at: ago(1) }] });
  const long = { ...quota, title: "結帳資料同步與跨平台回歸測試".repeat(15) };
  const many = Array.from({ length: 24 }, (_, i) => ({ ...(i % 2 ? quota : wait),
    thread_id: "many-" + i, title: "第 " + (i + 1) + " 組整合測試", updated_at: ago(i * 10 + 1) }));
  report.checks.stalls = {};
  for (const [name, items, width, height] of [
    ["零件停住", [], 448, 760], ["多件停住", many, 448, 3300],
    ["長標題", [wait, long], 448, 760], ["最小視窗", [wait, long], 320, 420],
    ["版面B成品", [wait, quota], 448, 760],
  ]) {
    WARROOM_FIXTURE.attention = items;
    const { browser, page, errors } = await open(chromium, { viewport: { width, height }, deviceScaleFactor: 2 }, "/panel.html?host=desktop");
    const card = page.locator("#sec-warroom");
    await card.waitFor();
    await card.evaluate(el => el.scrollIntoView({ block: "start" }));
    await page.waitForTimeout(250);
    const checks = await warroomChecks(page);
    const titles = await card.locator(".wr-stall .wr-title").allTextContents();
    const expected = [...items].sort((a,b) => Date.parse(a.updated_at) - Date.parse(b.updated_at)).map(x => x.title);
    const ordered = JSON.stringify(titles) === JSON.stringify(expected);
    const accessible = await card.locator(".wr-run-row").evaluate(el => {
      el.scrollIntoView({ block: "nearest", behavior: "instant" });
      return el.getBoundingClientRect().bottom <= innerHeight + 1;
    });
    await card.evaluate(el => el.scrollIntoView({ block: "start", behavior: "instant" }));
    report.checks.stalls[name] = { ...checks, openButtons: checks.openButtons.length, count: titles.length, ordered, accessible, errors };
    if (!ordered || !accessible || checks.runningRows !== 1 || checks.pageOverflowX || checks.cardOverflowX || errors.length) failed = true;
    const path = join(outDir, name + ".png");
    if (width === 320) await page.screenshot({ path });
    else await card.screenshot({ path });
    report.shots.push(path);
    await browser.close();
  }
}

if (args.includes("--codex-confirm")) {
  const { QuotaCache } = await import("../server/quota-cache.mjs");
  const { buildQuota } = await import("../server/quota-smart.mjs");
  const cache = new QuotaCache({path:"",write(){}});
  const before = {...snapshot};
  const denied = acc("codex:a","codex","Codex A","ok",[win("5h",0,-10),win("Wk",84,6*h)],
    { displayName:"Codex A",dispatchBlock:"工作區點數用完", updatedAt:now-300 });
  cache.reconcile(denied,null,now-300,false);
  const pending = cache.reconcile({...denied,status:"error",error:"HTTP 502",primaryWindows:[]},null,now-5);
  const ready = cache.reconcile(acc("codex:a","codex","Codex A","ok",[win("5h",96,5*h),win("Wk",84,6*h)],
    { displayName:"Codex A",updatedAt:now }),null,now,true);
  for (const [stage,row] of [["waiting",pending],["ready",ready]]) {
    const {doc,view,hint} = buildQuota([row],null,now,0);
    const dispatchStatus=doc.accounts[0].blockReason ? doc.accounts[0].status : undefined;
    Object.assign(snapshot,{accounts:[{...row,dispatchStatus}],upcoming:view,quotaHint:hint});
    for (const [engine,options,device] of [[chromium,{viewport:{width:400,height:760},deviceScaleFactor:2},"desktop"],
      [webkit,devices["iPhone 15"],"phone"]]) {
      const {browser,page,errors}=await open(engine,options,device==="desktop"?"/panel.html?host=desktop":"/panel.html");
      const card=page.locator('[data-acc-id="codex:a"]').first();
      const text=await card.innerText();
      const headline=await page.locator("#quota-hint").innerText();
      const expected=stage==="waiting"?0:96;
      const percent=settings.usageDisplay==="used"?100-expected:expected;
      const ok=!text.includes("即將重設") && text.replace(/\s/g,"").match(/\d+%/g)?.includes(percent+"%") &&
        text.includes("等確認")===(stage==="waiting") && headline.includes("等確認")===(stage==="waiting") &&
        doc.recommendations.heavy.length===(stage==="waiting"?0:1) && !errors.length;
      const key="codex-"+stage+"-"+device;
      report.checks[key]={text,headline,ok};
      if (!ok) { failed=true; console.error(key,report.checks[key]); }
      const path=join(outDir,key+".png");
      await page.screenshot({path});
      report.shots.push(path);
      await browser.close();
    }
  }
  Object.assign(snapshot,before);
}

// Optional isolated, anonymized quota replay. Restore the standard fixture before layout checks.
if (args.includes("--reset-fixture")) {
  const replay = JSON.parse(readFileSync(args[args.indexOf("--reset-fixture")+1],"utf8"));
  const before = { ...snapshot };
  Object.assign(snapshot, { accounts:replay.accounts, upcoming:replay.view, quotaHint:replay.hint,
    dispatchPause:replay.dispatchPause });
  for (const [engine,options,path,file] of [
    [chromium,{viewport:{width:400,height:760},deviceScaleFactor:2},"/panel.html?host=desktop","reset-desktop.png"],
    [webkit,devices["iPhone 15"],"/panel.html","reset-phone.png"],
  ]) {
    const {browser,page,errors} = await open(engine,options,path);
    const card = page.locator("#quota-hint");
    if (snapshot.dispatchPause) {
      const headline=await card.innerText();
      const picks=await page.locator("#sec-picks").isVisible();
      report.checks[file]={headline,picks};
      if (picks || !headline.includes(snapshot.dispatchPause) || !headline.includes("預告"))
        throw Error("pause reason or reset forecast missing, or picks still visible");
    }
    await card.locator("summary").click();
    await card.locator("a").first().waitFor({timeout:5000});
    if (!((await card.innerText()).includes(replay.view.notices[0].text)) || errors.length ||
        await page.evaluate(()=>document.documentElement.scrollWidth > document.documentElement.clientWidth))
      throw Error("reset announcement missing or overflowed");
    await card.locator("summary").click();
    if (await card.locator(":scope > div").count() > 2) throw Error("headline overflow");
    const shot = join(outDir,file);
    await page.screenshot({path:shot});
    report.shots.push(shot);
    await browser.close();
  }
  Object.assign(snapshot,before,{dispatchPause:before.dispatchPause});
}

// ---- desktop panel (Chromium ~ WebView2)
{
  const { browser, page, errors } = await open(chromium, { viewport: { width: 400, height: 760 }, deviceScaleFactor: 2 }, "/panel.html?host=desktop");
  const shot = join(outDir, "desktop-panel.png");
  await page.locator("#notification-warning").filter({hasText:"Windows 通知被關閉"}).waitFor({timeout:3000});
  await page.screenshot({ path: shot, fullPage: true });
  report.shots.push(shot);
  const rows = await rowChecks(page);
  await page.locator("#quota-hint").filter({ hasText: snapshot.quotaHint }).waitFor({ timeout: 3000 });
  report.checks.desktopRows = rows;
  report.checks.desktopOrder = rows.map((r) => r.id);
  report.checks.desktopPageErrors = errors;
  report.checks.desktopAgyObservation = await agyObservationChecks(page);
  report.checks.desktopWarroom = await warroomChecks(page);
  report.checks.desktopAgyLoginBtns = await page.evaluate(() => document.querySelectorAll(".lu-login-btn").length);
  report.checks.desktopRelay = await relayChecks(page);
  await page.evaluate(() => document.getElementById("sec-relay")?.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(150);
  const relayShot = join(outDir, "desktop-relay.png");
  await page.screenshot({ path: relayShot });
  report.shots.push(relayShot);
  report.checks.desktopRelayToggleOff = await toggleRelay(page);
  const relayOffShot = join(outDir, "desktop-relay-off.png");
  await page.screenshot({ path: relayOffShot });
  report.shots.push(relayOffShot);
  report.checks.desktopRelayToggleOn = await toggleRelay(page);
  report.checks.desktopRelayStalePoll = await staleRelayPoll(page);
  // Back to on for the phone checks.
  await toggleRelay(page);
  const dr = report.checks.desktopRelay;
  const sp = report.checks.desktopRelayStalePoll;
  if (!dr.visible || dr.switchChecked !== true || dr.cardOverflowX > 0 || dr.rowHeight < 44 || dr.executorRows !== 2 || dr.eventRows !== 3
    || report.checks.desktopRelayToggleOff.checked !== false || report.checks.desktopRelayToggleOn.checked !== true
    || !sp.held || sp.staleEnabled !== true || sp.toggledTo !== false || sp.afterStalePoll !== false) failed = true;
  const dObs = report.checks.desktopAgyObservation;
  if (!dObs.pendingOk || !dObs.historyOk || !dObs.noGuessedFull || !dObs.noFalseExhausted || !dObs.classicQuotaOk) failed = true;
  const badLocalAlert = rows.some((r) => r.localUsage && (r.cls.includes("is-alert") || r.cls.includes("tone-bad")));
  report.checks.localUsageNoFalseAlert = !badLocalAlert;
  if (
    errors.length ||
    badLocalAlert ||
    report.checks.desktopAgyLoginBtns < 3 ||
    report.checks.desktopWarroom.pageOverflowX > 0 ||
    report.checks.desktopWarroom.cardOverflowX > 0
  ) failed = true;
  // Scroll inner panel container so local-usage Antigravity cards are visible in a dedicated shot.
  await page.evaluate(() => {
    const el = document.querySelector(".local-usage, .lu-ios");
    if (el) el.scrollIntoView({ block: "center" });
  });
  await page.waitForTimeout(150);
  const localShot = join(outDir, "desktop-panel-local.png");
  await page.screenshot({ path: localShot, fullPage: true });
  report.shots.push(localShot);
  const agyLogin = page.locator("[data-agy-login]").first();
  await agyLogin.click();
  const code = page.locator("#agy-connect-code");
  await code.waitFor({ state: "visible" });
  report.checks.desktopConnectInputFontPx = await code.evaluate((input) => Number.parseFloat(getComputedStyle(input).fontSize));
  const connectShot = join(outDir, "desktop-agy-connect.png");
  await page.screenshot({ path: connectShot });
  report.shots.push(connectShot);
  await code.fill("one-time-fixture");
  await code.press("Enter");
  await page.waitForFunction(() => document.querySelector("#agy-connect-status")?.textContent === "Google 帳號已連結");
  const connectedShot = join(outDir, "desktop-agy-connected.png");
  await page.screenshot({ path: connectedShot });
  report.shots.push(connectedShot);
  report.checks.desktopConnectCompleted = true;
  await page.click("#agy-connect-close");
  await page.evaluate(() => {
    const sc = document.querySelector(".scroll");
    if (sc) sc.scrollTop = 0;
  });
  if (warroomMode === "fixture") {
    const narrow = join(outDir, "desktop-panel-320.png");
    await page.setViewportSize({ width: 320, height: 760 });
    await page.waitForTimeout(200);
    report.checks.narrowWarroom = await warroomChecks(page);
    await page.screenshot({ path: narrow, fullPage: true });
    report.shots.push(narrow);
    if (report.checks.narrowWarroom.pageOverflowX > 0 || report.checks.narrowWarroom.cardOverflowX > 0) failed = true;
    await page.setViewportSize({ width: 400, height: 760 });
  }
  // settings > panel pane, to show which theme / layout options are offered
  await page.click("#btn-settings").catch(() => {});
  await page.click('[data-tab="panel"], [data-pane-tab="panel"], [data-target="panel"]').catch(() => {});
  await page.waitForTimeout(300);
  const menu = await page.evaluate(() => {
    const vis = (el) => !!el && el.offsetParent !== null;
    const btns = (key) => Array.from(document.querySelectorAll(`.segmented[data-key="${key}"] .seg-btn`)).filter(vis).map((b) => b.dataset.value);
    return {
      themeRowVisible: vis(document.getElementById("row-panel-theme")),
      themeButtons: btns("panelTheme"),
      layoutRowVisible: vis(document.getElementById("row-panel-layout")),
      layoutButtons: btns("panelLayout"),
      frozenNoteVisible: vis(document.getElementById("note-frozen-look")),
      toolbarThemeButtonVisible: !document.getElementById("btn-layout")?.classList.contains("hidden"),
    };
  });
  report.checks.desktopSettingsMenu = menu;
  const shot2 = join(outDir, "desktop-settings.png");
  await page.screenshot({ path: shot2, fullPage: true });
  report.shots.push(shot2);
  await page.click('[data-tab="general"]');
  await page.click('[data-sub="advanced"]');
  await page.click("#btn-test-notify");
  await page.locator("#notify-result").filter({hasText:"Windows 通知被關閉"}).waitFor({timeout:3000});
  await page.click("#btn-test-phone");
  await page.locator("#notify-result").filter({hasText:"模擬 Discord 已接收"}).waitFor({timeout:3000});
  const notifyShot = join(outDir, "desktop-phone-test.png");
  await page.screenshot({ path: notifyShot, fullPage: true });
  report.shots.push(notifyShot);
  report.checks.notificationButtons = true;
  await browser.close();
}

// ---- phone page (WebKit, iPhone 15)
{
  const { browser, page, errors } = await open(webkit, { ...devices["iPhone 15"] }, "/panel.html");
  if (await page.locator("#btn-test-phone").isVisible()) throw Error("desktop-only phone test");
  const shot = join(outDir, "phone-iphone15.png");
  await page.screenshot({ path: shot, fullPage: true });
  report.shots.push(shot);
  const m = await page.evaluate(() => {
    const de = document.documentElement;
    const overflowX = Math.max(0, de.scrollWidth - de.clientWidth);
    const inputs = Array.from(document.querySelectorAll("input:not([type=range]):not([type=checkbox]):not([type=radio]), select, textarea"))
      .filter((e) => e.offsetParent !== null)
      .map((e) => parseFloat(getComputedStyle(e).fontSize));
    const scrollers = [de, ...document.querySelectorAll("*")].filter((e) => {
      const oy = getComputedStyle(e).overflowY;
      return e.scrollHeight > e.clientHeight + 4 && (e === de || oy === "auto" || oy === "scroll");
    });
    let scrollOk = scrollers.length === 0 ? "nothing to scroll" : false;
    for (const s of scrollers) {
      const before = s.scrollTop;
      s.scrollTop = before + 200;
      if (s.scrollTop > before) { scrollOk = true; s.scrollTop = before; break; }
    }
    return { overflowX, minInputFontPx: inputs.length ? Math.min(...inputs) : null, visibleInputs: inputs.length, scrollOk };
  });
  report.checks.phoneAgyObservation = await agyObservationChecks(page);
  {
    const pObs = report.checks.phoneAgyObservation;
    if (!pObs.pendingOk || !pObs.historyOk || !pObs.noGuessedFull || !pObs.noFalseExhausted || !pObs.classicQuotaOk) failed = true;
  }
  report.checks.phoneWarroom = await warroomChecks(page);
  report.checks.phoneAgyLoginBtns = await page.evaluate(() => document.querySelectorAll(".lu-login-btn").length);
  report.checks.phoneRelay = await relayChecks(page);
  await page.evaluate(() => document.getElementById("sec-relay")?.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(150);
  const phoneRelayShot = join(outDir, "phone-relay.png");
  await page.screenshot({ path: phoneRelayShot });
  report.shots.push(phoneRelayShot);
  if (!report.checks.phoneRelay.visible || report.checks.phoneRelay.cardOverflowX > 0 || report.checks.phoneRelay.rowHeight < 44) failed = true;
  if (report.checks.phoneWarroom.cardOverflowX > 0 || report.checks.phoneAgyLoginBtns !== 0) failed = true;
  report.checks.phone = { ...m, pageErrors: errors, rows: (await rowChecks(page)).map((r) => ({ id: r.id, cls: r.cls, opacity: r.opacity })) };
  if (errors.length || m.overflowX > 0 || (m.minInputFontPx != null && m.minInputFontPx < 16) || m.scrollOk === false) failed = true;
  await browser.close();
}

console.log(JSON.stringify(report, null, 2));
process.exit(failed ? 1 : 0);
