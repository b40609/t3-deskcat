// 待決處置（認領／待跟進）雙端真實瀏覽器旅程：Chromium 桌機（loopback）＋ WebKit iPhone 15（經本機 Tailscale IP）。
//
// 隔離保證（不碰正式服務與真實資料）：
// - 前端用 `vite build --outDir <獨立根>/app/dist` 打包，不覆寫 repo 的 dist/（正式 :8765 正在讀它）。
// - server 原始碼複製到 <獨立根>/app/server，用正常指令 `node server/index.mjs` 啟動，node_modules 以 junction 指回 repo。
// - USERPROFILE／HOME／APPDATA／LOCALAPPDATA 全指到獨立根；清掉 CLAUDE_CONFIG_DIR、CODEX_HOME、T3CODE_HOME、
//   OMNIKIT_REPO_ROOT 等會指向真實 profile 的變數 → 不發現任何真實帳號、不跑 collector、不探測額度、不派工。
// - 獨立 port（DESKCAT_PORT，自動挑 Tailscale 與 loopback 都空著的）；待決項目只來自本腳本寫的假 snapshot.json。
// - 旅程結束後比對真實 %APPDATA%\t3-deskcat 處置／配對檔前後指紋不變。
// - 配對 token 與配對 URL 只留在記憶體：所有輸出經遮蔽，截圖遮住 QR 與 URL，結束時掃描產出檔確認沒有外洩。
//
// 用法：node scripts/journey-disposition.mjs [--keep] [--out <截圖與報告目錄>]
// 結束碼：0 = 全部檢核通過；1 = 任一檢核失敗或旅程中斷。

import { chromium, devices, webkit } from "playwright";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const repo = resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const keep = argv.includes("--keep");
const outIdx = argv.indexOf("--out");
const runId = `${Date.now()}-${randomBytes(3).toString("hex")}`;
const ROOT = join(tmpdir(), "deskcat-disposition-journey", runId);
const OUT = outIdx >= 0 ? resolve(argv[outIdx + 1]) : join(tmpdir(), "deskcat-disposition-journey", "latest");
const APP = join(ROOT, "app");
const HOME = join(ROOT, "home");
const APPDATA = join(ROOT, "appdata", "Roaming");
const LOCALAPPDATA = join(ROOT, "appdata", "Local");
const STATE_DIR = join(APPDATA, "t3-deskcat");
const SNAP_PATH = join(HOME, ".omnikit", "cockpit", "snapshot.json");
const SERVER_LOG = join(ROOT, "server.log");

// ------------------------------------------------------------------ 遮蔽與檢核紀錄
const secrets = new Set();
const redact = (s) => {
  let out = String(s);
  for (const x of secrets) if (x) out = out.split(x).join("[已遮蔽]");
  return out.replace(/pair=[A-Za-z0-9_-]{16,}/g, "pair=[已遮蔽]");
};
const say = (...a) => console.log(redact(a.join(" ")));
const checks = [];
function check(name, ok, detail = "") {
  checks.push({ name, ok: Boolean(ok), detail: redact(detail) });
  say(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
  return Boolean(ok);
}
class StopJourney extends Error {}
function must(name, ok, detail = "") {
  if (!check(name, ok, detail)) throw new StopJourney(name);
}

// ------------------------------------------------------------------ 環境工具
function tailscaleIp() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const e of entries ?? []) {
      if (e.family !== "IPv4" || e.internal) continue;
      const [a, b] = e.address.split(".").map(Number);
      if (a === 100 && b >= 64 && b < 128) return e.address;
    }
  }
  return null;
}

const portFreeOn = (host, port) =>
  new Promise((res) => {
    const srv = createServer();
    srv.once("error", () => res(false));
    srv.listen(port, host, () => srv.close(() => res(true)));
  });

async function pickPort(tsIp) {
  for (let i = 0; i < 60; i++) {
    const p = 18800 + Math.floor(Math.random() * 1000);
    if ((await portFreeOn("127.0.0.1", p)) && (await portFreeOn(tsIp, p))) return p;
  }
  throw new Error("找不到 loopback 與 Tailscale 都空著的 port");
}

function fingerprint(path) {
  if (!existsSync(path)) return "absent";
  const st = statSync(path);
  return `${st.size}:${Math.floor(st.mtimeMs)}:${createHash("sha256").update(readFileSync(path)).digest("hex").slice(0, 16)}`;
}

const REAL_STATE_DIR = join(process.env.APPDATA || join(process.env.USERPROFILE || "", "AppData", "Roaming"), "t3-deskcat");
const REAL_FILES = ["omnikit_dispositions.json", "mobile_action_pairing.json", "settings.json", "web-server.pid", "auto-relay-switch.json"].map((f) =>
  join(REAL_STATE_DIR, f),
);

async function invoke(base, cmd, args = {}, headers = {}) {
  const r = await fetch(`${base}/api/invoke/${cmd}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1", ...headers },
    body: JSON.stringify(args),
  });
  let body = null;
  try {
    body = await r.json();
  } catch {}
  return { status: r.status, body };
}

async function waitHttp(url, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 300));
  }
  return false;
}

// ------------------------------------------------------------------ 假待決項目（只屬於這次旅程）
const ITEM_CLAIM = { kind: "needs_me", project_id: "journey-alpha", thread_id: "jt-claim" };
const ITEM_FOLLOW = { kind: "harvestable", project_id: "journey-beta", thread_id: "jt-follow" };
const keyOf = (it) => `${it.kind}|${it.project_id}|${it.thread_id}`;

function writeFixtureSnapshot() {
  const now = new Date().toISOString();
  const doc = {
    schema_version: 2,
    contract_version: "2.1",
    writer: { name: "journey-fixture", code_rev: "fixture", contract_version: "2.1" },
    generated_at: now,
    attention_queue: [
      {
        ...ITEM_CLAIM,
        project_name: "旅程測試甲",
        title: "旅程專用：請認領這一項（假資料）",
        is_mainline: true,
        status_tag: "【等你決定】",
        reason: "雙端處置旅程假項目",
        updated_at: now,
      },
      {
        ...ITEM_FOLLOW,
        project_name: "旅程測試乙",
        title: "旅程專用：請標為待跟進（假資料，標題刻意寫長一點用來檢查手機寬度下會不會撐破版面與水平溢位）",
        is_mainline: false,
        reason: "可收割假項目",
        updated_at: now,
      },
    ],
    running_threads: [],
    sick_threads: [],
    projects: [
      { id: "journey-alpha", name: "旅程測試甲", path: join(HOME, "journey-alpha"), lane: "active", lane_label: "推進中", local_available: false },
      { id: "journey-beta", name: "旅程測試乙", path: join(HOME, "journey-beta"), lane: "active", lane_label: "推進中", local_available: false },
    ],
    b2: { generated_at: now, projects: {} },
  };
  mkdirSync(join(HOME, ".omnikit", "cockpit"), { recursive: true });
  writeFileSync(SNAP_PATH, JSON.stringify(doc, null, 2), "utf8");
}

// ------------------------------------------------------------------ 頁面量測
async function layoutMetrics(page) {
  return page.evaluate(() => {
    const de = document.documentElement;
    const overflowX = Math.max(de.scrollWidth - de.clientWidth, document.body.scrollWidth - de.clientWidth);
    const wide = [];
    for (const el of document.querySelectorAll(".cockpit-shell *")) {
      const r = el.getBoundingClientRect();
      if (!(r.width > 0 && r.right > de.clientWidth + 1) || getComputedStyle(el).position === "fixed") continue;
      // 只列真的撐出頁面的元素；位在可水平捲動／裁切容器內（例如分頁列）的不算溢位。
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        if (getComputedStyle(p).overflowX !== "visible") { clipped = true; break; }
      }
      if (!clipped) wide.push(`${el.tagName.toLowerCase()}.${(el.getAttribute("class") || "").split(" ")[0]}@${Math.round(r.right)}`);
    }
    const targets = Array.from(document.querySelectorAll("[data-disp-action], [data-pair-create], [data-pair-revoke]"))
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => {
        const r = el.getBoundingClientRect();
        return { label: el.textContent.trim(), w: Math.round(r.width), h: Math.round(r.height) };
      });
    const inputs = Array.from(document.querySelectorAll("input, select, textarea"))
      .filter((el) => el.getClientRects().length > 0)
      .map((el) => parseFloat(getComputedStyle(el).fontSize));
    return { overflowX: Math.max(overflowX, wide.length ? 1 : 0), wide: wide.slice(0, 6), targets, minInputFont: inputs.length ? Math.min(...inputs) : null, clientWidth: de.clientWidth };
  });
}

function watchErrors(page, label, bucket) {
  page.on("console", (m) => {
    if (m.type() === "error") bucket.push(`${label} console: ${m.text()}`);
  });
  page.on("pageerror", (e) => bucket.push(`${label} pageerror: ${e.message}`));
  page.on("requestfailed", (r) => bucket.push(`${label} requestfailed: ${r.method()} ${new URL(r.url()).pathname} ${r.failure()?.errorText}`));
  page.on("response", (r) => {
    if (r.status() >= 400) bucket.push(`${label} HTTP ${r.status()} ${new URL(r.url()).pathname}`);
  });
}

const rowSel = (it) => `[data-disp-row="${keyOf(it)}"]`;
const btnSel = (it, action) => `${rowSel(it)} [data-disp-action="${action}"]`;
const pillSel = (it) => `${rowSel(it)} [data-disp-state]`;
const receiptSel = (it) => `${rowSel(it)} [data-disp-receipt]`;

// ------------------------------------------------------------------ 主旅程
let server = null;
let browsers = [];
let toucher = null;
const errors = { desktop: [], mobile: [] };

async function main() {
  const tsIp = tailscaleIp();
  must("本機有 Tailscale IPv4（手機走 tailnet）", Boolean(tsIp), tsIp ? "已偵測" : "沒有 100.64.0.0/10 位址");
  const realBefore = REAL_FILES.map(fingerprint);

  // 1) 隔離打包與 server 副本
  mkdirSync(APP, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(STATE_DIR, { recursive: true });
  mkdirSync(LOCALAPPDATA, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  const tsc = spawnSync(process.execPath, [join(repo, "node_modules", "typescript", "bin", "tsc"), "-p", repo], { encoding: "utf8" });
  must("tsc 型別檢查（同 npm run build 第一步）", tsc.status === 0, (tsc.stdout + tsc.stderr).trim().split(/\r?\n/).slice(0, 5).join(" | "));
  const vite = spawnSync(
    process.execPath,
    [join(repo, "node_modules", "vite", "bin", "vite.js"), "build", "--outDir", join(APP, "dist"), "--emptyOutDir", "--logLevel", "warn"],
    { cwd: repo, encoding: "utf8" },
  );
  must("vite build 到獨立 outDir（不動 repo dist/）", vite.status === 0 && existsSync(join(APP, "dist", "cockpit.html")), (vite.stderr || "").trim().split(/\r?\n/).slice(0, 3).join(" | "));
  const builtJs = readdirSync(join(APP, "dist", "assets")).filter((f) => f.startsWith("cockpit") && f.endsWith(".js"));
  must("隔離 build 含處置功能", builtJs.some((f) => readFileSync(join(APP, "dist", "assets", f), "utf8").includes("data-disp-action")));
  cpSync(join(repo, "server"), join(APP, "server"), { recursive: true, filter: (src) => !src.endsWith(".test.mjs") });
  cpSync(join(repo, "shared"), join(APP, "shared"), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(APP, "node_modules"), "junction");
  writeFixtureSnapshot();
  // 自動接力只放「已設定但關閉、沒有任何執行器」的最小設定：開關可切，但永遠不會對外派工（P2-1 驗證用）。
  writeFileSync(join(STATE_DIR, "auto-relay.json"), JSON.stringify({ enabled: false }), "utf8");
  const relaySwitch = join(STATE_DIR, "auto-relay-switch.json");
  // 讓假 snapshot 一直新鮮：週期 collector 判 fresh 就不跑（隔離家目錄也找不到 collector.py，雙保險）。
  toucher = setInterval(() => {
    const t = new Date();
    try {
      utimesSync(SNAP_PATH, t, t);
    } catch {}
  }, 15_000);

  // 2) 正常 server 指令，隔離環境
  const port = await pickPort(tsIp);
  const env = { ...process.env };
  for (const k of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "T3CODE_HOME",
    "T3CODE_CLI_PATH",
    "OMNIKIT_REPO_ROOT",
    "OMNIKIT_COCKPIT_PORT",
    "DESKCAT_AGY_LATCH_FILE",
    "T3_DESKCAT_INCLUDE_AGY",
  ]) delete env[k];
  Object.assign(env, {
    USERPROFILE: HOME,
    HOME,
    APPDATA,
    LOCALAPPDATA,
    DESKCAT_PORT: String(port),
    DESKCAT_INCLUDE_AGY: "0",
  });
  const logStream = createWriteStream(SERVER_LOG);
  server = spawn(process.execPath, ["server/index.mjs"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  server.stdout.pipe(logStream);
  server.stderr.pipe(logStream);
  const LOCAL = `http://127.0.0.1:${port}`;
  const TS = `http://${tsIp}:${port}`;
  must("隔離 server 在 loopback 起來", await waitHttp(`${LOCAL}/cockpit.html`), `port ${port}`);
  must("隔離 server 在 Tailscale 位址起來", await waitHttp(`${TS}/cockpit.html`), `port ${port}`);
  check("server 狀態寫在隔離 APPDATA（PID 檔）", existsSync(join(STATE_DIR, "web-server.pid")));
  const snap0 = await invoke(LOCAL, "get_snapshot");
  check("隔離環境沒發現任何真實帳號（不會探測額度）", snap0.status === 200 && (snap0.body?.accounts?.length ?? 0) === 0, `accounts=${snap0.body?.accounts?.length}`);

  // 3) 遠端（Tailscale）未配對的負面檢核：唯讀、寫入 403、配對指令 403
  const remoteList = await invoke(TS, "get_omnikit_dispositions");
  check("Tailscale 未配對：can_write=false", remoteList.status === 200 && remoteList.body?.can_write === false);
  const remoteWrite = await invoke(TS, "set_omnikit_disposition", { ...ITEM_CLAIM, projectId: ITEM_CLAIM.project_id, threadId: ITEM_CLAIM.thread_id, action: "claim", requestId: "journey-noauth-0001" });
  check("Tailscale 未配對：寫入回 403", remoteWrite.status === 403, `status=${remoteWrite.status}`);
  const remotePair = await invoke(TS, "create_mobile_action_pairing");
  check("Tailscale 不能自己產生配對（403）", remotePair.status === 403, `status=${remotePair.status}`);
  const remoteRelayStatus = await invoke(TS, "get_auto_relay_status");
  check("Tailscale 未配對：自動接力 canToggle=false", remoteRelayStatus.status === 200 && remoteRelayStatus.body?.canToggle === false, `canToggle=${remoteRelayStatus.body?.canToggle}`);
  const remoteRelay = await invoke(TS, "set_auto_relay_enabled", { enabled: true });
  check("Tailscale 未配對：切換自動接力回 403 且開關檔未建立（P2-1）", remoteRelay.status === 403 && !existsSync(relaySwitch), `status=${remoteRelay.status} switch=${existsSync(relaySwitch)}`);
  const localRelayStatus = await invoke(LOCAL, "get_auto_relay_status");
  check("桌機 loopback：自動接力 canToggle=true", localRelayStatus.status === 200 && localRelayStatus.body?.canToggle === true);

  // 4) 桌機 Chromium：產生配對連結
  const chrome = await chromium.launch();
  const wk = await webkit.launch();
  browsers = [chrome, wk];
  const ctxD = await chrome.newContext({ viewport: { width: 1440, height: 900 }, locale: "zh-TW" });
  const pageD = await ctxD.newPage();
  watchErrors(pageD, "desktop", errors.desktop);
  await pageD.goto(`${LOCAL}/cockpit.html`, { waitUntil: "networkidle" });
  await pageD.waitForSelector(rowSel(ITEM_CLAIM), { timeout: 15_000 });
  check("桌機：兩筆假待決項目都出現", (await pageD.locator("[data-disp-row]").count()) >= 2);
  check("桌機（loopback）可直接處置", (await pageD.locator(btnSel(ITEM_CLAIM, "claim")).count()) === 1);
  const effectText = await pageD.locator("[data-disp-notice]").innerText();
  check("桌機：顯示處置效果邊界說明", /不改 T3 對話狀態/.test(effectText) && /不派工/.test(effectText));
  await pageD.click("[data-pair-create]");
  await pageD.waitForSelector("[data-pair-box] code", { timeout: 10_000 });
  const pairUrl = (await pageD.locator("[data-pair-box] code").innerText()).trim();
  const tokenMatch = /#pair=([A-Za-z0-9_-]{32,128})$/.exec(pairUrl);
  if (tokenMatch) secrets.add(tokenMatch[1]);
  secrets.add(pairUrl);
  must("桌機：產生配對連結（指向本機 Tailscale 位址與獨立 port）", Boolean(tokenMatch) && pairUrl.startsWith(`${TS}/cockpit.html#pair=`), "URL 內容已遮蔽");
  check("桌機：配對 QR 有畫出來", (await pageD.locator("[data-pair-box] svg").count()) === 1);
  const pairStatus = await invoke(LOCAL, "get_mobile_action_pairing");
  check(
    "配對狀態只放行白名單動作（處置＋官方額度刷新＋自動接力開關）",
    pairStatus.body?.paired === true &&
      JSON.stringify(pairStatus.body?.scope) === '["set_omnikit_disposition","refresh_official_agy_quota","set_auto_relay_enabled"]',
    JSON.stringify(pairStatus.body?.scope),
  );
  const mD1 = await layoutMetrics(pageD);
  check("桌機：無水平溢位（含配對框）", mD1.overflowX <= 0, `overflowX=${mD1.overflowX} ${mD1.wide.join(",")}`);
  await pageD.screenshot({ path: join(OUT, "01-desktop-paired.png"), fullPage: true, mask: [pageD.locator("[data-pair-box] svg"), pageD.locator("[data-pair-box] code")] });

  // 5) 手機 WebKit（iPhone 15）經 tailnet：先看未配對，再開配對連結
  const ctxM = await wk.newContext({ ...devices["iPhone 15"], locale: "zh-TW" });
  const pageM = await ctxM.newPage();
  watchErrors(pageM, "mobile", errors.mobile);
  await pageM.goto(`${TS}/cockpit.html`, { waitUntil: "networkidle" });
  await pageM.waitForSelector(rowSel(ITEM_CLAIM), { timeout: 15_000 });
  check("手機未配對：沒有處置按鈕", (await pageM.locator("[data-disp-action]").count()) === 0);
  check("手機未配對：提示需先配對", /處置需先配對/.test(await pageM.locator(rowSel(ITEM_CLAIM)).innerText()));
  check("手機未配對：不顯示產生配對按鈕", (await pageM.locator("[data-pair-create]").count()) === 0);
  const mM0 = await layoutMetrics(pageM);
  check("手機未配對：無水平溢位", mM0.overflowX <= 0, `overflowX=${mM0.overflowX} ${mM0.wide.join(",")}`);

  await pageM.goto(pairUrl, { waitUntil: "networkidle" });
  await pageM.waitForSelector(btnSel(ITEM_CLAIM, "claim"), { timeout: 15_000 });
  const afterPair = await pageM.evaluate(() => ({
    hash: location.hash,
    hrefHasPair: location.href.includes("pair="),
    stored: (localStorage.getItem("deskcat.mobileActionToken") || "").length,
    badge: document.getElementById("remote-badge")?.textContent || "",
  }));
  check("手機配對後：網址列已清掉 token", afterPair.hash === "" && !afterPair.hrefHasPair);
  check("手機配對後：token 存在本機（只驗長度）", afterPair.stored >= 32, `len=${afterPair.stored}`);
  check("手機配對後：狀態徽章顯示已配對", /已配對/.test(afterPair.badge), afterPair.badge);
  const mM1 = await layoutMetrics(pageM);
  const small1 = mM1.targets.filter((t) => t.w < 44 || t.h < 44);
  check("手機：處置按鈕觸控尺寸 >= 44x44", mM1.targets.length > 0 && small1.length === 0, small1.map((t) => `${t.label} ${t.w}x${t.h}`).join(", ") || `${mM1.targets.length} 顆都達標`);
  check("手機配對後：無水平溢位", mM1.overflowX <= 0, `overflowX=${mM1.overflowX} ${mM1.wide.join(",")}`);
  check("手機：輸入框字級 >= 16px（有的話）", mM1.minInputFont == null || mM1.minInputFont >= 16, `min=${mM1.minInputFont}`);

  // 6) 手機點「認領」與「標為待跟進」，驗回執
  await pageM.locator(btnSel(ITEM_CLAIM, "claim")).tap();
  await pageM.waitForSelector(receiptSel(ITEM_CLAIM), { timeout: 10_000 });
  const rcptClaimText = await pageM.locator(receiptSel(ITEM_CLAIM)).innerText();
  const rcptClaim = /R\d{5}-[A-Za-z0-9_-]{1,8}/.exec(rcptClaimText)?.[0] ?? "";
  check("手機認領：列上顯示回執編號", Boolean(rcptClaim), rcptClaimText);
  check("手機認領：狀態膠囊是「已認領・手機」", /已認領・手機/.test(await pageM.locator(pillSel(ITEM_CLAIM)).innerText()));
  check("手機認領後：認領鈕收起、出現撤銷處置", (await pageM.locator(btnSel(ITEM_CLAIM, "claim")).count()) === 0 && (await pageM.locator(btnSel(ITEM_CLAIM, "clear")).count()) === 1);

  await pageM.locator(btnSel(ITEM_FOLLOW, "follow_up")).tap();
  await pageM.waitForSelector(receiptSel(ITEM_FOLLOW), { timeout: 10_000 });
  const rcptFollowText = await pageM.locator(receiptSel(ITEM_FOLLOW)).innerText();
  const rcptFollow = /R\d{5}-[A-Za-z0-9_-]{1,8}/.exec(rcptFollowText)?.[0] ?? "";
  check("手機待跟進：列上顯示回執編號", Boolean(rcptFollow), rcptFollowText);
  check("手機待跟進：狀態膠囊是「待跟進・手機」", /待跟進・手機/.test(await pageM.locator(pillSel(ITEM_FOLLOW)).innerText()));
  const mM2 = await layoutMetrics(pageM);
  const small2 = mM2.targets.filter((t) => t.w < 44 || t.h < 44);
  check("手機處置後：觸控尺寸仍 >= 44x44", small2.length === 0, small2.map((t) => `${t.label} ${t.w}x${t.h}`).join(", ") || `${mM2.targets.length} 顆都達標`);
  check("手機處置後（含回執文字）：無水平溢位", mM2.overflowX <= 0, `overflowX=${mM2.overflowX} ${mM2.wide.join(",")}`);
  await pageM.screenshot({ path: join(OUT, "02-mobile-after-actions.png"), fullPage: true });

  // 冪等：同一 requestId 重送只回原回執（在手機頁內用它自己的 token 發，token 不出頁面）
  const replay = await pageM.evaluate(async ({ it }) => {
    const token = localStorage.getItem("deskcat.mobileActionToken") || "";
    const body = JSON.stringify({ kind: it.kind, projectId: it.project_id, threadId: it.thread_id, action: "claim", requestId: "journeyReplay0001" });
    const send = () =>
      fetch("/api/invoke/set_omnikit_disposition", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1", "X-DeskCat-Action-Token": token },
        body,
      }).then((r) => r.json());
    const a = await send();
    const b = await send();
    return { aChanged: a.changed, aReplayed: a.replayed, bReplayed: b.replayed, same: a.receipt_id === b.receipt_id };
  }, { it: ITEM_CLAIM });
  check("冪等：已認領再認領 changed=false；同 requestId 重送 replayed=true 且同回執", replay.aChanged === false && replay.aReplayed === false && replay.bReplayed === true && replay.same, JSON.stringify(replay));

  // 6b) 已配對手機切自動接力（只用自己頁面內的 token，token 不出頁面）：開 → 關，最後一定停在關
  const relayPaired = await pageM.evaluate(async () => {
    const token = localStorage.getItem("deskcat.mobileActionToken") || "";
    const call = (cmd, args) =>
      fetch(`/api/invoke/${cmd}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1", "X-DeskCat-Action-Token": token },
        body: JSON.stringify(args ?? {}),
      }).then(async (r) => ({ status: r.status, body: r.ok ? await r.json() : null }));
    const st = await call("get_auto_relay_status");
    const on = await call("set_auto_relay_enabled", { enabled: true });
    const off = await call("set_auto_relay_enabled", { enabled: false });
    return { canToggle: st.body?.canToggle, on: [on.status, on.body?.enabled], off: [off.status, off.body?.enabled] };
  });
  check(
    "已配對手機：可切自動接力（開→關皆 200，最後為關）",
    relayPaired.canToggle === true && relayPaired.on[0] === 200 && relayPaired.on[1] === true && relayPaired.off[0] === 200 && relayPaired.off[1] === false,
    JSON.stringify(relayPaired),
  );
  const relayDisk = JSON.parse(readFileSync(relaySwitch, "utf8"));
  check("讀回磁碟：自動接力開關檔停在 enabled=false", relayDisk.enabled === false, JSON.stringify({ enabled: relayDisk.enabled, rev: relayDisk.rev }));

  // 7) 讀回：API 與磁碟上的處置紀錄
  const conflict = await invoke(LOCAL, "set_omnikit_disposition", {
    kind: ITEM_CLAIM.kind, projectId: ITEM_CLAIM.project_id, threadId: ITEM_CLAIM.thread_id,
    action: "follow_up", requestId: "journeyReplay0001",
  });
  check("桌機以相同 requestId 提交另一處置回 409", conflict.status === 409, `status=${conflict.status}`);
  const list1 = await invoke(LOCAL, "get_omnikit_dispositions");
  const recs = new Map((list1.body?.records ?? []).map((r) => [r.key, r]));
  check("讀回 API：甲=已認領、乙=待跟進，都記為手機", recs.get(keyOf(ITEM_CLAIM))?.state === "claim" && recs.get(keyOf(ITEM_FOLLOW))?.state === "follow_up" && recs.get(keyOf(ITEM_CLAIM))?.by === "phone" && recs.get(keyOf(ITEM_FOLLOW))?.by === "phone");
  const store = JSON.parse(readFileSync(join(STATE_DIR, "omnikit_dispositions.json"), "utf8"));
  const storeIds = new Set((store.receipts ?? []).map((r) => r.receipt_id));
  check("讀回磁碟：畫面上的兩張回執都在處置紀錄檔", storeIds.has(rcptClaim) && storeIds.has(rcptFollow), `${rcptClaim} ${rcptFollow}`);
  check("處置紀錄檔不含 token", !JSON.stringify(store).includes(tokenMatch[1]));

  // 8) 重開兩端：桌機看得到手機處置；手機仍是已配對
  await pageD.waitForSelector(pillSel(ITEM_FOLLOW), { timeout: 45_000 });
  check("桌機留在指揮台時自動顯示手機的待跟進狀態", /待跟進・手機/.test(await pageD.locator(pillSel(ITEM_FOLLOW)).innerText()));
  await pageD.reload({ waitUntil: "networkidle" });
  await pageD.waitForSelector(pillSel(ITEM_CLAIM), { timeout: 10_000 });
  check("桌機重開：甲顯示「已認領・手機」", /已認領・手機/.test(await pageD.locator(pillSel(ITEM_CLAIM)).innerText()));
  check("桌機重開：乙顯示「待跟進・手機」", /待跟進・手機/.test(await pageD.locator(pillSel(ITEM_FOLLOW)).innerText()));
  await pageD.waitForSelector("[data-pair-status]", { timeout: 10_000 }).catch(() => {});
  check("桌機重開：仍顯示手機已配對與撤銷鈕（配對框已收起）", (await pageD.locator("[data-pair-status]").count()) === 1 && (await pageD.locator("[data-pair-revoke]").count()) === 1 && (await pageD.locator("[data-pair-box]").count()) === 0);
  await pageM.reload({ waitUntil: "networkidle" });
  await pageM.waitForSelector(pillSel(ITEM_CLAIM), { timeout: 10_000 });
  check("手機重開：仍為已配對", /已配對/.test((await pageM.locator("#remote-badge").innerText().catch(() => "")) || ""));
  check("手機重開：兩筆狀態膠囊都在", (await pageM.locator("[data-disp-state]").count()) === 2);
  const mM3 = await layoutMetrics(pageM);
  const small3 = mM3.targets.filter((t) => t.w < 44 || t.h < 44);
  check("手機重開：觸控尺寸 >= 44x44 且無水平溢位", small3.length === 0 && mM3.overflowX <= 0, `overflowX=${mM3.overflowX} small=${small3.length}`);

  // 9) 桌機撤銷乙的處置 → 手機重開看得到同步
  await pageD.locator(btnSel(ITEM_FOLLOW, "clear")).click();
  await pageD.waitForSelector(receiptSel(ITEM_FOLLOW), { timeout: 10_000 });
  check("桌機撤銷：回執顯示且乙的狀態膠囊消失", (await pageD.locator(pillSel(ITEM_FOLLOW)).count()) === 0);
  await pageM.reload({ waitUntil: "networkidle" });
  await pageM.waitForSelector(pillSel(ITEM_CLAIM), { timeout: 10_000 });
  check("手機重開：乙已無處置、甲仍已認領", (await pageM.locator(pillSel(ITEM_FOLLOW)).count()) === 0 && /已認領/.test(await pageM.locator(pillSel(ITEM_CLAIM)).innerText()));

  // 10) 桌機撤銷手機配對 → 手機失去寫入權
  await pageD.click("[data-pair-revoke]", { timeout: 10_000 });
  await pageD.waitForSelector("[data-pair-revoke]", { state: "detached", timeout: 10_000 });
  check("桌機撤銷配對：已配對提示消失、按鈕回到「手機處置配對」", (await pageD.locator("[data-pair-status]").count()) === 0 && /手機處置配對/.test(await pageD.locator("[data-pair-create]").innerText()));
  await pageM.reload({ waitUntil: "networkidle" });
  await pageM.waitForSelector(rowSel(ITEM_CLAIM), { timeout: 10_000 });
  check("撤銷配對後：手機沒有處置按鈕且提示配對已失效", (await pageM.locator("[data-disp-action]").count()) === 0 && /配對已失效/.test(await pageM.locator(rowSel(ITEM_CLAIM)).innerText()));
  const revokedWrite = await invoke(TS, "set_omnikit_disposition", { kind: ITEM_CLAIM.kind, projectId: ITEM_CLAIM.project_id, threadId: ITEM_CLAIM.thread_id, action: "follow_up", requestId: "journeyRevoked001" }, { "X-DeskCat-Action-Token": tokenMatch[1] });
  check("撤銷配對後：舊 token 寫入回 403", revokedWrite.status === 403, `status=${revokedWrite.status}`);
  const revokedRelay = await invoke(TS, "set_auto_relay_enabled", { enabled: true }, { "X-DeskCat-Action-Token": tokenMatch[1] });
  check("撤銷配對後：舊 token 切自動接力回 403", revokedRelay.status === 403 && JSON.parse(readFileSync(relaySwitch, "utf8")).enabled === false, `status=${revokedRelay.status}`);
  await pageM.screenshot({ path: join(OUT, "03-mobile-revoked.png"), fullPage: true });
  await pageD.screenshot({ path: join(OUT, "04-desktop-final.png"), fullPage: true });

  // 11) 錯誤、隔離與外洩總檢
  check("桌機：0 console／page／network 錯誤", errors.desktop.length === 0, errors.desktop.slice(0, 5).join(" | "));
  check("手機：0 console／page／network 錯誤", errors.mobile.length === 0, errors.mobile.slice(0, 5).join(" | "));
  const realAfter = REAL_FILES.map(fingerprint);
  check("真實 %APPDATA%\\t3-deskcat 處置／配對／設定／PID 檔前後不變", realAfter.every((f, i) => f === realBefore[i]));
}

async function cleanup() {
  if (toucher) clearInterval(toucher);
  for (const b of browsers) await b.close().catch(() => {});
  if (server && server.exitCode == null) {
    server.kill();
    await new Promise((r) => {
      server.once("exit", r);
      setTimeout(r, 3000);
    });
  }
  // 外洩檢查：截圖目錄與 server log 都不能含 token 或配對 URL。
  const leakTargets = [SERVER_LOG, ...(existsSync(OUT) ? readdirSync(OUT).map((f) => join(OUT, f)) : [])];
  const leaked = [...secrets].length
    ? leakTargets.filter((p) => existsSync(p) && [...secrets].some((s) => readFileSync(p).includes(Buffer.from(s))))
    : [];
  check("產出檔（截圖、server log）不含 token／配對 URL", leaked.length === 0, leaked.join(", "));
  const report = { runId, checks, errors, shots: OUT };
  writeFileSync(join(OUT, "report.json"), redact(JSON.stringify(report, null, 2)), "utf8");
  if (!keep) rmSync(ROOT, { recursive: true, force: true });
}

let crashed = null;
try {
  await main();
} catch (err) {
  if (!(err instanceof StopJourney)) {
    crashed = err;
    check("旅程未中斷", false, err?.stack?.split("\n").slice(0, 3).join(" | ") || String(err));
  }
} finally {
  await cleanup();
}
const failed = checks.filter((c) => !c.ok);
say(`\n結果：${checks.length - failed.length}/${checks.length} 通過；截圖與報告：${OUT}${keep ? `；隔離根保留：${ROOT}` : "（隔離根已清除）"}`);
process.exit(failed.length || crashed ? 1 : 0);
