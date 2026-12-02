import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const QUOTA_ERROR_RE = /Individual quota reached|Baseline model quota reached/i;
const RELAY_PREFIX = "[OmniKit 額度接力]";
const WEEKLY_IMMINENT_SECS = 48 * 3600;
const DEFAULT_POLL_MS = 20_000;
const DEFAULT_MAX_FAILURE_AGE_MS = 15 * 60 * 1000;
const DEFAULT_RESERVE_MS = 90_000;
const MAX_STATE_EVENTS = 250;
const MAX_RECENT_EVENTS = 25;

export function isAllowedWebhookUrl(raw) {
  if (typeof raw !== "string" || !raw.trim()) return false;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return false;
  }
  if (u.protocol === "https:" && u.hostname === "relay.t3.codes" && u.pathname.startsWith("/v1/hooks/")) {
    return true;
  }
  if (u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost")) {
    return true;
  }
  return false;
}

export function isQuotaExhaustedError(errorText) {
  return typeof errorText === "string" && QUOTA_ERROR_RE.test(errorText);
}

export function hasRelaySinceLastUserTurn(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return false;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const text = typeof m.text === "string" ? m.text.trim() : "";
    if (text.startsWith(RELAY_PREFIX)) return true;
    return false;
  }
  return false;
}

export function extractAntigravityGeminiMetrics(account, nowSec = Math.floor(Date.now() / 1000)) {
  if (!account || typeof account !== "object") return null;
  if (account.provider !== "antigravity" || account.sourceKind !== "t3") return null;
  const iid = account.bindings?.t3InstanceId;
  if (typeof iid !== "string" || !iid) return null;
  if (account.status !== "ok" || account.usable !== true || account.stale === true) return null;
  const ageSeconds = typeof account.ageSeconds === "number" ? account.ageSeconds : null;
  if (ageSeconds !== null && ageSeconds > 7200) return null;

  const windows = Array.isArray(account.windows) ? account.windows : [];
  const w5 = windows.find((w) => w && w.family === "gemini" && w.span === "5h");
  const wWk = windows.find((w) => w && w.family === "gemini" && w.span === "weekly");
  const f5 = typeof w5?.remainingPercent === "number" ? w5.remainingPercent : null;
  const fWk = typeof wWk?.remainingPercent === "number" ? wWk.remainingPercent : null;
  if (f5 === null || fWk === null) return null;
  if (f5 <= 0 || fWk <= 0) return null;

  const eff = Math.min(f5, fWk);
  const weeklyResetAt = typeof wWk?.resetsAt === "number" && wWk.resetsAt > nowSec ? wWk.resetsAt : null;
  const weeklySoon = weeklyResetAt !== null && (weeklyResetAt - nowSec) <= WEEKLY_IMMINENT_SECS && eff >= 10;

  return {
    instanceId: iid,
    fiveHourPct: f5,
    weeklyPct: fWk,
    effectivePct: eff,
    weeklyResetAt,
    weeklySoon,
    ageSeconds,
  };
}

export function pickBestRelayTarget({
  accounts,
  allowedInstances,
  sourceInstanceId,
  busyInstances,
  nowSec = Math.floor(Date.now() / 1000),
}) {
  const allowed = new Set(Array.isArray(allowedInstances) ? allowedInstances : []);
  const busy = busyInstances instanceof Set ? busyInstances : new Set(busyInstances || []);
  const candidates = [];

  for (const acc of Array.isArray(accounts) ? accounts : []) {
    const m = extractAntigravityGeminiMetrics(acc, nowSec);
    if (!m) continue;
    if (allowed.size > 0 && !allowed.has(m.instanceId)) continue;
    if (m.instanceId === sourceInstanceId) continue;
    if (busy.has(m.instanceId)) continue;
    candidates.push(m);
  }
  if (candidates.length === 0) return null;

  const soon = candidates.filter((c) => c.weeklySoon);
  if (soon.length > 0) {
    soon.sort((a, b) =>
      (a.weeklyResetAt - b.weeklyResetAt)
      || (b.effectivePct - a.effectivePct)
      || (b.fiveHourPct - a.fiveHourPct)
      || a.instanceId.localeCompare(b.instanceId)
    );
    return soon[0];
  }

  const healthy = candidates.filter((c) => c.effectivePct >= 10);
  const pool = healthy.length > 0 ? healthy : candidates;
  pool.sort((a, b) =>
    (b.effectivePct - a.effectivePct)
    || (b.fiveHourPct - a.fiveHourPct)
    || (b.weeklyPct - a.weeklyPct)
    || a.instanceId.localeCompare(b.instanceId)
  );
  return pool[0];
}

export function resolveT3Launcher(home = homedir()) {
  const fromEnv = process.env.T3CODE_CLI_PATH;
  const cmdPath = fromEnv && existsSync(fromEnv)
    ? fromEnv
    : join(home, ".t3", "bin", "t3.cmd");

  if (process.platform === "win32" && existsSync(cmdPath)) {
    try {
      const content = readFileSync(cmdPath, "utf8");
      const m = content.match(/"([^"]+\.exe)"\s+"([^"]+bin\.mjs)"\s+%\*/i);
      if (m && existsSync(m[1])) {
        const entry = m[2];
        const asarIdx = entry.toLowerCase().indexOf(".asar");
        const entryCheck = asarIdx >= 0 ? entry.slice(0, asarIdx + 5) : entry;
        if (existsSync(entryCheck)) {
          return {
            exe: m[1],
            prefixArgs: [entry],
            env: {
              ...process.env,
              T3CODE_CLI_PATH: cmdPath,
              T3CODE_HOME: process.env.T3CODE_HOME || join(home, ".t3"),
              ELECTRON_RUN_AS_NODE: "1",
              T3CODE_DESKTOP_CLI_LAUNCHER: "1",
            },
          };
        }
      }
    } catch {
      // Fallback below
    }
  }
  return { exe: process.platform === "win32" ? "t3.cmd" : "t3", prefixArgs: [], env: { ...process.env } };
}

function runT3Json(args, { launcher, timeoutMs = 25_000 } = {}) {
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
      }
    );
  });
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!existsSync(filePath)) return fallback;
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  renameSync(tmp, filePath);
}

export function discoverProjects(config, home = homedir()) {
  const seen = new Set();
  const list = [];
  const add = (item) => {
    if (typeof item !== "string") return;
    const clean = item.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    list.push(clean);
  };

  for (const p of Array.isArray(config?.projects) ? config.projects : []) add(p);

  const cockpitCfg = readJsonSafe(join(home, ".omnikit", "cockpit", "config.json"), null);
  for (const p of Array.isArray(cockpitCfg?.projects) ? cockpitCfg.projects : []) {
    if (p && typeof p.path === "string" && p.parked !== true) add(p.path);
  }
  return list;
}

export function evaluateFailedCandidate(thread, { allowedInstances, excludeTitleKeywords, nowMs, maxFailureAgeMs, cutoffMs }) {
  if (!thread || typeof thread !== "object") return false;
  if (thread.status !== "failed") return false;
  if (thread.archived || thread.settled || thread.snoozed) return false;
  if (thread.parentThreadId) return false;
  if (Number(thread.pendingRequestCount || 0) > 0) return false;
  if (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0) return false;
  if (typeof thread.latestRunId !== "string" || !thread.latestRunId) return false;

  const iid = thread.providerInstanceId;
  if (typeof iid !== "string" || !iid) return false;
  const allowed = new Set(Array.isArray(allowedInstances) ? allowedInstances : []);
  if (allowed.size > 0 && !allowed.has(iid)) return false;

  const model = typeof thread.model === "string" ? thread.model : "";
  if (!model.startsWith("gemini-")) return false;

  const title = typeof thread.title === "string" ? thread.title : "";
  const keywords = Array.isArray(excludeTitleKeywords) ? excludeTitleKeywords : ["審查", "委派"];
  if (keywords.some((kw) => kw && title.includes(kw))) return false;

  const updatedMs = Date.parse(thread.updatedAt || "");
  if (!Number.isFinite(updatedMs)) return false;
  if (cutoffMs && updatedMs < cutoffMs) return false;
  if (nowMs - updatedMs > maxFailureAgeMs) return false;

  return true;
}

export function createAutoRelayMonitor({
  configDir,
  home = homedir(),
  getQuotaAccounts,
  log = () => {},
  t3Runner = null,
  fetchImpl = globalThis.fetch,
  nowFn = () => Date.now(),
} = {}) {
  const configPath = join(configDir, "auto-relay.json");
  const statePath = join(configDir, "auto-relay-state.json");
  const quotaPath = join(configDir, "quota_v1.json");
  const launcher = t3Runner ? null : resolveT3Launcher(home);
  const runT3 = t3Runner || ((args) => runT3Json(args, { launcher }));

  let timer = null;
  let scanning = false;
  const reservedTargets = new Map();
  let lastScanAt = null;
  let lastScanMs = null;
  let lastError = null;
  let lastProjectCount = 0;
  let lastProjectsOk = 0;
  let lastThreadsSeen = 0;

  function loadConfig() {
    const raw = readJsonSafe(configPath, null);
    if (!raw || typeof raw !== "object") return null;
    return raw;
  }

  function loadState() {
    const raw = readJsonSafe(statePath, null);
    if (!raw || typeof raw !== "object") return { dispatched: {}, recentEvents: [] };
    return {
      dispatched: raw.dispatched && typeof raw.dispatched === "object" ? raw.dispatched : {},
      recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
    };
  }

  function saveState(st) {
    const entries = Object.entries(st.dispatched || {});
    if (entries.length > MAX_STATE_EVENTS) {
      entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
      st.dispatched = Object.fromEntries(entries.slice(0, MAX_STATE_EVENTS));
    }
    if (Array.isArray(st.recentEvents) && st.recentEvents.length > MAX_RECENT_EVENTS) {
      st.recentEvents = st.recentEvents.slice(0, MAX_RECENT_EVENTS);
    }
    writeJsonAtomic(statePath, st);
  }

  function getAccounts() {
    if (typeof getQuotaAccounts === "function") {
      const accs = getQuotaAccounts();
      if (Array.isArray(accs) && accs.length > 0) return accs;
    }
    const doc = readJsonSafe(quotaPath, null);
    return Array.isArray(doc?.accounts) ? doc.accounts : [];
  }

  function pruneReservations(nowMs) {
    for (const [iid, exp] of reservedTargets.entries()) {
      if (exp <= nowMs) reservedTargets.delete(iid);
    }
  }

  async function scanOnce() {
    if (scanning) return { skipped: true, reason: "already_scanning" };
    scanning = true;
    const t0 = nowFn();
    try {
      const cfg = loadConfig();
      if (!cfg || cfg.enabled !== true) {
        return { skipped: true, reason: "disabled" };
      }
      if (!isAllowedWebhookUrl(cfg.webhookUrl)) {
        lastError = "invalid_or_missing_webhook_url";
        return { skipped: true, reason: lastError };
      }

      const projects = discoverProjects(cfg, home);
      lastProjectCount = projects.length;
      if (projects.length === 0) {
        return { skipped: true, reason: "no_projects" };
      }

      const nowMs = nowFn();
      const nowSec = Math.floor(nowMs / 1000);
      pruneReservations(nowMs);

      const busyInstances = new Set(reservedTargets.keys());
      const failedCandidates = [];
      const seenThreadIds = new Set();
      const maxFailureAgeMs = Number(cfg.maxFailureAgeMs) > 0 ? Number(cfg.maxFailureAgeMs) : DEFAULT_MAX_FAILURE_AGE_MS;
      const cutoffMs = cfg.cutoffAt ? Date.parse(cfg.cutoffAt) : 0;
      let projectsOk = 0;
      let listErrorFirst = null;

      const projResults = [];
      for (let i = 0; i < projects.length; i += 4) {
        const batch = projects.slice(i, i + 4);
        const batchRes = await Promise.all(batch.map(async (proj) => {
          try {
            return { proj, threads: await runT3(["thread", "list", "--project", proj, "--json"]), err: null };
          } catch (err) {
            return { proj, threads: null, err };
          }
        }));
        projResults.push(...batchRes);
      }

      for (const { proj, threads, err } of projResults) {
        if (err) {
          if (!listErrorFirst) listErrorFirst = `list(${proj}): ${err.message}`;
          log(`auto-relay list error (${proj}): ${err.message}`);
          continue;
        }
        if (!Array.isArray(threads)) continue;
        projectsOk += 1;
        for (const th of threads) {
          if (!th || typeof th.threadId !== "string" || seenThreadIds.has(th.threadId)) continue;
          seenThreadIds.add(th.threadId);
          if (ACTIVE_STATUSES.has(th.status) && typeof th.providerInstanceId === "string" && th.providerInstanceId) {
            busyInstances.add(th.providerInstanceId);
          }
          if (evaluateFailedCandidate(th, {
            allowedInstances: cfg.allowedInstances,
            excludeTitleKeywords: cfg.excludeTitleKeywords,
            nowMs,
            maxFailureAgeMs,
            cutoffMs: Number.isFinite(cutoffMs) ? cutoffMs : 0,
          })) {
            failedCandidates.push(th);
          }
        }
      }

      failedCandidates.sort((a, b) => Date.parse(b.updatedAt || 0) - Date.parse(a.updatedAt || 0));

      const st = loadState();
      const accounts = getAccounts();
      const dispatchedNow = [];
      let tickError = null;

      for (const cand of failedCandidates) {
        const eventId = `${cand.threadId}::${cand.latestRunId}`;
        if (st.dispatched[eventId]) continue;

        let detail;
        try {
          detail = await runT3(["thread", "show", "--messages", "6", "--json", cand.threadId]);
        } catch (err) {
          log(`auto-relay show error (${cand.threadId}): ${err.message}`);
          continue;
        }
        if (!detail || !detail.thread || detail.thread.status !== "failed") continue;
        if (detail.thread.latestRunId !== cand.latestRunId) continue;
        if (!isQuotaExhaustedError(detail.error)) continue;
        if (hasRelaySinceLastUserTurn(detail.messages)) continue;

        const target = pickBestRelayTarget({
          accounts,
          allowedInstances: cfg.allowedInstances,
          sourceInstanceId: cand.providerInstanceId,
          busyInstances,
          nowSec,
        });
        if (!target) {
          log(`auto-relay no available target for ${cand.threadId} (from ${cand.providerInstanceId})`);
          continue;
        }

        const quotaSummary = `target=${target.instanceId} (5h ${target.fiveHourPct}%, wk ${target.weeklyPct}%, eff ${target.effectivePct}%)`;
        const eventRecord = {
          at: new Date(nowMs).toISOString(),
          eventId,
          threadId: cand.threadId,
          projectId: cand.projectId,
          title: cand.title || "",
          failedRunId: cand.latestRunId,
          from: cand.providerInstanceId,
          to: target.instanceId,
          model: cand.model,
          quotaSummary,
          status: "dispatched",
        };
        const doorbellPayload = {
          action: "quota_relay",
          eventId,
          detectedAt: eventRecord.at,
        };

        try {
          st.recentEvents.unshift(eventRecord);
          saveState(st);
          const resp = await fetchImpl(cfg.webhookUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(doorbellPayload),
            signal: AbortSignal.timeout(15_000),
          });
          if (!resp.ok) {
            st.recentEvents.shift();
            saveState(st);
            const errBody = await resp.text().catch(() => "");
            throw new Error(`HTTP ${resp.status} ${errBody.slice(0, 160)}`);
          }
          st.dispatched[eventId] = nowMs;
          saveState(st);
          busyInstances.add(target.instanceId);
          reservedTargets.set(target.instanceId, nowMs + (Number(cfg.reserveTargetMs) || DEFAULT_RESERVE_MS));
          dispatchedNow.push(eventRecord);
          log(`auto-relay dispatched ${cand.threadId}: ${cand.providerInstanceId} -> ${target.instanceId} (${cand.model})`);
        } catch (err) {
          tickError = `webhook_post_failed: ${err.message}`;
          log(`auto-relay webhook error (${cand.threadId}): ${err.message}`);
        }
      }

      lastScanAt = new Date(nowMs).toISOString();
      lastScanMs = Math.max(0, nowFn() - t0);
      lastProjectsOk = projectsOk;
      lastThreadsSeen = seenThreadIds.size;
      lastError = tickError || (projectsOk === 0 ? listErrorFirst : null);
      return {
        skipped: false,
        projectsScanned: projects.length,
        projectsOk,
        threadsSeen: seenThreadIds.size,
        failedFound: failedCandidates.length,
        dispatched: dispatchedNow,
        error: lastError,
      };
    } catch (err) {
      lastError = err.message;
      log(`auto-relay fatal tick error: ${err.message}`);
      return { skipped: false, error: err.message };
    } finally {
      scanning = false;
    }
  }

  function getStatus() {
    const cfg = loadConfig();
    const st = loadState();
    return {
      enabled: Boolean(cfg?.enabled === true),
      configured: isAllowedWebhookUrl(cfg?.webhookUrl),
      pollIntervalMs: Number(cfg?.pollIntervalMs) >= 5000 ? Number(cfg.pollIntervalMs) : DEFAULT_POLL_MS,
      projectCount: lastProjectCount || (cfg ? discoverProjects(cfg, home).length : 0),
      lastProjectsOk,
      lastThreadsSeen,
      lastScanAt,
      lastScanMs,
      lastError,
      recentEvents: st.recentEvents.slice(0, 10),
    };
  }

  function setEnabled(enabled) {
    const cfg = loadConfig();
    if (!cfg) {
      throw Object.assign(new Error("auto-relay.json not configured"), { code: 400 });
    }
    const next = { ...cfg, enabled: Boolean(enabled) };
    writeJsonAtomic(configPath, next);
    log(`auto-relay toggled: enabled=${next.enabled}`);
    return getStatus();
  }

  function start() {
    if (timer) return;
    const cfg = loadConfig();
    const intervalMs = Number(cfg?.pollIntervalMs) >= 5000 ? Number(cfg.pollIntervalMs) : DEFAULT_POLL_MS;
    timer = setInterval(() => {
      void scanOnce();
    }, intervalMs);
    if (typeof timer.unref === "function") timer.unref();
    setTimeout(() => {
      void scanOnce();
    }, 3000);
    log(`auto-relay monitor started (interval=${intervalMs}ms, enabled=${Boolean(cfg?.enabled)})`);
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return { scanOnce, getStatus, setEnabled, start, stop };
}
