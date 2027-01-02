// T3 thread stall monitor — detects stalled AI conversations and forwards alerts through
// DeskCat's existing notification outlet (full-notices.mjs -> Windows Toast + Discord).
//
// Empirical silence threshold rationale (2027-01-02, last 30 days local transcripts,
// 360 conversation files / 1,219 turns / 99,221 intra-turn step intervals):
//   - Antigravity (120 files, 12,410 intervals): p95 = 17s, p99 = 63s, max = 4.5m (>5m: 0)
//   - Codex       (120 files, 85,220 intervals): p95 = 5.2s, p99 = 19.1s, max = 9.0m (>10m: 0)
//   - Claude      (120 files, 1,632 intervals):  p95 = 17.8s, p99 = 2.1m, tool_use->tool_result max = 8.0m (>10m: 0)
// All normal active steps across all three providers finish within 9.0 minutes; Aixlarity's 3-minute
// default would have caused 90 false positives in 30 days. Setting the default to 12 minutes
// (9.0m observed max + 3m safety margin) gives 0% false positives on normal long runs while catching
// real stalls 120x faster than OmniKit's 24-hour sick-thread threshold.

import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { discoverProjects, resolveT3Launcher } from "./auto-relay.mjs";
import { digest, safeAlias } from "./discord-full.mjs";

export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_SILENT_THRESHOLD_MS = 12 * 60 * 1000;
const STARTUP_DELAY_MS = 5_000;

const ACTIVE_RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const FAILED_STATUSES = new Set(["failed", "error", "interrupted"]);

// Five normal 60-second account refreshes to correlate a just-finished run with a zero.
const RECENT_MS = 5 * 60_000;
export const REASON_LABELS = Object.freeze({
  quota_exhausted: "額度用完停住",
  failed: "停住了",
  waiting_user: "等你允許或回答",
  waiting_approval: "等你允許",
  waiting_answer: "等你回答",
  silent_timeout: "執行中長時間沒動靜",
});

export function resolveSilentThresholdMs(env = process.env, fallback = DEFAULT_SILENT_THRESHOLD_MS) {
  const raw = env?.DESKCAT_STALL_SILENT_MINS;
  if (typeof raw === "string" && /^\s*\d+(?:\.\d+)?\s*$/.test(raw)) {
    const mins = Number(raw.trim());
    if (Number.isFinite(mins) && mins >= 1 && mins <= 240) {
      return Math.round(mins * 60_000);
    }
  }
  return fallback;
}

export function formatStallDuration(ms) {
  const safe = Number.isFinite(ms) ? Math.max(0, ms) : 0;
  const totalMin = Math.floor(safe / 60_000);
  if (totalMin < 1) return "不到 1 分鐘";
  if (totalMin < 60) return `${totalMin} 分鐘`;
  const hours = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  return mins === 0 ? `${hours} 小時` : `${hours} 小時 ${mins} 分`;
}

function classifyWaitingReason(pendingRequests) {
  if (!Array.isArray(pendingRequests) || pendingRequests.length === 0) return "waiting_user";
  let approvals = 0;
  let questions = 0;
  for (const req of pendingRequests) {
    const kind = String(req?.kind ?? req?.type ?? req?.requestType ?? "").toLowerCase();
    if (/approv|permis|confirm|command|tool/.test(kind)) approvals += 1;
    else if (/question|ask|input|answer|prompt/.test(kind)) questions += 1;
  }
  if (approvals > 0 && questions === 0) return "waiting_approval";
  if (questions > 0 && approvals === 0) return "waiting_answer";
  return "waiting_user";
}

function quota(th) {
  return th.lastErrorClass === "usage_limit" || th.lastErrorCode === "usageLimitExceeded" ||
    Number.isFinite(Date.parse(th.usageLimitResetAt));
}

function waiting(th) {
  return th.status === "waiting" || th.waitingForInput || th.pendingRequestCount > 0 ||
    th.pendingQuestionRequestIds?.length || th.pendingRequests?.length;
}

function questions(th) {
  return [...new Set([...(th.pendingQuestionRequestIds ?? []), th.pendingRequestId, th.requestId,
    ...(th.pendingRequests ?? []).map(r => r.requestId ?? r.id)].filter(Boolean))].sort();
}

function classify(th, age, exhausted, silentMs, activeChild) {
  if (waiting(th)) return th.pendingQuestionRequestIds?.length ? "waiting_answer" : classifyWaitingReason(th.pendingRequests);
  if (FAILED_STATUSES.has(th.status) || th.status === "completed") {
    if (quota(th)) return "quota_exhausted";
    if (th.lastErrorClass || th.lastErrorCode) return "failed";
    if (exhausted && (th.status !== "completed" || age <= RECENT_MS)) return "quota_exhausted";
    if (th.status !== "completed") return "failed";
  }
  if (ACTIVE_RUNNING_STATUSES.has(th.status) && age >= silentMs && !(th.blockedOnThreadWait && activeChild))
    return "silent_timeout";
  return null;
}

// No T3-supplied display strings cross this boundary. Only configured names and fixed labels.
function notice(project, alias, reason, age, nonce) {
  const name = project ? basename(project.replaceAll("\\", "/")) : "";
  return { nonce, title: "AI 對話停住 · " + (safeAlias(name) || (/^[\w.-]{1,48}$/.test(name) ? name : "其他專案")),
    body: REASON_LABELS[reason] + " · " + formatStallDuration(age) + " · " + (safeAlias(alias) || "未命名帳號") };
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return fallback;
  }
}

function runT3Json(args, { launcher, timeoutMs = 20_000 } = {}) {
  const spec = launcher || resolveT3Launcher();
  return new Promise((resolve, reject) => {
    execFile(
      spec.exe,
      [...spec.prefixArgs, ...args],
      { env: spec.env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const reason = err.killed ? `timeout(${timeoutMs}ms)` : (stderr?.trim() || err.message);
          return reject(new Error(`t3 ${args.slice(0, 2).join(" ")} failed: ${reason}`));
        }
        try {
          resolve(JSON.parse(String(stdout || "").trim() || "null"));
        } catch (parseErr) {
          reject(new Error(`t3 json parse failed: ${parseErr.message}`));
        }
      },
    );
  });
}

function discoverMonitorProjects(configDir, home) {
  const relayCfg = readJsonSafe(join(configDir, "auto-relay.json"), null);
  const list = discoverProjects(relayCfg, home);
  const seen = new Set(list.map((p) => p.toLowerCase()));
  // Also include non-parked projects recorded in ~/.omnikit/cockpit/snapshot.json if present.
  const snap = readJsonSafe(join(home, ".omnikit", "cockpit", "snapshot.json"), null);
  for (const p of Array.isArray(snap?.projects) ? snap.projects : []) {
    const raw = typeof p?.path === "string" ? p.path.trim() : "";
    if (!raw || p?.parked === true) continue;
    const key = raw.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      list.push(raw);
    }
  }
  return list;
}

export function createStallMonitor({
  configDir, home = homedir(), projects, silentThresholdMs = resolveSilentThresholdMs(),
  pollIntervalMs = DEFAULT_POLL_MS, getAccountLabel = () => "", isAccountExhausted = () => false,
  enabled = () => true, onStalls = () => {}, log = () => {}, t3Runner, nowFn = Date.now,
  since = nowFn(), schedule = setInterval, cancel = clearInterval, startupDelayMs = STARTUP_DELAY_MS,
} = {}) {
  const launcher = t3Runner ? null : resolveT3Launcher(home);
  const runT3 = t3Runner || ((args) => runT3Json(args, { launcher }));
  const views = new Map(), details = new Map();
  let timer, startupTimer, scanning = false;

  // Merge only into the panel response. Quota scheduling still consumes the original snapshot.
  function decorate(view) {
    const live = new Map([...views.values()].flatMap(rows => [...rows]));
    const rows = new Map(live);
    const attention = [], running = [];
    for (const item of [...view.attention, ...view.running]) {
      const current = rows.get(item.thread_id);
      if (!current) {
        if (!live.has(item.thread_id) || item.kind === "harvestable") {
          (item.kind === "running" ? running : attention).push(item);
        }
        continue;
      }
      rows.delete(item.thread_id);
      const merged = { ...item, ...current, project_name: item.project_name || current.project_name,
        open_url: item.open_url || current.open_url, is_mainline: item.is_mainline || current.is_mainline };
      (current.kind === "running" ? running : attention).push(merged);
    }
    for (const row of rows.values()) {
      if (row) (row.kind === "running" ? running : attention).push(row);
    }
    return { ...view, present: view.present || !!(attention.length || running.length), attention, running };
  }

  async function inspect(th, cache, nextDetails) {
    const key = digest([th.threadId, th.latestRunId, th.providerInstanceId, th.status, th.updatedAt]);
    const terminal = FAILED_STATUSES.has(th.status) || th.status === "completed";
    if (waiting(th)) {
      if (questions(th).length) return th;
    } else if (!terminal || quota(th) || Date.parse(th.updatedAt) < since) return th;
    // Cache only immutable terminal metadata. A waiting run can change question without changing run.
    let fields = !waiting(th) && cache?.get(key);
    if (!fields) {
      const data = await runT3(["thread", "show", "--messages", "0", "--json", th.threadId]);
      const row = data?.thread;
      if (!row || (row.threadId && row.threadId !== th.threadId) ||
          (row.latestRunId && th.latestRunId && row.latestRunId !== th.latestRunId) ||
          (row.providerInstanceId && th.providerInstanceId && row.providerInstanceId !== th.providerInstanceId) ||
          (row.status && row.status !== th.status)) throw new Error("stale thread list");
      if (waiting(th)) return { ...th, ...row, pendingRequests: data.pendingRequests ?? row.pendingRequests ?? th.pendingRequests };
      fields = { lastErrorClass: row.lastErrorClass ?? th.lastErrorClass, lastErrorCode: row.lastErrorCode ?? th.lastErrorCode,
        usageLimitResetAt: row.usageLimitResetAt };
    }
    nextDetails.set(key, fields);
    return { ...th, ...fields };
  }

  async function scanProject(project, list, children) {
    const now = nowFn(), next = new Map(), nextDetails = new Map(), stalls = [];
    for (const item of list) {
      const id = item?.threadId;
      if (!id) continue;
      if (item.archived || item.settled || item.snoozed) { next.set(id, null); continue; }
      const th = await inspect(item, details.get(project), nextDetails);
      const updated = Date.parse(th.updatedAt);
      const age = Math.max(0, now - updated);
      const account = th.providerInstanceId;
      const alias = account && getAccountLabel(account);
      const reason = classify(th, age, account && isAccountExhausted(account), silentThresholdMs, children.has(id));
      next.set(id, reason || ACTIVE_RUNNING_STATUSES.has(th.status) ? {
        thread_id: id, project_id: th.projectId || "", project_name: th.projectName || basename(project),
        title: th.title || "", is_mainline: !!th.isMainline, open_url: th.link || th.openUrl || null,
        kind: reason ? "needs_me" : "running", status_tag: "", reason: REASON_LABELS[reason] || "",
        stall_reason: reason, updated_at: th.updatedAt, provider_instance_id: alias || account || th.model || "",
        model: th.model || "",
      } : null);
      const eventTime = updated + (reason === "silent_timeout" ? silentThresholdMs : 0);
      if (!reason || !(eventTime >= since)) continue;
      const run = th.latestRunId ?? th.activeRunId ?? th.runCount;
      const nonce = digest([id, run, account, waiting(th) ? questions(th) : []]);
      stalls.push(notice(project, alias, reason, age, nonce));
    }
    if (enabled()) await onStalls(stalls);
    views.set(project, next);
    details.set(project, nextDetails);
  }

  async function scanOnce() {
    if (scanning) return;
    scanning = true;
    try {
      const paths = projects ?? discoverMonitorProjects(configDir, home);
      const lists = new Map(), children = new Set();
      for (let i = 0; i < paths.length; i += 4) {
        await Promise.all(paths.slice(i, i + 4).map(async project => {
          try {
            const list = await runT3(["thread", "list", "--project", project, "--json"]);
            if (!Array.isArray(list)) throw new Error("missing list");
            for (const th of list) if (ACTIVE_RUNNING_STATUSES.has(th.status)) children.add(th.parentThreadId);
            lists.set(project, list);
          } catch { log("stall-monitor list unavailable"); }
        }));
      }
      for (const [project, list] of lists) {
        try { await scanProject(project, list, children); }
        catch { log("stall-monitor scan unavailable"); }
      }
      for (const project of views.keys()) {
        if (!paths.includes(project)) { views.delete(project); details.delete(project); }
      }
    } finally {
      scanning = false;
    }
  }

  function start() {
    if (timer) return;
    timer = schedule(() => {
      void scanOnce().catch((err) => log(`stall-monitor tick error: ${err?.message || err}`));
    }, pollIntervalMs);
    if (typeof timer?.unref === "function") timer.unref();
    startupTimer = setTimeout(() => {
      startupTimer = null;
      void scanOnce().catch((err) => log(`stall-monitor startup scan error: ${err?.message || err}`));
    }, startupDelayMs);
    if (typeof startupTimer?.unref === "function") startupTimer.unref();
    log(`stall-monitor started (poll=${pollIntervalMs}ms, silent=${Math.round(silentThresholdMs / 60_000)}m)`);
  }

  function stop() {
    if (timer) {
      cancel(timer);
      timer = null;
    }
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  }

  return { scanOnce, start, stop, decorate };
}
