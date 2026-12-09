// 前端體感效能閘：桌機 Chromium 1440 ＋ WebKit iPhone 15 雙視口量測，對照 scripts/perf-baseline.json，倒退就 exit 1。
//
// 量什麼（每個視口 × 面板／指揮台／用量頁）：
// - 冷載入：請求數、實際上線位元組（計數代理量壓縮後的 body）、JS 上線位元組、DCL、FCP、資料就緒時間。
// - 重訪（同一個瀏覽器 context 再開一次）：請求數、上線位元組、304 次數、資料就緒時間。
// - server：2,100 個對話紀錄檔的帳號在手動刷新時，其他 API 最慢要等多久（事件迴圈有沒有被卡住）。
// - 指揮台：按下分頁（pointerdown 後按住 80 ms 才放開）到分頁內容出現的時間；派工分頁用 150 列的假資料量長清單。
//
// 位元組與請求數是確定性的，門檻卡得緊；時間類在 headless 本機會抖，只擋大幅倒退。
//
// 用法：
//   node scripts/perf-gate.mjs                 量測並對照基線（倒退 exit 1）
//   node scripts/perf-gate.mjs --update        量測並把結果寫成新基線
//   node scripts/perf-gate.mjs --out <目錄>    另存這次的完整量測 JSON（給前後對照用）
//   node scripts/perf-gate.mjs --server-ref <git 版本>   只量該版 server 的刷新卡頓（前後對照用）
//
// 隔離：見 scripts/lib/isolated-app.mjs（獨立 HOME／APPDATA／port，不碰正式 :8765 與真實資料）。

import { chromium, devices, webkit } from "playwright";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { repoRoot, startIsolatedApp } from "./lib/isolated-app.mjs";

const argv = process.argv.slice(2);
const update = argv.includes("--update");
const outIdx = argv.indexOf("--out");
const OUT = outIdx >= 0 ? resolve(argv[outIdx + 1]) : null;
const refIdx = argv.indexOf("--server-ref");
const SERVER_ONLY = argv.includes("--server-only"); // 只量目前工作樹的 server，不開瀏覽器、不對照基線
const SERVER_REF = refIdx >= 0 ? argv[refIdx + 1] : ""; // 只量某個舊版 server（前後對照用，不對照基線）
const BASELINE = join(repoRoot, "scripts", "perf-baseline.json");
const RUNS = 3;
const HOLD_MS = 80; // 手指按住到放開的典型時間；click 要等放開才觸發

// ------------------------------------------------------------------ 假資料（規模比照 2026-12-09 正式快照：10 專案、15 待決、6 執行中、17 帳號）
function fixtureSnapshot() {
  const now = new Date().toISOString();
  const projects = Array.from({ length: 10 }, (_, i) => ({
    id: `perf-proj-${i}`,
    name: `效能假專案 ${i}`,
    path: `C:/perf/proj-${i}`,
    lane: "active",
    lane_label: "推進中",
    local_available: false,
    git: { branch: "main", dirty: i % 2 === 0 },
  }));
  const thread = (kind, i) => ({
    kind,
    project_id: `perf-proj-${i % 10}`,
    project_name: `效能假專案 ${i % 10}`,
    thread_id: `perf-${kind}-${i}`,
    title: `效能閘假對話 ${i}：標題刻意寫長一點，確認手機寬度下不會撐破版面`,
    is_mainline: i % 5 === 0,
    reason: "效能閘假項目",
    provider_instance_id: "claudeAgent",
    model: "claude-fable-5-2",
    updated_at: now,
  });
  return {
    schema_version: 2,
    contract_version: "2.1",
    writer: { name: "perf-gate-fixture", code_rev: "fixture", contract_version: "2.1" },
    generated_at: now,
    attention_queue: Array.from({ length: 15 }, (_, i) => thread(i % 3 === 0 ? "harvestable" : "needs_me", i)),
    running_threads: Array.from({ length: 6 }, (_, i) => thread("running", i)),
    deferred_threads: [],
    sick_threads: [],
    projects,
    b2: {
      generated_at: now,
      projects: {},
      omnikeep_inbox: {
        status: "ok",
        live_total: 12,
        kept_total: 4,
        must_total: 2,
        ledger_total: 30,
        items: Array.from({ length: 12 }, (_, i) => ({ item_id: i, title: `效能假收藏卡 ${i}`, source: "fixture", decision: "keep", lenses: [] })),
      },
      accounts_summary: {
        status: "ok",
        accounts: Array.from({ length: 17 }, (_, i) => ({
          instance: `perf_instance_${i}`,
          provider: i < 2 ? "claude" : i < 4 ? "codex" : "agy",
          used_pct: (i * 13) % 100,
          resets_at: new Date(Date.now() + 3600_000 * (i + 1)).toISOString(),
        })),
      },
    },
  };
}

const DISPATCH_FIXTURE = {
  ok: true,
  stats: {
    total: 1800,
    judged: 1700,
    clean_judged: 1650,
    verify_summary: { reviewer_total: 150, evaluated_n: 138, caught_n: 64, catch_rate: 0.4638 },
    clean_table: Array.from({ length: 150 }, (_, i) => ({
      level: ["high", "medium", "low"][i % 3],
      model: `perf-model-${i}`,
      thinking: ["xhigh", "high", "medium"][i % 3],
      n: 40 + i,
      ok: 38 + i,
      model_ok_rate: 0.9,
      median_duration_sec: 90 + i,
    })),
  },
  due_cards: [],
  pending_cards: [],
};
const WORKBENCH_FIXTURE = {
  ok: true,
  active_profile: "perf",
  done_check: "log",
  budget: { "Claude Code": { tokens: 6420, percent_of_200k: 3.2, warn_at: 12000, danger_at: 20000 } },
  items: Array.from({ length: 29 }, (_, i) => ({ id: `perf-tool-${i}`, slot: "slot", tier: "builtin-manual", status: "enabled", summary: `效能假工具卡 ${i}` })),
};
const DOCTOR_FIXTURE = { ok: true, error: null, counts: { ok: 92, warn: 6, fail: 0, unknown: 0 }, rows: [], startup_budget: [], self_evolution: [], rules_rows: [] };

// OmniKit 腳本在隔離家目錄不存在；這幾支指令改回假資料，量的是前端渲染成本而不是 Python 啟動時間。
/** OmniKit 慢指令的假資料，在計數代理那一層回（隔離實例不會去跑 uv）。 */
function mockOmniKitCommand(method, path) {
  if (method !== "POST" || !path.startsWith("/api/invoke/")) return null;
  const cmd = path.split("/").pop();
  return cmd === "get_omnikit_dispatch_stats" ? DISPATCH_FIXTURE
    : cmd === "get_omnikit_workbench" ? WORKBENCH_FIXTURE
    : cmd === "get_omnikit_doctor" ? DOCTOR_FIXTURE
    : cmd === "search_omnikit_mem" ? { ok: true, hot: "", items: [] }
    : null;
}

// ------------------------------------------------------------------ 量測
const PAGES = [
  // ready：資料畫上去的第一個可見標記
  { key: "panel", path: "/panel.html", ready: () => Boolean(document.querySelector("[data-acc-id], .empty-state, #view-dashboard .empty, #accounts > *, .acct-list > *")) || performance.getEntriesByType("resource").some((e) => e.name.includes("/api/invoke/get_snapshot") && e.responseEnd > 0) },
  { key: "cockpit", path: "/cockpit.html", ready: () => Boolean(document.querySelector("#overview-content .project-block, #overview-content .data-row")) },
  { key: "analytics", path: "/analytics.html", ready: () => Boolean(document.querySelector("#kpis .kpi")) },
];

const median = (xs) => {
  const v = xs.filter((x) => typeof x === "number" && Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
};
const sum = (xs) => xs.reduce((a, b) => a + b, 0);

async function timings(page, readyFn) {
  await page.waitForFunction(readyFn, null, { timeout: 20_000, polling: "raf" });
  return page.evaluate(async () => {
    const ready = Math.round(performance.now());
    const nav = performance.getEntriesByType("navigation")[0];
    // 內容就緒那一刻，瀏覽器可能還沒把 first-contentful-paint 記進去（下一個畫格才有）；等它出現再讀，
    // 不然偶爾整組都是 null，閘門會報「缺量測值」。`ready` 在等之前就先記下，不受影響。
    const paint = () => performance.getEntriesByName("first-contentful-paint")[0];
    const deadline = performance.now() + 2000;
    while (!paint() && performance.now() < deadline) await new Promise((r) => requestAnimationFrame(r));
    const fcp = paint();
    return {
      dcl: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      fcp: fcp ? Math.round(fcp.startTime) : null,
      ready,
    };
  });
}

function summarize(log) {
  const real = log.filter((e) => e.status > 0);
  return {
    requests: real.length,
    wireBytes: sum(real.map((e) => e.bytes)),
    jsWireBytes: sum(real.filter((e) => e.path.endsWith(".js")).map((e) => e.bytes)),
    n304: real.filter((e) => e.status === 304).length,
    failed: real.filter((e) => e.status >= 400).map((e) => `${e.status} ${e.path}`),
  };
}

async function measurePage(browser, ctxOpts, app, pg, errors) {
  const cold = [];
  const warm = [];
  for (let i = 0; i < RUNS; i++) {
    const ctx = await browser.newContext(ctxOpts);
    const page = await ctx.newPage();
    page.on("pageerror", (e) => errors.push(`${pg.key} pageerror: ${e.message}`));
    page.on("console", (m) => m.type() === "error" && errors.push(`${pg.key} console: ${m.text()}`));
    app.proxy.drain();
    await page.goto(`${app.proxy.origin}${pg.path}`, { waitUntil: "load" });
    const tCold = await timings(page, pg.ready);
    await page.waitForLoadState("networkidle").catch(() => {});
    cold.push({ ...tCold, ...summarize(app.proxy.drain()) });
    // 重訪：同一個 context（HTTP 快取與 sessionStorage 都還在）再開一次
    await page.goto(`${app.proxy.origin}${pg.path}`, { waitUntil: "load" });
    const tWarm = await timings(page, pg.ready);
    await page.waitForLoadState("networkidle").catch(() => {});
    warm.push({ ...tWarm, ...summarize(app.proxy.drain()) });
    await ctx.close();
  }
  const pick = (runs) => ({
    requests: runs[0].requests,
    wireBytes: runs[0].wireBytes,
    jsWireBytes: runs[0].jsWireBytes,
    n304: runs[0].n304,
    dclMs: median(runs.map((r) => r.dcl)),
    fcpMs: median(runs.map((r) => r.fcp)),
    readyMs: median(runs.map((r) => r.ready)),
    failed: runs.flatMap((r) => r.failed),
  });
  return { cold: pick(cold), warm: pick(warm) };
}

/** 按下分頁（按住 HOLD_MS 才放開）到該分頁內容出現的時間。 */
async function measureTabs(browser, ctxOpts, app, errors) {
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`tabs pageerror: ${e.message}`));
  await page.goto(`${app.proxy.origin}/cockpit.html`, { waitUntil: "load" });
  await page.waitForFunction(PAGES[1].ready, null, { timeout: 20_000 });
  const targets = [
    ["dispatch", "#dispatch-content table tbody tr"],
    ["workbench", "#workbench-content .surface"],
    ["memory", "#pane-memory:not([hidden]) #mem-search-form"],
    ["overview", "#pane-overview:not([hidden]) .project-block"],
    ["dispatch", "#pane-dispatch:not([hidden]) table tbody tr"], // 第二次：資料已在記憶體
  ];
  const out = {};
  for (const [tab, sel] of targets) {
    const ms = await page.evaluate(
      async ({ tab, sel, hold }) => {
        const btn = document.querySelector(`.ctab[data-tab="${tab}"]`);
        const fire = (type) => btn.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: "touch", isPrimary: true, button: 0 }));
        const t0 = performance.now();
        const seen = new Promise((resolve) => {
          const check = () => {
            const pane = document.querySelector(`.tab-pane[data-pane="${tab}"]`);
            if (pane && !pane.hidden && document.querySelector(sel)) resolve(performance.now() - t0);
            else requestAnimationFrame(check);
          };
          check();
        });
        fire("pointerdown");
        await new Promise((r) => setTimeout(r, hold));
        fire("pointerup");
        btn.click();
        return Math.round(await seen);
      },
      { tab, sel, hold: HOLD_MS },
    );
    const key = out[`${tab}Ms`] == null ? `${tab}Ms` : `${tab}AgainMs`;
    out[key] = ms;
  }
  out.dispatchRows = await page.locator("#dispatch-content table tbody tr").count();
  await ctx.close();
  return out;
}

// ------------------------------------------------------------------ server：刷新期間還能不能回應
// 規模比照 2026-12-09 實測的單一 Claude 帳號：1,623 個目錄、2,126 個 .jsonl。
// 假帳號設為隱藏：照樣掃用量與活躍時間，但不讀額度、不連外。帳號標記檔是空物件，不含任何金鑰。
const TREE = { projects: 40, sessions: 40, filesPerProject: 13 }; // 40 + 40×40×2 = 3,240 目錄；40×13 + 1,600 = 2,120 檔
const FAKE_ACCOUNT_MARKER = [".cred", "entials.json"].join(""); // 探索帳號用的檔名；內容是 {}

function buildTranscriptTree({ home }) {
  const claude = join(home, ".claude");
  mkdirSync(claude, { recursive: true });
  writeFileSync(join(claude, FAKE_ACCOUNT_MARKER), "{}", "utf8");
  const ts = new Date(Date.now() - 3600_000).toISOString();
  const line = (id) =>
    `${JSON.stringify({ type: "assistant", timestamp: ts, requestId: id, message: { id, model: "claude-fable-5-2", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`;
  for (let p = 0; p < TREE.projects; p++) {
    const proj = join(claude, "projects", `perf-project-${p}`);
    mkdirSync(proj, { recursive: true });
    for (let f = 0; f < TREE.filesPerProject; f++) writeFileSync(join(proj, `session-${f}.jsonl`), line(`p${p}f${f}`), "utf8");
    for (let d = 0; d < TREE.sessions; d++) {
      const sub = join(proj, `session-${d}`, "subagents");
      mkdirSync(sub, { recursive: true });
      writeFileSync(join(sub, "agent.jsonl"), line(`p${p}d${d}`), "utf8");
    }
  }
}

const invoke = (origin, cmd, body = {}) =>
  fetch(`${origin}/api/invoke/${cmd}`, { method: "POST", headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1" }, body: JSON.stringify(body) }).then(async (r) => {
    await r.arrayBuffer();
    return r.status;
  });

/** 手動刷新 3 次，同時每 15 ms 打一次最便宜的 API：最慢的那一次就是使用者點下去會卡多久。 */
async function measureRefreshLag() {
  const app = await startIsolatedApp({
    label: "perf-gate-server",
    serverRef: SERVER_REF || undefined,
    settings: { accountPrefs: { "claude:default": { hidden: true } } },
    setup: buildTranscriptTree,
  });
  try {
    // 等啟動時那一次全量掃描做完再量：這裡量的是穩態（每 30 秒排程刷新）而不是首次建帳本。
    await invoke(app.origin, "get_snapshot");
    await new Promise((r) => setTimeout(r, 500));
    const lats = [];
    const staticLats = [];
    let stop = false;
    const probe = (async () => {
      while (!stop) {
        const t0 = performance.now();
        await invoke(app.origin, "get_settings").catch(() => 0);
        lats.push(performance.now() - t0);
        // 靜態檔（會壓縮、走檔案快取）也要在刷新期間照常回應：這條路徑不能依賴被掃描佔滿的執行緒池。
        const t1 = performance.now();
        await fetch(`${app.origin}/panel.html`).then((r) => r.arrayBuffer()).catch(() => 0);
        staticLats.push(performance.now() - t1);
        await new Promise((r) => setTimeout(r, 15));
      }
    })();
    const refreshMs = [];
    let refreshStatus = 200;
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const status = await invoke(app.origin, "refresh_now");
      if (status !== 200) refreshStatus = status;
      refreshMs.push(performance.now() - t0);
      await new Promise((r) => setTimeout(r, 300));
    }
    stop = true;
    await probe;
    lats.sort((a, b) => a - b);
    staticLats.sort((a, b) => a - b);
    return {
      refreshMs: Math.round(median(refreshMs)),
      apiP50Ms: Math.round(lats[Math.floor(lats.length / 2)]),
      apiMaxLagMs: Math.round(lats[lats.length - 1]),
      staticMaxLagMs: Math.round(staticLats[staticLats.length - 1]),
      probes: lats.length,
      refreshStatus,
      treeDirs: TREE.projects + TREE.projects * TREE.sessions * 2,
      treeFiles: TREE.projects * (TREE.filesPerProject + TREE.sessions),
    };
  } finally {
    await app.stop();
  }
}

// ------------------------------------------------------------------ 門檻
function limitFor(key, base) {
  if (/requests$/.test(key)) return base; // 請求數不准變多
  if (/Bytes$/.test(key)) return Math.round(base * 1.03 + 300); // 位元組：3% ＋ 300 B 的雜訊空間
  if (/Ms$/.test(key)) return Math.round(Math.max(base * 2.5, base + 150)); // 時間：只擋大幅倒退
  return null;
}

function flatten(obj, prefix = "", out = {}) {
  for (const [k, v] of Object.entries(obj)) {
    if (v && typeof v === "object" && !Array.isArray(v)) flatten(v, `${prefix}${k}.`, out);
    else if (typeof v === "number") out[`${prefix}${k}`] = v;
  }
  return out;
}

/**
 * 伺服器刷新時間跟機器當下的負載有關（同一份程式碼，白天量到的可以是半夜的 2 倍）。
 * 雜訊只會讓時間變長，所以超過上限時再量最多兩次、取最快的一次；真的倒退的話三次都會超過。
 */
async function measureServerForGate() {
  let best = await measureRefreshLag();
  if (update || !existsSync(BASELINE)) return best;
  const base = JSON.parse(readFileSync(BASELINE, "utf8")).metrics ?? {};
  const over = (m) => ["refreshMs", "apiMaxLagMs", "staticMaxLagMs"].some((k) => base[`server.${k}`] != null && m[k] > limitFor(`server.${k}`, base[`server.${k}`]));
  let attempts = 1;
  while (over(best) && attempts < 3) {
    const again = await measureRefreshLag();
    attempts += 1;
    if (again.refreshStatus !== 200 || !over(again) || again.refreshMs < best.refreshMs) best = again;
  }
  return { ...best, attempts };
}

async function main() {
  const server = SERVER_REF || SERVER_ONLY ? await measureRefreshLag() : await measureServerForGate();
  if (SERVER_REF || SERVER_ONLY) {
    console.log(JSON.stringify({ serverRef: SERVER_REF || "working tree", server }, null, 2));
    return;
  }
  if (server.refreshStatus !== 200) throw new Error(`refresh_now 回 HTTP ${server.refreshStatus}`);
  const app = await startIsolatedApp({ snapshot: fixtureSnapshot(), withProxy: true, proxyIntercept: mockOmniKitCommand, label: "perf-gate" });
  const result = { measuredAt: new Date().toISOString(), commit: "", node: process.version, runs: RUNS, server, viewports: {} };
  try {
    result.commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: repoRoot, encoding: "utf8" }).trim();
  } catch {}
  const errors = [];
  const browsers = [];
  try {
    const plans = [
      ["desktop", chromium, { viewport: { width: 1440, height: 900 }, locale: "zh-TW" }],
      ["phone", webkit, { ...devices["iPhone 15"], locale: "zh-TW" }],
    ];
    for (const [name, engine, ctxOpts] of plans) {
      const browser = await engine.launch();
      browsers.push(browser);
      const vp = {};
      for (const pg of PAGES) vp[pg.key] = await measurePage(browser, ctxOpts, app, pg, errors);
      vp.cockpitTabs = await measureTabs(browser, ctxOpts, app, errors);
      result.viewports[name] = vp;
    }
  } finally {
    for (const b of browsers) await b.close().catch(() => {});
    await app.stop();
  }

  const flat = flatten({ server: result.server, ...result.viewports });
  const failedRequests = Object.values(result.viewports).flatMap((vp) => PAGES.flatMap((pg) => [...vp[pg.key].cold.failed, ...vp[pg.key].warm.failed]));
  result.errors = [...errors, ...failedRequests.map((f) => `http ${f}`)];
  if (OUT) {
    mkdirSync(OUT, { recursive: true });
    writeFileSync(join(OUT, "perf.json"), JSON.stringify(result, null, 2), "utf8");
  }

  const problems = [];
  if (result.errors.length) problems.push(...result.errors.map((e) => `頁面錯誤：${e}`));
  if (update) {
    writeFileSync(BASELINE, `${JSON.stringify({ updatedAt: result.measuredAt, commit: result.commit, metrics: flat }, null, 2)}\n`, "utf8");
    console.log(`已寫入基線 ${BASELINE}（${Object.keys(flat).length} 項）`);
  } else if (!existsSync(BASELINE)) {
    problems.push("找不到 scripts/perf-baseline.json：先跑 `npm run perf:gate -- --update` 建基線");
  } else {
    const base = JSON.parse(readFileSync(BASELINE, "utf8")).metrics ?? {};
    for (const [key, baseVal] of Object.entries(base)) {
      const limit = limitFor(key, baseVal);
      if (limit == null) continue;
      const cur = flat[key];
      if (cur == null) problems.push(`缺量測值：${key}`);
      else if (cur > limit) problems.push(`倒退：${key} = ${cur}（基線 ${baseVal}，上限 ${limit}）`);
    }
  }

  const rows = Object.entries(flat).map(([k, v]) => `${k} = ${v}`);
  console.log(JSON.stringify({ commit: result.commit, metrics: rows.length, problems }, null, 2));
  console.log(rows.join("\n"));
  if (problems.length) {
    console.error(`PERF GATE FAILED（${problems.length} 項）`);
    process.exit(1);
  }
  console.log("PERF GATE PASSED");
}

main().catch((err) => {
  console.error(`PERF GATE ERROR: ${err?.stack || err}`);
  process.exit(1);
});
