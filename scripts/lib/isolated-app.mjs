// 隔離臨時實例：給 perf:gate 與旅程腳本共用。
//
// 不碰正式服務與真實資料：
// - 前端 `vite build --outDir <獨立根>/app/dist`，不覆寫 repo 的 dist/（正式 :8765 正在讀它）。
// - server／shared 複製到 <獨立根>/app，以正常指令 `node server/index.mjs` 啟動，node_modules 用 junction 指回 repo。
// - USERPROFILE／HOME／APPDATA／LOCALAPPDATA 全指到獨立根，清掉會指向真實 profile 的環境變數：
//   不發現真實帳號、不跑 collector、不探測額度、不派工，PID 檔也寫在獨立 APPDATA（不蓋正式的 web-server.pid）。
// - 獨立 port（DESKCAT_PORT）。瀏覽器經計數代理連線，代理記錄每個請求實際上線的位元組（壓縮後）。

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, createWriteStream, existsSync, mkdirSync, rmdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request as httpRequest } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const repoRoot = resolve(import.meta.dirname, "..", "..");

const portFree = (port) =>
  new Promise((res) => {
    const srv = createNetServer();
    srv.once("error", () => res(false));
    srv.listen(port, "127.0.0.1", () => srv.close(() => res(true)));
  });

async function pickPort(base) {
  for (let i = 0; i < 80; i++) {
    const p = base + Math.floor(Math.random() * 900);
    if (await portFree(p)) return p;
  }
  throw new Error("找不到空著的 loopback port");
}

async function waitHttp(url, timeoutMs = 30_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(url);
      if (r.status === 200) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  return false;
}

/**
 * 計數代理：把瀏覽器請求原樣轉給隔離 server（改寫 Host／Origin／Referer 的埠，讓 server 的同源檢查照常運作），
 * 並記錄每個回應的狀態與實際上線位元組（不解壓）。
 */
async function startCountingProxy(targetPort, intercept) {
  const port = await pickPort(19800);
  const log = [];
  const swap = (v) => (typeof v === "string" ? v.split(`127.0.0.1:${port}`).join(`127.0.0.1:${targetPort}`) : v);
  const srv = createHttpServer((req, res) => {
    const headers = { ...req.headers };
    for (const k of ["host", "origin", "referer"]) if (headers[k]) headers[k] = swap(headers[k]);
    // 假資料在代理這一層回（不計入請求紀錄）：瀏覽器端不用 route 攔截，HTTP 快取才會照真實情況運作。
    const mocked = intercept?.(req.method, (req.url || "/").split("?")[0]);
    if (mocked != null) {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(mocked));
      return;
    }
    const entry = { method: req.method, path: (req.url || "/").split("?")[0], status: 0, bytes: 0, encoding: "", cacheControl: "", at: Date.now() };
    const up = httpRequest({ host: "127.0.0.1", port: targetPort, method: req.method, path: req.url, headers }, (ur) => {
      entry.status = ur.statusCode || 0;
      entry.encoding = String(ur.headers["content-encoding"] || "");
      entry.cacheControl = String(ur.headers["cache-control"] || "");
      res.writeHead(ur.statusCode || 502, ur.headers);
      ur.on("data", (c) => {
        entry.bytes += c.length;
        res.write(c);
      });
      ur.on("end", () => {
        log.push(entry);
        res.end();
      });
    });
    up.on("error", () => {
      entry.status = 502;
      log.push(entry);
      try {
        res.writeHead(502);
      } catch {}
      res.end();
    });
    req.pipe(up);
  });
  await new Promise((res) => srv.listen(port, "127.0.0.1", res));
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    /** 取走目前累積的請求紀錄並清空。 */
    drain: () => log.splice(0, log.length),
    close: () => new Promise((res) => srv.close(() => res())),
  };
}

/**
 * @param {{ snapshot?: object, settings?: object, withProxy?: boolean, label?: string, serverRef?: string,
 *   proxyIntercept?: (method: string, path: string) => unknown,
 *   setup?: (ctx: { home: string, stateDir: string }) => void | Promise<void> }} opts
 */
export async function startIsolatedApp(opts = {}) {
  const runId = `${Date.now()}-${randomBytes(3).toString("hex")}`;
  const ROOT = join(tmpdir(), `deskcat-${opts.label || "isolated"}`, runId);
  const APP = join(ROOT, "app");
  const HOME = join(ROOT, "home");
  const APPDATA = join(ROOT, "appdata", "Roaming");
  const LOCALAPPDATA = join(ROOT, "appdata", "Local");
  const STATE_DIR = join(APPDATA, "t3-deskcat");
  const SNAP_PATH = join(HOME, ".omnikit", "cockpit", "snapshot.json");
  for (const d of [APP, HOME, STATE_DIR, LOCALAPPDATA, join(HOME, ".omnikit", "cockpit")]) mkdirSync(d, { recursive: true });

  const vite = spawnSync(
    process.execPath,
    [join(repoRoot, "node_modules", "vite", "bin", "vite.js"), "build", "--outDir", join(APP, "dist"), "--emptyOutDir", "--logLevel", "warn"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  if (vite.status !== 0 || !existsSync(join(APP, "dist", "cockpit.html"))) {
    throw new Error(`vite build 到獨立 outDir 失敗：${(vite.stderr || vite.stdout || "").trim().split(/\r?\n/).slice(0, 4).join(" | ")}`);
  }
  if (opts.serverRef) {
    // 前後對照用：server／shared 改取某個 git 版本（前端仍用目前工作樹的 build）。
    const ls = spawnSync("git", ["ls-tree", "-r", "--name-only", opts.serverRef, "server", "shared"], { cwd: repoRoot, encoding: "utf8" });
    if (ls.status !== 0) throw new Error(`讀不到 ${opts.serverRef} 的 server：${String(ls.stderr).trim().slice(0, 200)}`);
    for (const file of ls.stdout.split(String.fromCharCode(10)).map((f) => f.trim()).filter((f) => f && !f.endsWith(".test.mjs"))) {
      const blob = spawnSync("git", ["show", `${opts.serverRef}:${file}`], { cwd: repoRoot, maxBuffer: 64 * 1024 * 1024 });
      if (blob.status !== 0) throw new Error(`取出 ${opts.serverRef}:${file} 失敗`);
      mkdirSync(join(APP, file, ".."), { recursive: true });
      writeFileSync(join(APP, file), blob.stdout);
    }
  } else {
    cpSync(join(repoRoot, "server"), join(APP, "server"), { recursive: true, filter: (src) => !src.endsWith(".test.mjs") });
    cpSync(join(repoRoot, "shared"), join(APP, "shared"), { recursive: true });
  }
  symlinkSync(join(repoRoot, "node_modules"), join(APP, "node_modules"), "junction");

  if (opts.snapshot) writeFileSync(SNAP_PATH, JSON.stringify(opts.snapshot), "utf8");
  // 臨時實例預設只聽 loopback：不在這台機器真實的 Tailscale 介面開埠（要測手機連線的腳本自己明確打開）。
  writeFileSync(join(STATE_DIR, "settings.json"), JSON.stringify({ mobileEnabled: false, ...opts.settings }), "utf8");
  if (opts.setup) await opts.setup({ home: HOME, stateDir: STATE_DIR });
  // 自動接力固定關閉且沒有任何執行器：臨時實例永遠不會對外派工。
  writeFileSync(join(STATE_DIR, "auto-relay.json"), JSON.stringify({ enabled: false }), "utf8");
  // 讓假 snapshot 一直新鮮：週期 collector 判 fresh 就不跑（隔離家目錄也找不到 collector，雙保險）。
  const toucher = setInterval(() => {
    const t = new Date();
    try {
      utimesSync(SNAP_PATH, t, t);
    } catch {}
  }, 15_000);

  const port = await pickPort(18800);
  const env = { ...process.env };
  for (const k of [
    "CLAUDE_CONFIG_DIR",
    "CODEX_HOME",
    "T3CODE_HOME",
    "T3CODE_CLI_PATH",
    "OMNIKIT_REPO_ROOT",
    "OMNIKIT_COCKPIT_PORT",
    "DESKCAT_AGY_LATCH_FILE",
    "DESKCAT_AGY_PROFILES_DIR",
    "XDG_CONFIG_HOME",
    "T3_DESKCAT_INCLUDE_AGY",
  ]) delete env[k];
  // OMNIKIT_STATE_DIR 明確指到獨立根：就算有 OmniKit 腳本被叫起來，也只會寫臨時目錄，絕不碰真實 ~/.omnikit
  //（2026-12-09 教訓：對正式服打 search_omnikit_mem 會讓 mem.py 在真實狀態目錄建索引）。
  Object.assign(env, {
    USERPROFILE: HOME,
    HOME,
    APPDATA,
    LOCALAPPDATA,
    // Windows 上有些程式用這兩個組出家目錄：一起指到獨立根
    ...(/^[A-Za-z]:/.test(HOME) ? { HOMEDRIVE: HOME.slice(0, 2), HOMEPATH: HOME.slice(2) } : {}),
    OMNIKIT_STATE_DIR: join(HOME, ".omnikit"),
    DESKCAT_PORT: String(port),
    DESKCAT_INCLUDE_AGY: "0",
  });
  const logStream = createWriteStream(join(ROOT, "server.log"));
  const server = spawn(process.execPath, ["server/index.mjs"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  server.stdout.pipe(logStream);
  server.stderr.pipe(logStream);

  const origin = `http://127.0.0.1:${port}`;
  const stop = async ({ keep = false } = {}) => {
    clearInterval(toucher);
    if (proxy) await proxy.close().catch(() => {});
    if (server.exitCode == null) {
      server.kill();
      await new Promise((r) => setTimeout(r, 400));
    }
    logStream.end();
    if (!keep) {
      try {
        rmdirSync(join(APP, "node_modules")); // 先拆 junction 本身，絕不遞迴進 repo 的 node_modules
      } catch {}
      try {
        rmSync(ROOT, { recursive: true, force: true, maxRetries: 3 });
      } catch {}
    }
  };
  let proxy = null;
  if (!(await waitHttp(`${origin}/cockpit.html`))) {
    await stop({ keep: true });
    throw new Error(`隔離 server 沒有在 ${origin} 起來，log：${join(ROOT, "server.log")}`);
  }
  if (opts.withProxy) proxy = await startCountingProxy(port, opts.proxyIntercept);
  return { root: ROOT, app: APP, home: HOME, stateDir: STATE_DIR, snapshotPath: SNAP_PATH, port, origin, proxy, pid: server.pid, stop };
}
