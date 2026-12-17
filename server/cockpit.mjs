// OmniKit Desktop Cockpit — Read-only snapshot.json v2.1 consumer & allowlisted CLI gateway.
// Node parity with src-tauri/src/cockpit.rs:
// 1. Never recomputes B2 logic; reads ~/.omnikit/cockpit/snapshot.json as single source of truth.
// 2. Enforces §5 W4: missing contract_version or < "2.1" -> b2_ready: false (never fabricates 0).
// 3. Never touches T3 internal DBs or OAuth tokens.
// 4. Write / dispatch operations run allowlisted Python / T3 CLIs on loopback only (403 on Tailscale).
// 5. Read CLI queries enforce single-flight coalescing, stale-while-revalidate, 5s failure backoff, and mem search concurrency cap (2).

import { spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { resolveT3Launcher } from "./auto-relay.mjs";
import { filterCockpitAccountsSummary } from "./account-lifecycle.mjs";
import {
  attachCapabilitiesToCockpitView,
  loadOrCreatePreviewSecret,
  PACK_ID_RE,
  previewCapability,
  resolveSnapshotPreviewPack,
} from "./cockpit-previews.mjs";
import { defaultSnapshotPath, READ_RETRIES, READ_RETRY_DELAY_MS, runCollector, safeOpenUrl } from "./warroom.mjs";

const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);
const CLI_TIMEOUT_MS = 20_000;
const NEGATIVE_CACHE_TTL_MS = 5_000;
const MEM_CACHE_MAX_ENTRIES = 32;
const MEM_MAX_CONCURRENCY = 2;
const PERIODIC_COLLECT_MAX_AGE_MS = 90_000;
const PROJECT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const BRANCH_SLUG_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{1,63}$/;
const THREAD_ID_RE = /^[\w:.-]{2,300}$/;
const VALID_PREVIEW_LAYOUTS = new Set(["phone_row", "side_by_side", "desktop_cascade"]);

let cachedPreviewSecret = null;
export function getPreviewSecret() {
  if (!cachedPreviewSecret) {
    cachedPreviewSecret = loadOrCreatePreviewSecret();
  }
  return cachedPreviewSecret;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function findOmniKitRoot(home = homedir()) {
  const envRoot = process.env.OMNIKIT_REPO_ROOT;
  let devRepo = null;
  try {
    const cfgPath = join(home, ".omnikit", "config.json");
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (cfg?.dev_link === true && typeof cfg.repo === "string" && cfg.repo.trim()) {
        devRepo = resolve(cfg.repo.trim());
      }
    }
  } catch {}
  const candidates = [
    ...(envRoot ? [resolve(envRoot)] : []),
    ...(devRepo ? [devRepo] : []),
    join(home, ".omnikit", "current"),
    join(home, "Desktop", "OmniKit"),
  ];
  for (const root of candidates) {
    if (existsSync(join(root, "engine", "cockpit", "collector.py"))) {
      return root;
    }
  }
  return null;
}

export function defaultWatchdogMarkerPath(home = homedir()) {
  return join(home, ".omnikit", "cockpit", "watchdog-task.json");
}

export function isLegacyWatchdogInstalled(markerPath = defaultWatchdogMarkerPath()) {
  return existsSync(markerPath);
}

export function isContractAtLeast21(version) {
  if (typeof version !== "string") return false;
  const m = /^(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 2 || (major === 2 && minor >= 1);
}

/**
 * Pure validator/decorator for raw snapshot.json document.
 * Preserves exact `contract_version`, `writer`, and `b2` without filling empty arrays/zeros (§5 W4).
 */
export function buildCockpitSnapshotView(doc, extra = {}) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      exists: false,
      corrupted: false,
      stale: false,
      schema_version: null,
      contract_version: null,
      b2_ready: false,
      writer: null,
      b2: null,
      projects: [],
      attention_queue: [],
      running_threads: [],
      sick_threads: [],
      error: null,
      ...extra,
    };
  }
  const contractVersion = typeof doc.contract_version === "string" ? doc.contract_version : null;
  const hasB2Obj = Boolean(doc.b2 && typeof doc.b2 === "object" && !Array.isArray(doc.b2));
  const b2Ready = isContractAtLeast21(contractVersion) && hasB2Obj;
  return {
    ...doc,
    exists: true,
    corrupted: false,
    stale: false,
    contract_version: contractVersion,
    b2_ready: b2Ready,
    b2: hasB2Obj ? doc.b2 : null,
    error: null,
    ...extra,
  };
}

export class CockpitSnapshotReader {
  constructor({
    path = defaultSnapshotPath(),
    readFile = (p) => readFileSync(p, "utf8"),
    exists = existsSync,
    delayMs = READ_RETRY_DELAY_MS,
  } = {}) {
    this.path = path;
    this.readFile = readFile;
    this.exists = exists;
    this.delayMs = delayMs;
    this.lastGood = null;
    this.consecutiveFailures = 0;
  }

  async read() {
    if (!this.exists(this.path)) {
      this.lastGood = null;
      this.consecutiveFailures = 0;
      return buildCockpitSnapshotView(null, { exists: false, corrupted: false });
    }
    let lastErr = null;
    for (let attempt = 0; attempt < READ_RETRIES; attempt++) {
      if (attempt > 0) await sleep(this.delayMs);
      try {
        const rawText = String(this.readFile(this.path)).replace(/^\uFEFF/, "");
        const doc = JSON.parse(rawText);
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
          throw new SyntaxError("snapshot.json root is not an object");
        }
        const view = buildCockpitSnapshotView(doc);
        this.lastGood = view;
        this.consecutiveFailures = 0;
        return structuredClone(view);
      } catch (err) {
        if (err?.code === "ENOENT") {
          this.lastGood = null;
          this.consecutiveFailures = 0;
          return buildCockpitSnapshotView(null, { exists: false, corrupted: false });
        }
        lastErr = err;
        const transient = err instanceof SyntaxError || TRANSIENT_CODES.has(err?.code);
        if (!transient) break;
      }
    }
    this.consecutiveFailures += 1;
    const msg = `讀取 snapshot.json 失敗：${lastErr?.code ?? lastErr?.message ?? "invalid json"}`;
    if (this.consecutiveFailures >= 3) {
      this.lastGood = null;
    }
    if (this.lastGood) {
      return { ...structuredClone(this.lastGood), stale: true, error: msg };
    }
    return buildCockpitSnapshotView(null, { exists: true, corrupted: true, error: msg });
  }
}

export const cockpitReader = new CockpitSnapshotReader();

function findUv() {
  return process.platform === "win32" ? "uv.exe" : "uv";
}

const MAX_STDOUT_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 64 * 1024;

export function sliceCodePoints(value, maxCodePoints) {
  return Array.from(String(value ?? "")).slice(0, maxCodePoints).join("");
}

export function runProcessJson(bin, args, { cwd, env, stdinText = null, timeoutMs = CLI_TIMEOUT_MS } = {}) {
  return new Promise((resolveRun) => {
    let settled = false;
    const stdoutChunks = [];
    let stdoutBytes = 0;
    const stderrChunks = [];
    let stderrBytes = 0;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun(res);
    };
    let child;
    try {
      child = spawn(bin, args, {
        cwd,
        env: env || process.env,
        shell: false,
        windowsHide: true,
        stdio: [stdinText != null ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, code: -1, data: null, error: err.message });
      return;
    }
    if (stdinText != null && child.stdin) {
      child.stdin.on("error", () => {});
      child.stdin.end(String(stdinText), "utf8");
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {}
      finish({ ok: false, code: -1, data: null, error: `執行逾時（${Math.round(timeoutMs / 1000)} 秒）` });
    }, timeoutMs);
    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes >= MAX_STDOUT_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remain = MAX_STDOUT_BYTES - stdoutBytes;
      const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
      stdoutChunks.push(slice);
      stdoutBytes += slice.length;
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes >= MAX_STDERR_BYTES) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
      const remain = MAX_STDERR_BYTES - stderrBytes;
      const slice = buf.length > remain ? buf.subarray(0, remain) : buf;
      stderrChunks.push(slice);
      stderrBytes += slice.length;
    });
    child.on("error", (err) => finish({ ok: false, code: -1, data: null, error: err.message }));
    child.on("close", (code) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");
      const trimmed = stdout.trim();
      if (code !== 0) {
        const errTail = stderr.trim().split(/\r?\n/).pop() || trimmed.split(/\r?\n/).pop() || `exit ${code}`;
        // 非 0 一律是失敗：`data` 維持 null，沒有特別處理的呼叫端不會把失敗行程的輸出當成結果。
        // 少數 CLI 用結束碼表示「檢查結果有問題」而不是「執行失敗」（doctor.py 有 FAIL 時 exit 1），
        // stdout 仍是完整 JSON：另外放在 `failedData`，只有明確要它的呼叫端（getOmniKitDoctor）會看。
        let failedData = null;
        if (trimmed) {
          try {
            failedData = JSON.parse(trimmed);
          } catch {}
        }
        finish({ ok: false, code: code ?? -1, data: null, failedData, error: errTail.slice(0, 260) });
        return;
      }
      if (!trimmed) {
        finish({ ok: true, code: 0, data: null, error: null });
        return;
      }
      try {
        finish({ ok: true, code: 0, data: JSON.parse(trimmed), error: null });
      } catch {
        finish({ ok: true, code: 0, data: trimmed, error: null });
      }
    });
  });
}

/** Read-only probe whether legacy Python HTTP server on 127.0.0.1:3780 is still listening. */
export function probeLegacyCockpitPort(port = 3780, timeoutMs = 300) {
  return new Promise((resolveProbe) => {
    const sock = createConnection({ host: "127.0.0.1", port });
    let done = false;
    const finish = (listening) => {
      if (done) return;
      done = true;
      try {
        sock.destroy();
      } catch {}
      resolveProbe(listening);
    };
    sock.setTimeout(timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("timeout", () => finish(false));
    sock.once("error", () => finish(false));
  });
}

/** Parse lightweight patches.yaml entries (id, target, review_after / expires, reason) without external YAML deps. */
export function readPatchesSummary(omnikitRoot = findOmniKitRoot()) {
  if (!omnikitRoot) return [];
  const p = join(omnikitRoot, "data", "rules", "patches.yaml");
  if (!existsSync(p)) return [];
  try {
    const lines = readFileSync(p, "utf8").split(/\r?\n/);
    const items = [];
    let cur = null;
    for (const raw of lines) {
      const line = raw.replace(/\s+#.*$/, "");
      const mStart = /^\s*-\s+([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
      if (mStart) {
        if (cur && (cur.id || cur.rule || cur.target)) items.push(cur);
        cur = { [mStart[1]]: mStart[2].replace(/^['"]|['"]$/g, "").trim() };
        continue;
      }
      const mProp = /^\s+([a-zA-Z0-9_]+)\s*:\s*(.*)$/.exec(line);
      if (cur && mProp) {
        const val = mProp[2].replace(/^['"]|['"]$/g, "").trim();
        if (val && val !== "|" && val !== ">") cur[mProp[1]] = val;
      }
    }
    if (cur && (cur.id || cur.rule || cur.target)) items.push(cur);
    return items.slice(0, 40);
  } catch {
    return [];
  }
}

export async function getOmniKitCockpit({
  reader = cockpitReader,
  omnikitRoot = findOmniKitRoot(),
  probeLegacy = probeLegacyCockpitPort,
  watchdogMarkerPath = defaultWatchdogMarkerPath(),
  previewSecret = getPreviewSecret(),
  excludedAccounts = null,
} = {}) {
  const [snap, legacyPort3780] = await Promise.all([
    reader.read(),
    probeLegacy().catch(() => false),
  ]);
  const decorated = filterCockpitAccountsSummary(attachCapabilitiesToCockpitView(snap, previewSecret), excludedAccounts);
  return {
    ...decorated,
    patches: readPatchesSummary(omnikitRoot),
    legacy_server: {
      port: 3780,
      listening: Boolean(legacyPort3780),
      watchdog_installed: isLegacyWatchdogInstalled(watchdogMarkerPath),
      periodic_collector_active: true,
    },
  };
}

export async function refreshOmniKitCockpit({
  reader = cockpitReader,
  collectorOpts = {},
  omnikitRoot = findOmniKitRoot(),
  previewSecret = getPreviewSecret(),
  excludedAccounts = null,
} = {}) {
  const refresh = await runCollector(collectorOpts);
  const view = await getOmniKitCockpit({ reader, omnikitRoot, previewSecret, excludedAccounts });
  return { ...view, refresh };
}

/**
 * Background periodic snapshot handoff: when legacy :3780 RuntimePoller is not listening
 * and `snapshot.json` is missing or older than `maxAgeMs` (90s), collect once in single-flight.
 */
let periodicCollectInFlight = null;

export async function maybeCollectCockpitSnapshot({
  snapPath = defaultSnapshotPath(),
  maxAgeMs = PERIODIC_COLLECT_MAX_AGE_MS,
  probeLegacy = probeLegacyCockpitPort,
  collect = runCollector,
  now = Date.now,
} = {}) {
  if (periodicCollectInFlight) return periodicCollectInFlight;
  periodicCollectInFlight = (async () => {
    const legacyListening = await probeLegacy().catch(() => false);
    if (legacyListening) {
      return { ran: false, reason: "legacy_poller_active" };
    }
    try {
      if (existsSync(snapPath)) {
        const st = statSync(snapPath);
        if (now() - st.mtimeMs < maxAgeMs) {
          return { ran: false, reason: "fresh" };
        }
      }
    } catch {}
    const res = await collect();
    return { ran: true, ok: Boolean(res?.ok), message: res?.message ?? "" };
  })().finally(() => {
    periodicCollectInFlight = null;
  });
  return periodicCollectInFlight;
}

// ------------------------------------------------------------------ Single-Flight + Stale-While-Revalidate
//
// 這幾支唯讀指令背後是 `uv run <OmniKit 腳本>`，實測一次要 1–13 秒。過了新鮮期不再讓人等：
// 手上有上一份成功結果就先回（標 `stale: true` 與 `cached_at`），同時在背景重跑一次；
// 只有完全沒資料或明確要求 `force` 才等。失敗 5 秒內不重跑，也不會蓋掉上一份成功結果。

const FAILURE_BACKOFF_MS = NEGATIVE_CACHE_TTL_MS;
const DOCTOR_FRESH_MS = 120_000;
const WORKBENCH_FRESH_MS = 60_000;
const DISPATCH_FRESH_MS = 60_000;
const MEM_FRESH_MS = 60_000;
const COCKPIT_IDLE_GAP_MS = 60_000;

function createSwrEntry(freshMs) {
  return { freshMs, value: null, valueAt: 0, failure: null, failureAt: 0, inFlight: null };
}

/**
 * @param entry createSwrEntry() 的狀態
 * @param load  () => Promise<{ ran: boolean, value: object }>；`ran` 表示成功拿到資料（資料本身可以報告有問題）
 */
function swrRead(entry, { force = false, load, gate = null }) {
  // 回傳 null 表示 gate 不放行（併發已滿），這次不啟動新行程。
  const start = () => {
    if (!entry.inFlight) {
      if (gate && !gate.acquire()) return null;
      entry.inFlight = Promise.resolve()
        .then(load)
        .then((res) => {
          if (res.ran) {
            entry.value = res.value;
            entry.valueAt = Date.now();
            entry.failure = null;
          } else {
            entry.failure = res.value;
            entry.failureAt = Date.now();
          }
          return res;
        })
        .finally(() => {
          entry.inFlight = null;
          gate?.release();
        });
    }
    return entry.inFlight;
  };
  // 回出去的一律是副本：呼叫端改它不會動到快取裡的那一份。
  const stamped = (value, extra) => ({ ...structuredClone(value), cached_at: new Date(entry.valueAt).toISOString(), stale: false, ...extra });
  const settle = (res) => (res.ran ? stamped(res.value) : structuredClone(res.value));
  const now = Date.now();
  if (!force && entry.value) {
    if (now - entry.valueAt < entry.freshMs) return Promise.resolve(stamped(entry.value));
    const backingOff = Boolean(entry.failure) && now - entry.failureAt < FAILURE_BACKOFF_MS;
    // 已經有一支在跑（例如別人按了強制重跑）就算在更新中，退避只擋「再開一支」。
    const flight = entry.inFlight || (backingOff ? null : start());
    flight?.catch(() => {});
    // 上一次失敗只在退避中、而且沒有新的一支在跑時才提：已經在重跑就不再顯示舊錯誤。
    const refreshError = backingOff && !flight ? { refresh_error: entry.failure.error || "更新失敗" } : {};
    return Promise.resolve(stamped(entry.value, { stale: true, refreshing: Boolean(flight), ...refreshError }));
  }
  if (!force && entry.failure && now - entry.failureAt < FAILURE_BACKOFF_MS) return Promise.resolve(structuredClone(entry.failure));
  const flight = start();
  return flight ? flight.then(settle) : Promise.resolve(structuredClone(gate.busyValue));
}

let doctorEntry = createSwrEntry(DOCTOR_FRESH_MS);
let workbenchEntry = createSwrEntry(WORKBENCH_FRESH_MS);
let dispatchStatsEntry = createSwrEntry(DISPATCH_FRESH_MS);
const memEntries = new Map();
let memActiveCount = 0;
let lastCockpitActivityAt = 0;

export function resetCockpitCliCachesForTest() {
  doctorEntry = createSwrEntry(DOCTOR_FRESH_MS);
  workbenchEntry = createSwrEntry(WORKBENCH_FRESH_MS);
  dispatchStatsEntry = createSwrEntry(DISPATCH_FRESH_MS);
  memEntries.clear();
  memActiveCount = 0;
  lastCockpitActivityAt = 0;
}

/** 測試用：把目前的快取當成 `ms` 毫秒前拿到的，不必真的等新鮮期過去。 */
export function ageCockpitCliCachesForTest(ms) {
  for (const entry of [doctorEntry, workbenchEntry, dispatchStatsEntry, ...memEntries.values()]) {
    if (entry.valueAt) entry.valueAt -= ms;
    if (entry.failureAt) entry.failureAt -= ms;
  }
}

const DOCTOR_EMPTY = { counts: { ok: 0, warn: 0, fail: 0, unknown: 0 }, rows: [], startup_budget: [], self_evolution: [], rules_rows: [] };

export function getOmniKitDoctor({ force = false, omnikitRoot = findOmniKitRoot(), run = runProcessJson } = {}) {
  return swrRead(doctorEntry, {
    force,
    load: async () => {
      if (!omnikitRoot) return { ran: false, value: { ok: false, error: "找不到 OmniKit 倉庫目錄", ...DOCTOR_EMPTY } };
      const script = join(omnikitRoot, "engine", "scripts", "doctor.py");
      const res = await run(findUv(), ["run", script, "--no-lists", "--json"], { cwd: omnikitRoot, timeoutMs: 25_000 });
      // doctor.py 只要有一條 FAIL 就 exit 1，但 stdout 仍是完整的檢查列。只有「結束碼 1 而且真的有 FAIL 列」
      // 才當成檢查結果；其他非 0（當掉、被中斷、exit 1 卻沒有 FAIL 列）一律是執行失敗，不能顯示成健檢通過。
      const failed = { ran: false, value: { ok: false, error: res.error || "doctor.py 執行失敗", ...DOCTOR_EMPTY } };
      const rows = res.ok ? res.data : res.code === 1 ? res.failedData : null;
      if (!Array.isArray(rows)) return failed;
      const counts = { ok: 0, warn: 0, fail: 0, unknown: 0 };
      for (const r of rows) {
        const st = r?.status;
        if (st === "ok" || st === "warn" || st === "fail") counts[st] += 1;
        else counts.unknown += 1;
      }
      if (!res.ok && counts.fail === 0) return failed;
      return {
        ran: true,
        value: {
          ok: counts.fail === 0,
          error: null,
          counts,
          rows,
          startup_budget: rows.filter((r) => r?.area === "開局預算審計"),
          self_evolution: rows.filter((r) => r?.area === "自我迭代"),
          rules_rows: rows.filter((r) => r?.area === "規則" || r?.area === "專案規則" || r?.area === "記憶核心"),
        },
      };
    },
  });
}

export async function fixOmniKitDoctor({ omnikitRoot = findOmniKitRoot(), run = runProcessJson } = {}) {
  if (!omnikitRoot) return { ok: false, error: "找不到 OmniKit 倉庫目錄" };
  const script = join(omnikitRoot, "engine", "scripts", "sync.py");
  const syncRes = await run(findUv(), ["run", script, "sync"], { cwd: omnikitRoot, timeoutMs: 25_000 });
  workbenchEntry = createSwrEntry(WORKBENCH_FRESH_MS);
  doctorEntry = createSwrEntry(DOCTOR_FRESH_MS);
  const doctor = await getOmniKitDoctor({ force: true, omnikitRoot, run });
  return {
    ok: syncRes.ok && doctor.ok,
    sync_ok: syncRes.ok,
    message: syncRes.ok ? "已完成跨三家規則、Skills 與橋接對帳同步" : (syncRes.error || "同步失敗"),
    doctor,
  };
}

export function getOmniKitWorkbench({ force = false, omnikitRoot = findOmniKitRoot(), run = runProcessJson } = {}) {
  return swrRead(workbenchEntry, {
    force,
    load: async () => {
      if (!omnikitRoot) return { ran: false, value: { ok: false, error: "找不到 OmniKit 倉庫目錄" } };
      const script = join(omnikitRoot, "engine", "scripts", "kit.py");
      const res = await run(findUv(), ["run", script, "show", "--json"], { cwd: omnikitRoot });
      if (!res.ok || !res.data || typeof res.data !== "object") {
        return { ran: false, value: { ok: false, error: res.error || "kit.py show 執行失敗" } };
      }
      return { ran: true, value: { ok: true, ...res.data } };
    },
  });
}

export function getOmniKitDispatchStats({ force = false, omnikitRoot = findOmniKitRoot(), run = runProcessJson } = {}) {
  return swrRead(dispatchStatsEntry, {
    force,
    load: async () => {
      if (!omnikitRoot) {
        return { ran: false, value: { ok: false, error: "找不到 OmniKit 倉庫目錄", stats: null, due_cards: [], pending_cards: [] } };
      }
      const dispatchScript = join(omnikitRoot, "engine", "scripts", "dispatch.py");
      const dispScript = join(omnikitRoot, "engine", "scripts", "dispositions.py");
      const [statsRes, dueRes, pendingRes] = await Promise.all([
        run(findUv(), ["run", dispatchScript, "stats", "--json"], { cwd: omnikitRoot }),
        run(findUv(), ["run", "--with", "pyyaml", dispScript, "due", "--json"], { cwd: omnikitRoot }),
        run(findUv(), ["run", "--with", "pyyaml", dispScript, "pending", "--json"], { cwd: omnikitRoot }),
      ]);
      const ok = statsRes.ok && Boolean(statsRes.data && typeof statsRes.data === "object");
      // 失敗的行程（非 0）不算數：就算 stdout 剛好是 JSON 也不能當成卡片。
      const cards = (res) => (!res.ok ? [] : Array.isArray(res.data) ? res.data : Array.isArray(res.data?.items) ? res.data.items : []);
      return {
        ran: ok,
        value: {
          ok,
          error: ok ? null : (statsRes.error || "dispatch.py stats 執行失敗"),
          stats: ok ? statsRes.data : null,
          due_cards: cards(dueRes),
          pending_cards: cards(pendingRes),
        },
      };
    },
  });
}

/**
 * 有人開了指揮台就先把三個慢分頁暖起來（等他切過去時多半已經好了）。
 * 只在距離上一次指揮台活動超過 1 分鐘時觸發，持續輪詢不會一直重跑；資料還新鮮時 swrRead 本來就不會重跑。
 */
export function noteCockpitActivity(deps = {}) {
  const now = Date.now();
  const resumed = now - lastCockpitActivityAt > COCKPIT_IDLE_GAP_MS;
  lastCockpitActivityAt = now;
  if (resumed) warmCockpitCli(deps);
  return resumed;
}

export function warmCockpitCli(deps = {}) {
  for (const read of [getOmniKitDoctor, getOmniKitWorkbench, getOmniKitDispatchStats]) {
    Promise.resolve()
      .then(() => read(deps))
      .catch(() => {});
  }
}

export function searchOmniKitMem(
  { projectId = "", query = "" } = {},
  { omnikitRoot = findOmniKitRoot(), run = runProcessJson } = {},
) {
  if (!omnikitRoot) return Promise.resolve({ ok: false, error: "找不到 OmniKit 倉庫目錄", items: [] });
  const cleanPid = String(projectId ?? "").trim();
  if (cleanPid && !PROJECT_ID_RE.test(cleanPid)) {
    return Promise.resolve({ ok: false, error: "無效的 project_id", items: [] });
  }
  const cleanQ = String(query ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 120);
  const targetPid = cleanPid || "OmniKit";
  const cacheKey = `${cleanPid ? targetPid : "*"}\u0000${cleanQ}`;

  let entry = memEntries.get(cacheKey);
  if (entry) {
    memEntries.delete(cacheKey); // 重新插到最後：最近用過的最晚被擠掉
    memEntries.set(cacheKey, entry);
  } else {
    entry = createSwrEntry(MEM_FRESH_MS); // 先不放進快取：確定放行、真的要跑了才佔位置
  }

  // 併發上限只擋「要新開一支 mem.py」的查詢；已經在跑（single-flight）或還新鮮的不受影響。
  const gate = {
    acquire: () => {
      if (memActiveCount >= MEM_MAX_CONCURRENCY) return false; // 被擋下的查詢不佔位置，也不擠掉別人的有效結果
      memActiveCount += 1;
      if (!memEntries.has(cacheKey)) {
        while (memEntries.size >= MEM_CACHE_MAX_ENTRIES) {
          const oldest = [...memEntries.entries()].find(([, e]) => !e.inFlight)?.[0];
          if (oldest === undefined) break;
          memEntries.delete(oldest);
        }
        memEntries.set(cacheKey, entry);
      }
      return true;
    },
    release: () => {
      memActiveCount = Math.max(0, memActiveCount - 1);
    },
    busyValue: { ok: false, error: "記憶檢索忙碌中，請稍候再試", items: [] },
  };

  return swrRead(entry, {
    gate,
    load: async () => {
      const memScript = join(omnikitRoot, "engine", "scripts", "mem.py");
      if (!cleanQ) {
        const hotRes = await run(findUv(), ["run", memScript, "hot", "--project", targetPid], { cwd: omnikitRoot });
        if (!hotRes.ok) return { ran: false, value: { ok: false, error: hotRes.error || "mem.py hot 查詢失敗", hot: "", items: [] } };
        return { ran: true, value: { ok: true, error: null, hot: typeof hotRes.data === "string" ? hotRes.data : "", items: [] } };
      }
      const args = ["run", memScript, "search", cleanQ, "--project", targetPid, ...(cleanPid ? [] : ["--cross-project"]), "--json"];
      const res = await run(findUv(), args, { cwd: omnikitRoot });
      if (!res.ok) return { ran: false, value: { ok: false, error: res.error || "mem.py 查詢失敗", items: [] } };
      const items = Array.isArray(res.data)
        ? res.data
        : Array.isArray(res.data?.results)
          ? res.data.results
          : Array.isArray(res.data?.decisions)
            ? res.data.decisions
            : Array.isArray(res.data?.items)
              ? res.data.items
              : [];
      return { ran: true, value: { ok: true, error: null, raw: res.data, items } };
    },
  });
}

function sanitizeBranchSlug(raw, fallbackId) {
  const cleaned = String(raw ?? "")
    .trim()
    .replace(/[^a-zA-Z0-9._/-]+/g, "-")
    .replace(/\/+/g, "/")
    .replace(/^-+|-+$/g, "");
  if (cleaned && !cleaned.includes("..") && BRANCH_SLUG_RE.test(cleaned)) {
    return cleaned;
  }
  const safeBase = String(fallbackId || "task")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "task";
  return `feat/${safeBase}`;
}

/**
 * Launch a real T3 Code worktree thread for a registered local project.
 * Strictly validates `projectId` against the current snapshot's `projects[]` allowlist.
 */
export async function launchOmniKitWorktree(
  { projectId, specId = "", nextAc = "", branch = "", prompt = "", baseRef = "origin/main" } = {},
  { reader = cockpitReader, run = runProcessJson, launcher = null } = {},
) {
  const cleanPid = String(projectId ?? "").trim();
  if (!cleanPid || !PROJECT_ID_RE.test(cleanPid)) {
    throw Object.assign(new Error("無效的專案代號"), { code: 400 });
  }
  const snap = await reader.read();
  const projects = Array.isArray(snap?.projects) ? snap.projects : [];
  const proj = projects.find((p) => String(p?.id ?? "").toLowerCase() === cleanPid.toLowerCase());
  if (!proj) {
    throw Object.assign(new Error(`快照中找不到已登記專案：${cleanPid}`), { code: 400 });
  }
  const projPath = typeof proj.path === "string" ? proj.path.trim() : "";
  if (!proj.local_available || !projPath || !existsSync(projPath)) {
    throw Object.assign(new Error(`專案 ${proj.name || cleanPid} 在此電腦無可用本地目錄`), { code: 400 });
  }

  const cleanSpec = String(specId ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  const cleanAc = String(nextAc ?? "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80);
  const cleanBase = BRANCH_SLUG_RE.test(String(baseRef ?? "").trim()) && !String(baseRef).includes("..")
    ? String(baseRef).trim()
    : "origin/main";
  const branchName = sanitizeBranchSlug(branch, cleanSpec || cleanPid);

  const defaultPrompt = cleanSpec
    ? `請先讀取專案 NOW.md 與規格檔 ${cleanSpec}${cleanAc ? `（優先處理下一驗收項 ${cleanAc}）` : ""}，於本獨立 git worktree 完成實作、跑過確定性測試閘門並回報可重查證據。`
    : `請先讀取 ${proj.name || cleanPid} 的 NOW.md 與 AGENTS.md，於本獨立 git worktree 推進目前待辦任務並附驗證證據。`;
  const finalPrompt = String(prompt ?? "").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim().slice(0, 4000) || defaultPrompt;
  const title = cleanSpec
    ? `${proj.name || cleanPid}｜落地 ${cleanSpec}${cleanAc ? ` (${cleanAc})` : ""}`
    : `${proj.name || cleanPid}｜指揮中心派工`;

  const t3Spec = launcher || resolveT3Launcher();
  const cliArgs = [
    ...(t3Spec.prefixArgs || []),
    "thread",
    "start",
    projPath,
    "-",
    "--title",
    title.slice(0, 100),
    "--worktree",
    cleanBase,
    "--branch",
    branchName,
    "--json",
  ];

  const res = await run(t3Spec.exe, cliArgs, {
    cwd: projPath,
    env: t3Spec.env,
    stdinText: finalPrompt,
    timeoutMs: 20_000,
  });

  if (!res.ok) {
    return {
      ok: false,
      error: res.error || "t3 thread start 執行失敗",
      branch: branchName,
      threadId: null,
      openUrl: null,
    };
  }

  const payload = res.data;
  // In text mode T3 prints an ID. A status line or a diagnostic is not a receipt.
  const plainId = typeof payload === "string" && /^(?:(?:mcp:)?[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|mcp:launch:[0-9a-f]{64})$/i.test(payload.trim())
    ? payload.trim() : null;
  const id = payload?.threadId ?? payload?.thread?.threadId ?? payload?.thread?.id ?? payload?.id ?? plainId;
  const threadId = typeof id === "string" && /^[\w][\w.:-]{0,255}$/.test(id.trim()) ? id.trim() : null;
  if (!threadId || payload?.ok === false) {
    return {
      ok: false,
      error: "T3 沒有回傳有效的成功回執。請先在 T3 核對工作是否已建立，以免重複派送。",
      branch: branchName,
      threadId: null,
      openUrl: null,
      raw: payload,
    };
  }
  const rawLink = payload?.link || payload?.url || payload?.openUrl || payload?.thread?.link;
  const candidateUrl = rawLink || `t3://thread/${threadId}`;
  return {
    ok: true,
    error: null,
    branch: branchName,
    threadId,
    openUrl: safeOpenUrl(candidateUrl),
    raw: payload,
  };
}

/**
 * Full retirement of legacy :3780 cockpit server:
 * 1. Runs `cockpit.py autostart --uninstall` to remove Startup shortcut AND `\OmniKit Cockpit Watchdog` scheduled task.
 * 2. Stops `:3780` HTTP server if still listening (`cockpit.py stop`).
 * 3. Triggers an immediate `collector.py --write-snapshot` handoff run so `snapshot.json` stays fresh without gap.
 */
export async function retireLegacyCockpitServer({
  omnikitRoot = findOmniKitRoot(),
  run = runProcessJson,
  probeLegacy = probeLegacyCockpitPort,
  collect = runCollector,
  watchdogMarkerPath = defaultWatchdogMarkerPath(),
} = {}) {
  if (!omnikitRoot) {
    const listening = await probeLegacy().catch(() => false);
    return {
      ok: false,
      stopped: !listening,
      listening,
      watchdog_removed: false,
      collector_ok: false,
      message: "找不到 OmniKit scripts/cockpit.py",
    };
  }
  const script = join(omnikitRoot, "scripts", "cockpit.py");
  if (!existsSync(script)) {
    const listening = await probeLegacy().catch(() => false);
    return {
      ok: false,
      stopped: !listening,
      listening,
      watchdog_removed: false,
      collector_ok: false,
      message: "找不到 scripts/cockpit.py",
    };
  }

  // Step 1: Remove Startup shortcut + Windows Scheduled Task watchdog so :3780 will not respawn in 10 minutes.
  const uninst = await run(findUv(), ["run", script, "autostart", "--uninstall"], {
    cwd: omnikitRoot,
    timeoutMs: 20_000,
  });
  const wdInfo = typeof uninst.data === "object" && uninst.data ? uninst.data.watchdog : null;
  const watchdogStillInstalled =
    Boolean(wdInfo?.managed && wdInfo?.installed) || isLegacyWatchdogInstalled(watchdogMarkerPath);
  const watchdogRemoved = uninst.ok && !watchdogStillInstalled;

  // Step 2: Stop running :3780 server if listening.
  const before = await probeLegacy().catch(() => false);
  let stopRes = { ok: true, error: null };
  if (before) {
    stopRes = await run(findUv(), ["run", script, "stop"], { cwd: omnikitRoot, timeoutMs: 15_000 });
    await sleep(300);
  }
  const after = await probeLegacy().catch(() => false);
  const stopped = !after;

  // Step 3: Immediate collector run so this host takes over snapshot freshness without any stale gap.
  const colRes = await collect().catch((e) => ({ ok: false, message: e.message }));
  const collectorOk = Boolean(colRes?.ok);

  const allOk = watchdogRemoved && stopped && collectorOk;
  const reasons = [];
  if (!watchdogRemoved) reasons.push(uninst.error || wdInfo?.error || "看門狗排程尚未移除");
  if (!stopped) reasons.push(stopRes.error || "舊 :3780 伺服器仍在監聽");
  if (!collectorOk) reasons.push(colRes?.message || "接手首次快照採集失敗");

  return {
    ok: allOk,
    stopped,
    listening: after,
    watchdog_removed: watchdogRemoved,
    watchdog_installed: !watchdogRemoved,
    collector_ok: collectorOk,
    message: allOk
      ? "已卸載舊看門狗排程、停止 :3780 伺服器，並由本指揮中心接管定期快照採集"
      : `退役未完全收斂：${reasons.join("；")}`,
  };
}

// ------------------------------------------------------------------ PR #65 Thread Defer & PR #61 Preview Actions

const PY_SET_THREAD_DEFERRED = `
import json, os, sys
sys.path.insert(0, os.getcwd())
from engine.cockpit import collector, threads_gov
raw = sys.stdin.buffer.read().decode("utf-8")
payload = json.loads(raw or "{}")
state_dir = collector.default_state_dir()
res = threads_gov.set_thread_deferred(
    state_dir,
    str(payload.get("thread_id") or ""),
    deferred=bool(payload["deferred"]),
    project_id=str(payload.get("project_id") or ""),
    title=str(payload.get("title") or ""),
    note=str(payload.get("note") or ""),
)
sys.stdout.buffer.write((json.dumps(res, ensure_ascii=False) + "\\n").encode("utf-8"))
sys.stdout.buffer.flush()
`.trim();

const PY_SAVE_PREVIEW_DECISION = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, os.getcwd())
from engine.cockpit import previews
raw = sys.stdin.buffer.read().decode("utf-8")
payload = json.loads(raw or "{}")
res = previews.save_preview_decision(
    Path(payload["project_root"]),
    str(payload["project_id"]),
    str(payload["project_name"]),
    str(payload["pack_id"]),
    payload.get("decision") or {},
)
sys.stdout.buffer.write((json.dumps(res, ensure_ascii=False) + "\\n").encode("utf-8"))
sys.stdout.buffer.flush()
`.trim();

const PY_OPEN_PREVIEW_WINDOWS = `
import json, os, sys
from pathlib import Path
sys.path.insert(0, os.getcwd())
from engine.cockpit import previews
raw = sys.stdin.buffer.read().decode("utf-8")
payload = json.loads(raw or "{}")
res = previews.open_chrome_windows(
    Path(payload["project_root"]),
    str(payload["project_id"]),
    str(payload["pack_id"]),
    server_port=int(payload["server_port"]),
    capability=str(payload.get("capability") or ""),
    item_ids=payload.get("item_ids") or None,
    layout=str(payload.get("layout") or "phone_row"),
)
sys.stdout.buffer.write((json.dumps(res, ensure_ascii=False) + "\\n").encode("utf-8"))
sys.stdout.buffer.flush()
`.trim();

function utf8PythonEnv(extraEnv = null) {
  return {
    ...(extraEnv || process.env),
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
  };
}

/**
 * Mark or unmark a single T3 thread as deferred (稍後處理) via OmniKit's canonical `threads.json` + `threads.lock`,
 * then refresh `snapshot.json` so DeskCat and OmniKit stay in complete sync.
 */
export async function setOmniKitThreadDeferred(
  { threadId, deferred, projectId = "", title = "", note = "" } = {},
  {
    omnikitRoot = findOmniKitRoot(),
    run = runProcessJson,
    reader = cockpitReader,
    collectorOpts = {},
    previewSecret = getPreviewSecret(),
    env = null,
  } = {},
) {
  const cleanTid = String(threadId ?? "").trim();
  if (!cleanTid || !THREAD_ID_RE.test(cleanTid)) {
    throw Object.assign(new Error("無效的 T3 thread_id"), { code: 400 });
  }
  if (typeof deferred !== "boolean") {
    throw Object.assign(new Error("deferred 欄位必須為布林值"), { code: 400 });
  }
  const cleanPid = String(projectId ?? "").trim();
  if (cleanPid && !PROJECT_ID_RE.test(cleanPid)) {
    throw Object.assign(new Error("無效的專案代號"), { code: 400 });
  }
  if (!omnikitRoot) {
    throw Object.assign(new Error("找不到 OmniKit 倉庫目錄"), { code: 503 });
  }

  const res = await run(findUv(), ["run", "python", "-c", PY_SET_THREAD_DEFERRED], {
    cwd: omnikitRoot,
    env: utf8PythonEnv(env),
    stdinText: JSON.stringify({
      thread_id: cleanTid,
      deferred,
      project_id: cleanPid,
      title: sliceCodePoints(title, 140),
      note: sliceCodePoints(note, 200),
    }),
    timeoutMs: 20_000,
  });
  if (!res.ok || !res.data || typeof res.data !== "object") {
    throw Object.assign(new Error(res.error || "更新暫緩狀態失敗"), { code: 500 });
  }
  const cockpit = await refreshOmniKitCockpit({ reader, collectorOpts, omnikitRoot, previewSecret });
  return { ok: true, ...res.data, cockpit };
}

/**
 * Save a human preview gallery decision (`omnikit.preview.decision.json`) through OmniKit's canonical `previews.py`
 * and refresh the cockpit snapshot so `cockpit.py preview wait` and DeskCat UI stay synchronized.
 */
export async function saveOmniKitPreviewDecision(
  { projectId, packId, action, picked_ids, rejected_ids, item_notes, note } = {},
  {
    omnikitRoot = findOmniKitRoot(),
    run = runProcessJson,
    reader = cockpitReader,
    collectorOpts = {},
    previewSecret = getPreviewSecret(),
    env = null,
  } = {},
) {
  const cleanPid = String(projectId ?? "").trim();
  const cleanPack = String(packId ?? "").trim();
  if (!cleanPid || !PROJECT_ID_RE.test(cleanPid)) {
    throw Object.assign(new Error("無效的專案代號"), { code: 400 });
  }
  if (!cleanPack || !PACK_ID_RE.test(cleanPack)) {
    throw Object.assign(new Error("無效的預覽包代號"), { code: 400 });
  }
  if (!omnikitRoot) {
    throw Object.assign(new Error("找不到 OmniKit 倉庫目錄"), { code: 503 });
  }
  const snap = await reader.read();
  const resolved = resolveSnapshotPreviewPack(snap, cleanPid, cleanPack);
  if (!resolved) {
    throw Object.assign(new Error(`快照中找不到本機預覽包：${cleanPid}/${cleanPack}`), { code: 400 });
  }

  const res = await run(findUv(), ["run", "python", "-c", PY_SAVE_PREVIEW_DECISION], {
    cwd: omnikitRoot,
    env: utf8PythonEnv(env),
    stdinText: JSON.stringify({
      project_root: resolved.projRoot,
      project_id: resolved.canonPid,
      project_name: resolved.projName,
      pack_id: cleanPack,
      decision: {
        action: String(action ?? "use").trim().toLowerCase(),
        picked_ids: Array.isArray(picked_ids) ? picked_ids : [],
        rejected_ids: Array.isArray(rejected_ids) ? rejected_ids : [],
        item_notes: item_notes && typeof item_notes === "object" && !Array.isArray(item_notes) ? item_notes : {},
        note: String(note ?? ""),
      },
    }),
    timeoutMs: 20_000,
  });
  if (!res.ok || !res.data || typeof res.data !== "object") {
    throw Object.assign(new Error(res.error || "儲存預覽拍板失敗"), { code: 500 });
  }
  const cockpit = await refreshOmniKitCockpit({ reader, collectorOpts, omnikitRoot, previewSecret });
  return { ok: true, ...res.data, cockpit };
}

/**
 * Open side-by-side local Chrome/Edge `--app` windows pointing directly at this DeskCat server (`:8765/previews/<cap>/...`).
 */
export async function openOmniKitPreviewWindows(
  { projectId, packId, item_ids = [], layout = "phone_row" } = {},
  {
    serverPort = 8765,
    omnikitRoot = findOmniKitRoot(),
    run = runProcessJson,
    reader = cockpitReader,
    previewSecret = getPreviewSecret(),
    env = null,
  } = {},
) {
  const cleanPid = String(projectId ?? "").trim();
  const cleanPack = String(packId ?? "").trim();
  const cleanLayout = String(layout ?? "phone_row").trim();
  if (!cleanPid || !PROJECT_ID_RE.test(cleanPid)) {
    throw Object.assign(new Error("無效的專案代號"), { code: 400 });
  }
  if (!cleanPack || !PACK_ID_RE.test(cleanPack)) {
    throw Object.assign(new Error("無效的預覽包代號"), { code: 400 });
  }
  if (!VALID_PREVIEW_LAYOUTS.has(cleanLayout)) {
    throw Object.assign(new Error(`不支援的並排模式：${cleanLayout}`), { code: 400 });
  }
  if (!omnikitRoot) {
    throw Object.assign(new Error("找不到 OmniKit 倉庫目錄"), { code: 503 });
  }
  const snap = await reader.read();
  const resolved = resolveSnapshotPreviewPack(snap, cleanPid, cleanPack);
  if (!resolved) {
    throw Object.assign(new Error(`快照中找不到本機預覽包：${cleanPid}/${cleanPack}`), { code: 400 });
  }
  const cap = previewCapability(previewSecret, resolved.canonPid, cleanPack);
  const res = await run(findUv(), ["run", "python", "-c", PY_OPEN_PREVIEW_WINDOWS], {
    cwd: omnikitRoot,
    env: utf8PythonEnv(env),
    stdinText: JSON.stringify({
      project_root: resolved.projRoot,
      project_id: resolved.canonPid,
      pack_id: cleanPack,
      server_port: Number(serverPort) || 8765,
      capability: cap,
      item_ids: Array.isArray(item_ids) ? item_ids.map((x) => String(x)).filter(Boolean) : [],
      layout: cleanLayout,
    }),
    timeoutMs: 20_000,
  });
  if (!res.ok || !res.data || typeof res.data !== "object") {
    throw Object.assign(new Error(res.error || "開啟 Chrome 並排預覽視窗失敗"), { code: 500 });
  }
  return res.data;
}
