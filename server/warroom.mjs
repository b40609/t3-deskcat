// OmniKit parallel War Room — read-only file contract on `~/.omnikit/cockpit/snapshot.json`.
// Node parity with src-tauri/src/warroom.rs: same snake_case view, same retry / stale /
// schema rules, same `open_url` allowlist. No HTTP dependency on the OmniKit cockpit server.

import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const SUPPORTED_SCHEMA_VERSION = 2;
export const READ_RETRIES = 3;
export const READ_RETRY_DELAY_MS = 40;
export const READ_TIMEOUT_MS = 2_000;
export const REFRESH_TIMEOUT_MS = 15_000;
const MAX_ITEMS = 50;
const MAX_TEXT = 300;
const ATTENTION_KINDS = new Set(["needs_me", "harvestable", "sick"]);
const TRANSIENT_CODES = new Set(["EBUSY", "EPERM", "EACCES", "EAGAIN"]);

export function defaultSnapshotPath(home = homedir()) {
  return join(home, ".omnikit", "cockpit", "snapshot.json");
}

export function collectorCandidates(home = homedir()) {
  const out = [];
  if (process.env.OMNIKIT_REPO_ROOT) {
    out.push(join(process.env.OMNIKIT_REPO_ROOT, "engine", "cockpit", "collector.py"));
  }
  try {
    const cfgPath = join(home, ".omnikit", "config.json");
    if (existsSync(cfgPath)) {
      const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
      if (cfg?.dev_link === true && typeof cfg.repo === "string" && cfg.repo.trim()) {
        out.push(join(cfg.repo.trim(), "engine", "cockpit", "collector.py"));
      }
    }
  } catch {}
  out.push(
    join(home, ".omnikit", "current", "engine", "cockpit", "collector.py"),
    join(home, "Desktop", "OmniKit", "engine", "cockpit", "collector.py"),
  );
  return out;
}

/**
 * Only `https://`, loopback `http://127.0.0.1` / `http://localhost` (host must end right
 * there: `:`/`/`/`?`/`#` or end of string), `t3://` and `t3-thread://` are allowed.
 * Anything with whitespace / control characters or any other scheme returns null.
 */
export function safeOpenUrl(raw) {
  if (typeof raw !== "string") return null;
  const url = raw.trim();
  if (!url || url.length > 2048) return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(url)) return null;
  const lower = url.toLowerCase();
  if (lower.startsWith("https://")) {
    const rest = lower.slice("https://".length);
    return rest.length > 0 && !rest.startsWith("/") ? url : null;
  }
  for (const prefix of ["http://127.0.0.1", "http://localhost"]) {
    if (lower.startsWith(prefix)) {
      const next = lower.charAt(prefix.length);
      return next === "" || next === ":" || next === "/" || next === "?" || next === "#" ? url : null;
    }
  }
  if (lower.startsWith("t3-thread://")) return lower.length > "t3-thread://".length ? url : null;
  if (lower.startsWith("t3://")) return lower.length > "t3://".length ? url : null;
  return null;
}

function str(v) {
  if (typeof v === "string") return v.slice(0, MAX_TEXT);
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

// OmniKit v2 _warroom_item / DESKCAT_ITEM_KEYS. Validate before item() converts
// missing fields and numbers to display strings. Project-only attention has no thread.
const TEXT_FIELDS = ["project_id", "project_name", "thread_id", "title", "status_tag", "reason",
  "provider_instance_id", "model", "updated_at"];
function validThreads(rows, kind) {
  return Array.isArray(rows) && rows.every(r => {
    if (!r || typeof r !== "object" || Array.isArray(r) ||
        !(kind ? r.kind === kind : ATTENTION_KINDS.has(r.kind)) ||
        !TEXT_FIELDS.every(key => typeof r[key] === "string") ||
        typeof r.is_mainline !== "boolean" || !(r.open_url === null || typeof r.open_url === "string")) return false;
    if (!r.project_id.trim() || (r.kind !== "needs_me" && !r.thread_id.trim())) return false;
    // Only sick_threads carries item_count. Its attention_queue copy omits it.
    if (kind === "sick" && (!Number.isSafeInteger(r.item_count) || r.item_count < 0)) return false;
    return r.kind !== "running" || !!(r.model.trim() || r.provider_instance_id.trim());
  });
}

function completeWorkload(doc) {
  return Array.isArray(doc.running_threads) && doc.running_threads.length <= MAX_ITEMS &&
    validThreads(doc.running_threads, "running") && validThreads(doc.attention_queue) &&
    (doc.deferred_threads === undefined || validThreads(doc.deferred_threads, "deferred")) &&
    (doc.sick_threads === undefined || validThreads(doc.sick_threads, "sick"));
}

function item(raw, kind) {
  const r = raw && typeof raw === "object" ? raw : {};
  return {
    kind,
    project_id: str(r.project_id),
    project_name: str(r.project_name) || str(r.project_id),
    thread_id: str(r.thread_id),
    title: str(r.title),
    is_mainline: r.is_mainline === true,
    status_tag: str(r.status_tag),
    reason: str(r.reason),
    provider_instance_id: str(r.provider_instance_id),
    model: str(r.model),
    updated_at: str(r.updated_at),
    open_url: safeOpenUrl(r.open_url),
  };
}

function schemaVersionOf(doc) {
  const v = doc?.schema_version;
  return typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : 1;
}

function isContract21OrNewer(cv) {
  if (typeof cv !== "string") return false;
  const m = /^(\d+)\.(\d+)/.exec(cv.trim());
  if (!m) return false;
  return Number(m[1]) > 2 || (Number(m[1]) === 2 && Number(m[2]) >= 1);
}

function extractPendingSpecs(doc) {
  const cv = typeof doc?.contract_version === "string" ? doc.contract_version : null;
  if (!isContract21OrNewer(cv) || !doc?.b2 || typeof doc.b2 !== "object") return [];
  const b2Projs = doc.b2.projects;
  if (!b2Projs || typeof b2Projs !== "object") return [];
  const nameByKey = new Map();
  const localByKey = new Map();
  if (Array.isArray(doc.projects)) {
    for (const p of doc.projects) {
      if (!p || typeof p !== "object") continue;
      const pid = str(p.id);
      if (!pid) continue;
      const key = pid.toLowerCase();
      nameByKey.set(key, str(p.name) || pid);
      localByKey.set(key, { id: pid, local: Boolean(p.local_available) });
    }
  }
  const out = [];
  for (const [key, entry] of Object.entries(b2Projs)) {
    const sp = entry?.specs;
    if (!sp || sp.status !== "ok" || !Array.isArray(sp.specs)) continue;
    const meta = localByKey.get(key.toLowerCase());
    const projId = meta?.id || key;
    const projName = nameByKey.get(key.toLowerCase()) || projId;
    const localAvailable = meta ? meta.local : true;
    for (const s of sp.specs) {
      if (!s || s.status !== "ok") continue;
      const total = typeof s.total === "number" && Number.isFinite(s.total) ? Math.max(0, Math.floor(s.total)) : 0;
      const passed = typeof s.passed === "number" && Number.isFinite(s.passed) ? Math.max(0, Math.floor(s.passed)) : 0;
      if (total <= 0 || passed >= total) continue;
      const pct = typeof s.pct === "number" && Number.isFinite(s.pct) ? Math.floor(s.pct) : Math.floor((passed * 100) / total);
      out.push({
        project_id: projId,
        project_name: projName,
        spec_id: str(s.id),
        path: str(s.path),
        passed,
        total,
        pct,
        next_ac: s.next_ac ? str(s.next_ac) : null,
        local_available: localAvailable,
      });
    }
  }
  out.sort((a, b) => (a.pct - b.pct) || a.project_name.localeCompare(b.project_name) || a.spec_id.localeCompare(b.spec_id));
  return out.slice(0, 12);
}

/** Pure: snapshot document -> WarRoomView (without `stale` / `error`). */
export function buildView(doc) {
  const schema = schemaVersionOf(doc);
  const contractVersion = typeof doc?.contract_version === "string" ? doc.contract_version : null;
  const b2Ready = isContract21OrNewer(contractVersion) && Boolean(doc?.b2 && typeof doc.b2 === "object" && !Array.isArray(doc.b2));
  const view = {
    present: true,
    stale: false,
    unsupported_schema: schema > SUPPORTED_SCHEMA_VERSION,
    schema_version: schema,
    contract_version: contractVersion,
    b2_ready: b2Ready,
    generated_at: typeof doc?.generated_at === "string" ? doc.generated_at : null,
    attention: [],
    running: [],
    running_complete: completeWorkload(doc),
    pending_specs: extractPendingSpecs(doc),
    sick_count: 0,
    error: null,
  };
  if (Array.isArray(doc?.attention_queue)) {
    for (const raw of doc.attention_queue) {
      const kind = typeof raw?.kind === "string" ? raw.kind : "";
      if (!ATTENTION_KINDS.has(kind)) continue;
      view.attention.push(item(raw, kind));
    }
    if (Array.isArray(doc.running_threads)) {
      for (const raw of doc.running_threads) view.running.push(item(raw, "running"));
    }
    view.sick_count = Array.isArray(doc.sick_threads) ? doc.sick_threads.length : 0;
  } else if (Array.isArray(doc?.projects)) {
    // v1 fallback: derive a simple list from each project's lane.
    for (const p of doc.projects) {
      if (!p || typeof p !== "object") continue;
      const name = str(p.name) || str(p.id);
      const base = {
        project_id: p.id,
        project_name: name,
        thread_id: "",
        title: name,
        is_mainline: false,
        status_tag: "",
        provider_instance_id: "",
        model: "",
        updated_at: p.last_activity_at,
        open_url: p?.t3?.primary_url,
      };
      const first = (arr) => (Array.isArray(arr) && typeof arr[0] === "string" ? arr[0] : "");
      if (p.lane === "blocked_on_me") {
        view.attention.push(item({ ...base, reason: first(p.block_reasons) || "等你決定" }, "needs_me"));
      } else if (p.lane === "ready_to_settle") {
        view.attention.push(item({ ...base, reason: first(p.settle_reasons) || "可收尾" }, "harvestable"));
      } else if (p.lane === "active") {
        view.running.push(item({ ...base, reason: "" }, "running"));
      }
    }
  }
  view.attention = view.attention.slice(0, MAX_ITEMS);
  view.running = view.running.slice(0, MAX_ITEMS);
  return view;
}

function absentView(error = null) {
  return {
    present: false,
    stale: false,
    unsupported_schema: false,
    schema_version: 1,
    contract_version: null,
    b2_ready: false,
    generated_at: null,
    attention: [],
    running: [],
    pending_specs: [],
    sick_count: 0,
    error,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Share one poll. An OS read may outlive cancellation, so keep it counted until
// it actually settles and allow only one replacement while it is stuck.
export function boundedWorkloadRead(operation, timeoutMs = READ_TIMEOUT_MS) {
  let active = null, pending = 0;
  return () => {
    if (active) return active;
    if (pending >= 2) return Promise.resolve(null);
    const controller = new AbortController();
    let timer;
    const timeout = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve(null);
        controller.abort();
      }, timeoutMs);
    });
    pending++;
    const task = Promise.resolve().then(() => operation(controller.signal)).finally(() => { pending--; });
    active = Promise.race([task, timeout]).finally(() => {
      clearTimeout(timer);
      active = null;
    });
    return active;
  };
}

/** Stateful reader: keeps the last good view so transient lock / truncation shows `stale`. */
export class WarRoomReader {
  constructor({ path = defaultSnapshotPath(), readFile: read = readFile, delayMs = READ_RETRY_DELAY_MS,
    timeoutMs = READ_TIMEOUT_MS } = {}) {
    this.path = path;
    this.readFile = read;
    this.delayMs = delayMs;
    this.lastGood = null;
    this.poll = boundedWorkloadRead(signal => this.#load(signal), timeoutMs);
  }

  async read() {
    return await this.poll() ?? absentView("讀取工作負載逾時");
  }

  async #load(signal) {
    let lastErr = null;
    for (let attempt = 0; attempt < READ_RETRIES; attempt++) {
      if (attempt > 0) await sleep(this.delayMs);
      if (signal.aborted) return null;
      try {
        const text = await this.readFile(this.path, { encoding: "utf8", signal });
        if (signal.aborted) return null;
        const rawText = String(text).replace(/^\uFEFF/, "");
        const doc = JSON.parse(rawText);
        if (!doc || typeof doc !== "object" || Array.isArray(doc)) throw new SyntaxError("snapshot is not an object");
        const view = buildView(doc);
        this.lastGood = view;
        return structuredClone(view);
      } catch (err) {
        if (signal.aborted) return null;
        if (err?.code === "ENOENT") {
          this.lastGood = null;
          return absentView();
        }
        lastErr = err;
        const transient = err instanceof SyntaxError || TRANSIENT_CODES.has(err?.code);
        if (!transient) break;
      }
    }
    const msg = `讀取 snapshot.json 失敗：${lastErr?.code ?? lastErr?.message ?? "unknown"}`;
    if (this.lastGood) return { ...structuredClone(this.lastGood), stale: true, error: msg };
    return absentView(msg);
  }
}

function findUv() {
  return process.platform === "win32" ? "uv.exe" : "uv";
}

/** Runs `uv run <collector.py> --write-snapshot` (15s timeout, hidden window). */
export function runCollector({ candidates = collectorCandidates(), exists = existsSync, timeoutMs = REFRESH_TIMEOUT_MS, uv = findUv() } = {}) {
  const collector = candidates.find((p) => exists(p));
  if (!collector) return Promise.resolve({ ok: false, message: "找不到 OmniKit collector.py" });
  return new Promise((resolve) => {
    let done = false;
    let stderr = "";
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    let child;
    try {
      child = spawn(uv, ["run", collector, "--write-snapshot"], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    } catch (err) {
      resolve({ ok: false, message: `無法執行 uv：${err.message}` });
      return;
    }
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      finish({ ok: false, message: "collector 逾時（15 秒）" });
    }, timeoutMs);
    child.stderr?.on("data", (d) => {
      if (stderr.length < 2000) stderr += String(d);
    });
    child.on("error", (err) => finish({ ok: false, message: `無法執行 uv：${err.message}` }));
    child.on("close", (code) => {
      if (code === 0) finish({ ok: true, message: "已重新產生快照" });
      else finish({ ok: false, message: `collector 結束碼 ${code}${stderr.trim() ? `：${stderr.trim().split(/\r?\n/).pop().slice(0, 200)}` : ""}` });
    });
  });
}

export const warRoom = new WarRoomReader();

export async function getWarRoom(reader = warRoom) {
  return reader.read();
}

export async function refreshWarRoom(reader = warRoom, collectorOpts = {}) {
  const refresh = await runCollector(collectorOpts);
  const view = await reader.read();
  return { ...view, refresh };
}
