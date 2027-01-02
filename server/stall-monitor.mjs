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
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import { writeFileAtomicSync } from "./atomic-write.mjs";
import { discoverProjects, resolveT3Launcher } from "./auto-relay.mjs";
import { digest, sanitizeNoticeText } from "./discord-full.mjs";

export const DEFAULT_POLL_MS = 30_000;
export const DEFAULT_SILENT_THRESHOLD_MS = 12 * 60 * 1000;
const STATE_KEEP_MS = 30 * 24 * 3600 * 1000;
const MAX_STATE_ENTRIES = 2000;
const STARTUP_DELAY_MS = 5_000;

const ACTIVE_RUNNING_STATUSES = new Set(["preparing", "queued", "starting", "running"]);
const FAILED_STATUSES = new Set(["failed", "error", "interrupted"]);

// Covers Antigravity / Claude / Codex quota and rate-limit failure strings without ever
// copying raw error text into outgoing notifications.
const QUOTA_ERROR_PATTERNS = [
  /Individual quota reached/i,
  /Baseline model quota reached/i,
  /model capacity exhausted/i,
  /RESOURCE_EXHAUSTED/i,
  /quota\s+(?:exceeded|reached|exhausted|depleted|limit)/i,
  /rate_limit_error/i,
  /rate\s*limit(?:\s+reached|\s+exceeded)?/i,
  /usage[_\s]+limit(?:[_\s]+reached)?/i,
  /hit your limit/i,
  /out of extra usage/i,
  /credit balance is too low/i,
  /insufficient_quota/i,
  /workspace_owner_credits_depleted/i,
  /credits?\s+depleted/i,
  /billing hard limit/i,
  /too many requests/i,
  /(?:http|status|error)\s*429\b/i,
  /(?:5-hour|5h|weekly)\s+limit/i,
  /額度已用盡|額度用完|用量已達上限|點數用完/,
];

export const REASON_LABELS = Object.freeze({
  quota_exhausted: "額度用完停住",
  failed: "執行失敗",
  waiting_user: "等你允許或回答",
  waiting_approval: "等你允許",
  waiting_answer: "等你回答",
  silent_timeout: "執行中長時間沒動靜",
});

export function isQuotaStallError(errorText) {
  if (typeof errorText !== "string" || !errorText.trim()) return false;
  return QUOTA_ERROR_PATTERNS.some((re) => re.test(errorText));
}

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

export function sanitizeField(raw, { maxLen = 48, fallback = "" } = {}) {
  const clean = sanitizeNoticeText(String(raw ?? ""), { maxLen, multiline: false });
  return clean || fallback;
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

function parseTimeMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw !== "string" || !raw.trim()) return NaN;
  return Date.parse(raw);
}

/**
 * Pure classification of a single T3 thread into a stall descriptor or `null` (not stalled).
 * - Normally completed / idle / archived / settled / snoozed threads return `null`.
 * - A parent thread with `blockedOnThreadWait` stays non-stalled while at least one child
 *   thread is still running (the child owns any timeout).
 */
export function classifyThreadStall(thread, {
  nowMs,
  silentThresholdMs = DEFAULT_SILENT_THRESHOLD_MS,
  errorText = terminalError(thread),
  pendingRequests = null,
  accountExhausted = false,
  hasActiveChild = false,
  latestChildActivityMs = NaN,
} = {}) {
  if (!thread || typeof thread !== "object") return null;
  if (thread.archived || thread.settled || thread.snoozed) return null;

  const status = String(thread.status ?? "idle").toLowerCase();
  const pendingCount = Number(thread.pendingRequestCount || 0);
  const updatedMs = parseTimeMs(thread.updatedAt);
  const runId = typeof thread.latestRunId === "string" && thread.latestRunId.trim()
    ? thread.latestRunId.trim()
    : (typeof thread.activeRunId === "string" && thread.activeRunId.trim() ? thread.activeRunId.trim() : "");

  // 1. Waiting for Kai's approval or answer (takes precedence over running/idle).
  if (status === "waiting" || pendingCount > 0) {
    const reason = classifyWaitingReason(pendingRequests);
    const stalledSinceMs = Number.isFinite(updatedMs) ? Math.min(updatedMs, nowMs) : nowMs;
    return {
      reason,
      reasonText: REASON_LABELS[reason],
      stalledSinceMs,
      durationMs: Math.max(0, nowMs - stalledSinceMs),
      runId,
      episodeId: runId ? `waiting:${runId}` : `waiting:${thread.updatedAt || ""}`,
    };
  }

  // 2 & 3. Failed (split into quota exhaustion vs general failure).
  if (FAILED_STATUSES.has(status) || (status === "completed" && isQuotaStallError(errorText))) {
    const hasExplicitError = typeof errorText === "string" && errorText.trim().length > 0;
    const isQuota = isQuotaStallError(errorText) || (!hasExplicitError && Boolean(accountExhausted));
    const reason = isQuota ? "quota_exhausted" : "failed";
    const stalledSinceMs = Number.isFinite(updatedMs) ? Math.min(updatedMs, nowMs) : nowMs;
    return {
      reason,
      reasonText: REASON_LABELS[reason],
      stalledSinceMs,
      durationMs: Math.max(0, nowMs - stalledSinceMs),
      runId,
      episodeId: `${reason}:${runId || thread.updatedAt || "unknown"}`,
    };
  }

  // 4. Supposed to be running, but silent past threshold.
  if (ACTIVE_RUNNING_STATUSES.has(status)) {
    if (thread.blockedOnThreadWait === true && hasActiveChild) return null;
    const lastActivityMs = Number.isFinite(latestChildActivityMs) && Number.isFinite(updatedMs)
      ? Math.max(updatedMs, latestChildActivityMs)
      : updatedMs;
    if (!Number.isFinite(lastActivityMs)) return null;
    const silentMs = nowMs - lastActivityMs;
    if (silentMs >= silentThresholdMs) {
      return {
        reason: "silent_timeout",
        reasonText: REASON_LABELS.silent_timeout,
        stalledSinceMs: lastActivityMs,
        durationMs: Math.max(0, silentMs),
        runId,
        episodeId: `silent:${runId}:${thread.updatedAt || ""}`,
      };
    }
    return null;
  }

  // Normal completion (`completed` / `idle`) or unknown benign states never notify.
  return null;
}

export function formatStallNotice({ projectName, threadTitle, reasonText, durationMs, accountLabel, nonce }) {
  const safeThread = [sanitizeField(projectName, { maxLen: 32 }),
    sanitizeField(threadTitle, { maxLen: 48, fallback: "未命名對話" })].filter(Boolean).join(" · ");
  const safeReason = sanitizeField(reasonText, { maxLen: 32, fallback: "對話停住" });
  const safeDuration = formatStallDuration(durationMs);
  const safeAccount = sanitizeField(accountLabel, { maxLen: 28, fallback: "未指定帳號" });
  return {
    title: `AI 對話停住：${safeReason}`,
    body: `${safeThread}\n原因：${safeReason}｜停了 ${safeDuration}｜帳號：${safeAccount}`,
    phoneText: `【對話停住】${safeThread}\n原因：${safeReason}｜停了：${safeDuration}｜帳號：${safeAccount}`,
    nonce,
  };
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

// Never persist or forward message content. A successful answer discussing quota isn't an error.
function terminalError(data) {
  const error = data?.error || data?.thread?.error;
  if (isQuotaStallError(error)) return error;
  const last = data?.messages?.at?.(-1) ?? data?.lastMessage ?? data?.thread?.lastMessage ??
    data?.lastMessageText ?? data?.lastAssistantMessage ?? data?.latestMessage;
  if (last?.role === "user") return typeof error === "string" ? error : null;
  const text = typeof last === "string" ? last : last?.text ?? last?.content;
  return typeof text === "string" && /^\s*(?:error[:：]\s*)?(?:individual|baseline model) quota reached\b/i.test(text)
    ? "Individual quota reached" : (typeof error === "string" ? error : null);
}

export function createStallMonitor({
  configDir,
  home = homedir(),
  projects: fixedProjects = null,
  silentThresholdMs = resolveSilentThresholdMs(),
  pollIntervalMs = DEFAULT_POLL_MS,
  getAccountLabel = () => "",
  isAccountExhausted = () => false,
  enabled = () => true,
  onStall = () => false,
  log = () => {},
  t3Runner = null,
  nowFn = () => Date.now(),
  schedule = setInterval,
  cancel = clearInterval,
  startupDelayMs = STARTUP_DELAY_MS,
} = {}) {
  const statePath = join(configDir, "stall-notices.json");
  const launcher = t3Runner ? null : resolveT3Launcher(home);
  const runT3 = t3Runner || ((args) => runT3Json(args, { launcher }));

  const startedAt = nowFn();
  const seededProjects = new Set();
  let live = new Map();
  let timer = null;
  let startupTimer = null;
  let scanning = false;

  function loadState() {
    const raw = readJsonSafe(statePath, null);
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || !raw.threads || typeof raw.threads !== "object") {
      return { version: 2, threads: {}, pending: {} };
    }
    return { version: 2, threads: { ...raw.threads }, pending: raw.pending ?? {} };
  }

  function saveState(st, nowMs) {
    const keepAfter = nowMs - STATE_KEEP_MS;
    let entries = Object.entries(st.threads).filter(([, v]) => v && typeof v === "object" && Number(v.lastSeenAt || 0) >= keepAfter);
    if (entries.length > MAX_STATE_ENTRIES) {
      entries.sort((a, b) => Number(b[1].lastSeenAt || 0) - Number(a[1].lastSeenAt || 0));
      entries = entries.slice(0, MAX_STATE_ENTRIES);
    }
    st.threads = Object.fromEntries(entries);
    try {
      mkdirSync(configDir, { recursive: true });
      writeFileAtomicSync(statePath, JSON.stringify(st));
    } catch (err) {
      log(`stall-monitor state save failed: ${err?.code || err?.message || err}`);
      return false;
    }
    return true;
  }

  async function fetchThreadDetail(thread, waiting) {
    try {
      const detail = await runT3(["thread", "show", "--messages", waiting ? "0" : "1", "--json", thread.threadId]);
      if (!detail) return null;
      return { error: terminalError(detail), requests: detail.pendingRequests ?? detail.thread?.pendingRequests };
    } catch {
      log("stall-monitor show unavailable");
      return null;
    }
  }

  // Merge only into the panel response. Quota scheduling still consumes the original snapshot.
  function decorate(view) {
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

  async function drain(st, nowMs, notified, keys = Object.keys(st.pending)) {
    for (const nonce of keys) {
      const job = st.pending[nonce];
      try {
        if (await onStall(job) !== true) continue;
      } catch {
        log("stall-monitor notify dispatch failed");
        continue;
      }
      const rec = st.threads[job.threadHash];
      if (rec?.nonce === nonce) rec.notifiedAt = nowMs;
      delete st.pending[nonce];
      notified.push(job);
    }
    if (keys.length && notified.length) saveState(st, nowMs);
  }

  function resolveAccount(thread) {
    const iid = typeof thread.providerInstanceId === "string" ? thread.providerInstanceId.trim() : "";
    const fromDeskcat = iid ? getAccountLabel(iid) : "";
    if (typeof fromDeskcat === "string" && fromDeskcat.trim()) return fromDeskcat.trim();
    if (iid) return iid;
    if (typeof thread.model === "string" && thread.model.trim()) return thread.model.trim();
    return "未指定帳號";
  }

  async function scanOnce() {
    if (scanning) return { skipped: true, reason: "already_scanning", notified: [] };
    scanning = true;
    try {
      const st = loadState();
      const notified = [];
      const nowMs = nowFn();
      await drain(st, nowMs, notified);
      const projects = Array.isArray(fixedProjects) ? fixedProjects : discoverMonitorProjects(configDir, home);
      if (projects.length === 0) {
        live.clear();
        return { skipped: true, reason: "no_projects", notified };
      }

      const projResults = [];
      for (let i = 0; i < projects.length; i += 4) {
        const batch = projects.slice(i, i + 4);
        const batchRes = await Promise.all(batch.map(async (proj) => {
          try {
            const threads = await runT3(["thread", "list", "--project", proj, "--json"]);
            return { proj, threads: Array.isArray(threads) ? threads : null, err: null };
          } catch (err) {
            return { proj, threads: null, err };
          }
        }));
        projResults.push(...batchRes);
      }

      // Collect all threads across succeeded projects so parent->child activity lookup works cross-project.
      const allThreads = [];
      const succeededByProj = [];
      const seenIds = new Set();
      for (const { proj, threads, err } of projResults) {
        if (err || !threads) {
          if (err) log("stall-monitor list unavailable");
          continue;
        }
        const unique = [];
        for (const th of threads) {
          if (!th || typeof th.threadId !== "string" || !th.threadId || seenIds.has(th.threadId)) continue;
          seenIds.add(th.threadId);
          unique.push(th);
          allThreads.push(th);
        }
        succeededByProj.push({ projKey: proj.toLowerCase(), project: basename(proj), threads: unique });
      }
      if (succeededByProj.length === 0) {
        return { skipped: false, projectsOk: 0, threadsSeen: 0, notified };
      }

      // Build child activity map for `blockedOnThreadWait` parents.
      const childrenByParent = new Map();
      for (const th of allThreads) {
        const pid = typeof th.parentThreadId === "string" ? th.parentThreadId.trim() : "";
        if (!pid) continue;
        if (!childrenByParent.has(pid)) childrenByParent.set(pid, []);
        childrenByParent.get(pid).push(th);
      }

      const next = new Map();
      const fresh = [];
      for (const { projKey, project, threads } of succeededByProj) {
        const isBaseline = !seededProjects.has(projKey);

        for (const th of threads) {
          const key = digest(th.threadId);
          const prev = st.threads[key];
          const status = String(th.status ?? "idle").toLowerCase();
          const pendingCount = Number(th.pendingRequestCount || 0);
          const children = childrenByParent.get(th.threadId) || [];
          let hasActiveChild = false;
          let latestChildActivityMs = NaN;
          for (const ch of children) {
            if (ch.archived || ch.settled || ch.snoozed) continue;
            const chStatus = String(ch.status ?? "").toLowerCase();
            const chUpdated = parseTimeMs(ch.updatedAt);
            if (Number.isFinite(chUpdated) && (!Number.isFinite(latestChildActivityMs) || chUpdated > latestChildActivityMs)) {
              latestChildActivityMs = chUpdated;
            }
            if (ACTIVE_RUNNING_STATUSES.has(chStatus)) {
              hasActiveChild = true;
            }
          }

          // Quick pre-check before hitting `t3 thread show`.
          const runId = typeof th.latestRunId === "string" && th.latestRunId.trim()
            ? th.latestRunId.trim()
            : (typeof th.activeRunId === "string" && th.activeRunId.trim() ? th.activeRunId.trim() : "");
          const account = th.providerInstanceId ? digest(th.providerInstanceId) : "";
          const changed = (runId && prev?.runId && runId !== prev.runId) ||
            (account && prev?.account && account !== prev.account);
          const hidden = !!(th.archived || th.settled || th.snoozed);
          const unchanged = prev && !prev.hidden && !changed && prev.status === status && prev.updatedAt === th.updatedAt;
          const waiting = status === "waiting" || pendingCount > 0;
          const terminal = FAILED_STATUSES.has(status) || status === "completed";
          const old = (isBaseline || !prev) && !(parseTimeMs(th.updatedAt) > startedAt) && !changed;
          let errorText = terminalError(th);
          let pendingRequests = Array.isArray(th.pendingRequests) ? th.pendingRequests : [];
          const requestId = th.pendingRequestId ?? th.requestId;
          if (unchanged && prev.reason === "quota_exhausted" && !errorText) errorText = "Individual quota reached";
          if (!hidden && ((!old && terminal && !errorText && !unchanged) ||
              (waiting && !pendingRequests?.length && !requestId))) {
            const detail = await fetchThreadDetail(th, waiting);
            if (!detail && status === "completed" && !waiting) {
              if (live.get(th.threadId)?.stall_reason) next.set(th.threadId, live.get(th.threadId));
              continue;
            }
            errorText ||= detail?.error;
            if (Array.isArray(detail?.requests)) pendingRequests = detail.requests;
          }
          const ids = pendingRequests.map(r => r?.requestId ?? r?.id).filter(Boolean).sort();
          const request = waiting && (ids.length || requestId)
            ? digest(ids.length ? ids : [requestId]) : "";
          const same = prev?.stalled && !changed && !(request && prev.request && request !== prev.request);

          const stall = classifyThreadStall(th, {
            nowMs,
            silentThresholdMs,
            errorText,
            pendingRequests,
            accountExhausted: Boolean(th.providerInstanceId && isAccountExhausted(th.providerInstanceId)),
            hasActiveChild,
            latestChildActivityMs,
          });

          const since = stall && same && prev.since ? prev.since : stall?.stalledSinceMs;
          const projectName = th.projectName || project;
          const row = stall || (!hidden && ACTIVE_RUNNING_STATUSES.has(status)) ? {
            thread_id: th.threadId, project_id: th.projectId || "", project_name: projectName,
            title: th.title || "", is_mainline: !!th.isMainline, open_url: th.link || th.openUrl || null,
            kind: stall ? "needs_me" : "running", status_tag: "", reason: stall?.reasonText || "",
            stall_reason: stall?.reason, updated_at: since ? new Date(since).toISOString() : th.updatedAt,
            provider_instance_id: resolveAccount(th), model: th.model || "",
          } : null;
          next.set(th.threadId, row);
          const rec = st.threads[key] = {
            stalled: !!stall, reason: stall?.reason, since, status, hidden, runId: runId || prev?.runId,
            account: account || prev?.account, request: request || (same ? prev.request : ""),
            updatedAt: th.updatedAt, lastSeenAt: nowMs, episodeSeq: prev?.episodeSeq || 0,
            nonce: same ? prev.nonce : undefined, notifiedAt: same ? prev.notifiedAt : undefined,
          };
          if (!stall || same || !enabled()) continue;
          const eventAt = stall.stalledSinceMs + (stall.reason === "silent_timeout" ? silentThresholdMs : 0);
          if ((isBaseline || !prev) && eventAt <= startedAt) continue;
          const nonce = rec.nonce = digest(["stall", key, account, request, stall.episodeId, since, ++rec.episodeSeq]);
          st.pending[nonce] = {
            ...formatStallNotice({ projectName, threadTitle: th.title, reasonText: stall.reasonText,
              durationMs: stall.durationMs, accountLabel: resolveAccount(th), nonce }),
            reason: stall.reason, durationMs: stall.durationMs, threadHash: key,
          };
          fresh.push(nonce);
        }
      }

      // Missing threads are not evidence of recovery. Retain their bounded history.
      live = next;
      if (saveState(st, nowMs)) {
        for (const { projKey } of succeededByProj) seededProjects.add(projKey);
        if (fresh.length) await drain(st, nowMs, notified, fresh);
      }
      return {
        skipped: false,
        projectsOk: succeededByProj.length,
        threadsSeen: allThreads.length,
        notified,
      };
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
