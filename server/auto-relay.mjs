import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { commitTmpSync } from "./atomic-write.mjs";
import { homedir } from "node:os";
import { join } from "node:path";

const ACTIVE_STATUSES = new Set(["preparing", "queued", "starting", "running", "waiting"]);
const QUOTA_ERROR_RE = /Individual quota reached|Baseline model quota reached/i;
const RELAY_PREFIX = "[OmniKit 額度接力]";
const WEEKLY_IMMINENT_SECS = 48 * 3600;
const DEFAULT_POLL_MS = 20_000;
const DEFAULT_MAX_FAILURE_AGE_MS = 15 * 60 * 1000;
const DEFAULT_RESERVE_MS = 90_000;
// How long an executor gets to switch the account before DeskCat checks the thread and,
// if nothing changed, rings the next executor in the chain.
const DEFAULT_VERIFY_AFTER_MS = 180_000;
const EARLY_CHECK_MS = 30_000;
// An executor whose last relay failed goes to the back of the chain for this long.
const DEFAULT_EXECUTOR_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_RECENT_EVENTS = 25;
// A failed run stays marked as handled this long, so it is never relayed twice.
const DEDUPE_KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX_DEDUPE_ENTRIES = 5000;
// fetch errors raised before any byte left this machine: the executor certainly never saw the doorbell.
const NEVER_CONNECTED_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

/**
 * Webhook URLs carry their hook's secret, and an executor's error page could echo one back.
 * Anything URL-like or hook-path-like is blanked before it reaches a log, the state file or the panel.
 */
export function redactSecrets(text) {
  return String(text ?? "")
    .replace(/\bhttps?:\/\/[^\s"'<>]+/gi, "[url]")
    .replace(/\/v1\/hooks\/[^\s"'<>]*/gi, "[hook]");
}

/**
 * The relay executors, in the order DeskCat tries them. Each one is a T3 webhook schedule
 * bound to its own thread; they should sit on different providers so one provider running
 * out of quota cannot stop the relay. A legacy single `webhookUrl` still works as one executor.
 * `threadId` is the executor's own T3 thread: DeskCat hands an event on to the next executor
 * only once that thread is idle, so without it an executor keeps its events until they time out.
 */
export function normalizeExecutors(cfg) {
  const out = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  const add = (raw, fallbackId, fallbackLabel) => {
    if (!raw || typeof raw !== "object") return;
    const url = typeof raw.webhookUrl === "string" ? raw.webhookUrl.trim() : "";
    if (!isAllowedWebhookUrl(url) || seenUrls.has(url)) return;
    let id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId;
    while (seenIds.has(id)) id = `${id}-2`;
    seenIds.add(id);
    seenUrls.add(url);
    out.push({
      id,
      label: typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : fallbackLabel,
      webhookUrl: url,
      threadId: typeof raw.threadId === "string" && raw.threadId.trim() ? raw.threadId.trim() : null,
    });
  };
  const list = Array.isArray(cfg?.executors) ? cfg.executors : [];
  list.forEach((ex, i) => add(ex, `executor-${i + 1}`, `Executor ${i + 1}`));
  if (typeof cfg?.webhookUrl === "string") add({ webhookUrl: cfg.webhookUrl }, "default", "Webhook");
  return out;
}

/**
 * Which executor to ring next for an event: one it has not tried yet, preferring executors
 * that have not failed within the cooldown, then the configured order.
 */
export const RELAY_QUEUE_FILE = "auto-relay-queue.json";
/** The auto/manual switch, kept apart from auto-relay.json so only the server ever writes it. */
export const SWITCH_FILE = "auto-relay-switch.json";

/**
 * What executors read: only the relays waiting to be carried out right now. DeskCat drops an
 * event from it once the relay is confirmed, overtaken or given up, so executors never have to
 * filter by time themselves (an executor once mis-read UTC timestamps as local time and saw nothing).
 * `executorId` names the one executor that owns the event; DeskCat writes it before ringing that
 * executor, so an executor whose turn has passed sees someone else's id and leaves the event alone.
 */
export function buildRelayQueue(events, nowMs) {
  const pending = (Array.isArray(events) ? events : [])
    .filter((e) => e && e.status === "dispatched" && e.threadId && e.failedRunId)
    .map((e) => ({
      eventId: e.eventId,
      threadId: e.threadId,
      failedRunId: e.failedRunId,
      from: e.from,
      to: e.to,
      model: e.model,
      quotaSummary: e.quotaSummary,
      executorId: e.executorId || null,
      attempt: Array.isArray(e.attempts) ? e.attempts.length : 0,
    }));
  return { updatedAt: new Date(nowMs).toISOString(), pending };
}

export function pickNextExecutor(executors, triedIds, health, nowMs, cooldownMs = DEFAULT_EXECUTOR_COOLDOWN_MS) {
  const tried = new Set(Array.isArray(triedIds) ? triedIds : []);
  const fresh = executors
    .map((ex, order) => ({ ex, order }))
    .filter(({ ex }) => !tried.has(ex.id));
  if (fresh.length === 0) return null;
  const coolingDown = (id) => {
    const h = health?.[id];
    return Boolean(h && Number(h.lastFailAt) > 0 && nowMs - Number(h.lastFailAt) < cooldownMs
      && !(Number(h.lastOkAt) > Number(h.lastFailAt)));
  };
  fresh.sort((a, b) => (Number(coolingDown(a.ex.id)) - Number(coolingDown(b.ex.id))) || (a.order - b.order));
  return fresh[0].ex;
}

/**
 * What became of a relay, read from the thread itself: `relayed` once a new run started on a
 * target account, `resolved` when something else moved the thread on (a person, another tool),
 * `switching` when an executor moved the thread to the target but has not resumed it yet, and
 * `pending` while the failed run is still the latest one on the exhausted account.
 */
export function classifyRelayOutcome(thread, event) {
  if (!thread || typeof thread !== "object") return "pending";
  if (thread.archived || thread.settled) return "resolved";
  const targets = new Set([event.to, ...(Array.isArray(event.triedTargets) ? event.triedTargets : [])].filter(Boolean));
  if (thread.latestRunId && thread.latestRunId !== event.failedRunId) {
    return targets.has(thread.providerInstanceId) ? "relayed" : "resolved";
  }
  if (thread.status !== "failed") return "resolved";
  // Same failed run, but no longer on the exhausted account: an executor is half-way, or a person took over.
  if (typeof event.from === "string" && typeof thread.providerInstanceId === "string" && thread.providerInstanceId !== event.from) {
    return targets.has(thread.providerInstanceId) ? "switching" : "resolved";
  }
  return "pending";
}

/**
 * Whether a thread may still be relayed at all, checked on every fresh read: nothing a person
 * paused, closed, branched off, renamed to a review or delegation, or is answering right now.
 */
export function stillRelayable(thread, { excludeTitleKeywords } = {}) {
  if (!thread || typeof thread !== "object") return false;
  if (thread.archived || thread.settled || thread.snoozed || thread.parentThreadId) return false;
  if (Number(thread.pendingRequestCount || 0) > 0) return false;
  if (Array.isArray(thread.pendingBackgroundTasks) && thread.pendingBackgroundTasks.length > 0) return false;
  const title = typeof thread.title === "string" ? thread.title : "";
  const keywords = Array.isArray(excludeTitleKeywords) ? excludeTitleKeywords : ["審查", "委派"];
  return !keywords.some((kw) => kw && title.includes(kw));
}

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
  commitTmpSync(tmp, filePath);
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
  const queuePath = join(configDir, RELAY_QUEUE_FILE);
  const quotaPath = join(configDir, "quota_v1.json");
  const launcher = t3Runner ? null : resolveT3Launcher(home);
  const runT3 = t3Runner || ((args) => runT3Json(args, { launcher }));

  // The auto/manual switch lives in its own file, written only by this server: a tool rewriting
  // auto-relay.json (the executor list) can never flip it back.
  const switchPath = join(configDir, SWITCH_FILE);

  let timer = null;
  let scanning = false;
  let lastScanAt = null;
  let lastScanMs = null;
  let lastError = null;
  let lastProjectCount = 0;
  let lastProjectsOk = 0;
  let lastThreadsSeen = 0;

  function loadConfig() {
    const raw = readJsonSafe(configPath, null);
    if (!raw || typeof raw !== "object") return null;
    const sw = readJsonSafe(switchPath, null);
    if (sw && typeof sw.enabled === "boolean") return { ...raw, enabled: sw.enabled, rev: Number(sw.rev) || 0 };
    return raw;
  }

  function loadState() {
    const raw = readJsonSafe(statePath, null);
    const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
    if (!isObj(raw)) return { dispatched: {}, recentEvents: [], executorHealth: {}, recentTargets: {} };
    return {
      dispatched: isObj(raw.dispatched) ? raw.dispatched : {},
      recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
      executorHealth: isObj(raw.executorHealth) ? raw.executorHealth : {},
      recentTargets: isObj(raw.recentTargets) ? raw.recentTargets : {},
    };
  }

  function markExecutor(st, executorId, ok, nowMs) {
    if (!executorId) return;
    const h = st.executorHealth[executorId] || { lastOkAt: 0, lastFailAt: 0, fails: 0 };
    if (ok) {
      h.lastOkAt = nowMs;
      h.fails = 0;
    } else {
      h.lastFailAt = nowMs;
      h.fails = Number(h.fails || 0) + 1;
    }
    st.executorHealth[executorId] = h;
  }

  const iso = (ms) => new Date(ms).toISOString();
  /** Milliseconds since an ISO time, read from the clock at the moment of asking. */
  const since = (when) => {
    const t = Date.parse(when || "");
    return Number.isFinite(t) ? nowFn() - t : Infinity;
  };

  function limits(cfg) {
    const verifyAfterMs = Number(cfg?.verifyAfterMs) >= 30_000 ? Number(cfg.verifyAfterMs) : DEFAULT_VERIFY_AFTER_MS;
    const maxFailureAgeMs = Number(cfg?.maxFailureAgeMs) > 0 ? Number(cfg.maxFailureAgeMs) : DEFAULT_MAX_FAILURE_AGE_MS;
    // However the thread reads, nothing stays in flight past this, counted from detection.
    const maxInFlightMs = Number(cfg?.maxInFlightMs) > 0 ? Number(cfg.maxInFlightMs) : maxFailureAgeMs + 2 * verifyAfterMs;
    const reserveMs = Number(cfg?.reserveTargetMs) > 0 ? Number(cfg.reserveTargetMs) : DEFAULT_RESERVE_MS;
    return { verifyAfterMs, maxFailureAgeMs, maxInFlightMs, reserveMs };
  }

  /** Read straight from the files, so a switch to manual stops the very next doorbell. */
  function isEnabledNow() {
    return loadConfig()?.enabled === true;
  }

  /**
   * An attempt saved for a doorbell that certainly never went out: its save failed, or the process
   * died before `postingAt` (written right before the POST) reached the disk. An attempt with
   * `postingAt` but no answer may have rung, so it is never rung again.
   */
  const neverRang = (a) => Boolean(a) && !a.postingAt && !a.sentAt && !a.error && !a.uncertain;

  /**
   * Ring one executor's doorbell. Only the action and event id leave this machine.
   * A refusal the executor certainly never acted on (an HTTP error status, or no connection at
   * all) is marked `definite`; a timeout or dropped connection may have reached it, so it is not.
   */
  async function ringExecutor(executor, eventRecord) {
    let resp;
    try {
      resp = await fetchImpl(executor.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          action: "quota_relay",
          eventId: eventRecord.eventId,
          detectedAt: eventRecord.at,
          attempt: Array.isArray(eventRecord.attempts) ? eventRecord.attempts.length : 1,
        }),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      const code = err?.cause?.code || err?.code || "";
      throw Object.assign(new Error(`${redactSecrets(err?.message)}${code ? ` (${code})` : ""}`), {
        definite: NEVER_CONNECTED_CODES.has(code),
      });
    }
    if (!resp.ok) {
      // The body is never kept: an error page can echo the hook URL back.
      throw Object.assign(new Error(`HTTP ${resp.status}`), { definite: true });
    }
  }

  /**
   * Ring executors down the chain until one takes the doorbell. The config is read again before
   * every doorbell (the switch and the executor list may have changed), and the event is saved
   * with that executor as its owner (and `proposal`, the new target of a hand-off, applied) before
   * its doorbell rings. Returns `{ taker }` (with `uncertain` when the answer was lost on the way
   * back), `{ taker: null }` once every executor refused, `{ expired: true }` past `notAfterMs`, or
   * `{ aborted: true }` when auto-relay is off; an aborted call leaves the event as it found it.
   */
  async function ringChain(st, eventRecord, cfg, notAfterMs, proposal = null) {
    const cooldownMs = Number(cfg.executorCooldownMs) > 0 ? Number(cfg.executorCooldownMs) : DEFAULT_EXECUTOR_COOLDOWN_MS;
    eventRecord.attempts = (eventRecord.attempts || []).filter((a) => !neverRang(a));
    const tried = eventRecord.attempts.map((a) => a.executorId);
    for (;;) {
      // Nothing from here to the POST yields: once the switch to manual has returned, no further doorbell rings.
      const live = loadConfig();
      if (live?.enabled !== true) return { taker: null, aborted: true };
      const next = pickNextExecutor(normalizeExecutors(live), tried, st.executorHealth, nowFn(), cooldownMs);
      if (!next) return { taker: null };
      if (Number.isFinite(notAfterMs) && nowFn() > notAfterMs) return { taker: null, expired: true };
      if (proposal) {
        Object.assign(eventRecord, proposal);
        proposal = null;
      }
      const attempt = { executorId: next.id, at: iso(nowFn()) };
      eventRecord.attempts = [...eventRecord.attempts, attempt];
      eventRecord.executorId = next.id;
      eventRecord.executorLabel = next.label;
      // The executor's time starts when its doorbell is sent.
      eventRecord.lastAttemptAt = attempt.at;
      saveState(st);
      attempt.postingAt = iso(nowFn());
      writeJsonAtomic(statePath, st);
      try {
        await ringExecutor(next, eventRecord);
        attempt.sentAt = iso(nowFn());
        return { taker: next };
      } catch (err) {
        attempt.error = redactSecrets(err?.message).slice(0, 160);
        if (!err?.definite) {
          // The doorbell may have rung: the executor keeps the event, and the in-flight check
          // decides later from the thread and the executor's own thread.
          attempt.uncertain = true;
          log(`auto-relay doorbell unconfirmed (${next.id}): ${attempt.error}`);
          return { taker: next, uncertain: true };
        }
        tried.push(next.id);
        markExecutor(st, next.id, false, nowFn());
        log(`auto-relay doorbell refused (${next.id}): ${attempt.error}`);
      }
    }
  }

  /**
   * Accounts no new relay may take: where relays in flight are headed (`except` keeps an event's
   * own target usable for its own hand-off) and where a relay just landed, until the thread list
   * catches up. All of it comes from the state file, so it holds across restarts and trimming.
   */
  function takenTargets(st, except = null) {
    const out = new Set();
    for (const e of st.recentEvents) {
      if (e && e !== except && e.status === "dispatched" && typeof e.to === "string" && e.to) out.add(e.to);
    }
    const now = nowFn();
    for (const [iid, until] of Object.entries(st.recentTargets || {})) {
      if (Number(until) > now) out.add(iid);
    }
    return out;
  }

  function holdTarget(st, cfg, instanceId) {
    if (typeof instanceId !== "string" || !instanceId) return;
    st.recentTargets = st.recentTargets || {};
    st.recentTargets[instanceId] = nowFn() + limits(cfg).reserveMs;
  }

  /**
   * Whether an executor is still at work: `true` while its own thread has a run going, `false`
   * once that thread is idle, `null` when it cannot be known (no thread configured or unreadable).
   */
  async function executorBusy(executor) {
    if (!executor?.threadId) return null;
    try {
      const d = await runT3(["thread", "show", "--messages", "0", "--json", executor.threadId]);
      const t = d?.thread;
      if (!t) return null;
      return ACTIVE_STATUSES.has(t.status) || Boolean(t.activeRunId);
    } catch (err) {
      log(`auto-relay executor check error (${executor.id}): ${err.message}`);
      return null;
    }
  }

  async function readThread(threadId) {
    try {
      const d = await runT3(["thread", "show", "--messages", "0", "--json", threadId]);
      return d?.thread || null;
    } catch (err) {
      log(`auto-relay verify error (${threadId}): ${err.message}`);
      return null;
    }
  }

  /** The thread's outcome for an event, with a thread that stopped qualifying left to people. */
  function outcomeOf(thread, ev, cfg) {
    if (!thread) return "unreadable";
    const o = classifyRelayOutcome(thread, ev);
    return o === "pending" && !stillRelayable(thread, cfg) ? "resolved" : o;
  }

  function giveUp(ev, reason) {
    ev.status = "needs_manual";
    ev.resolvedAt = iso(nowFn());
    ev.reason = reason;
    log(`auto-relay gave up on ${ev.threadId}: ${reason}`);
  }

  /** Past the in-flight limit, whatever the thread reads, a person takes over. Needs no T3 call. */
  function expireOverdue(st, cfg) {
    const { maxInFlightMs } = limits(cfg);
    let n = 0;
    for (const ev of st.recentEvents) {
      if (ev && ev.status === "dispatched" && since(ev.at) > maxInFlightMs) {
        giveUp(ev, "too_old");
        n += 1;
      }
    }
    return n;
  }

  /**
   * Check every relay still in flight. A relay moves on to the next executor only when the thread
   * still sits on the failed run on the exhausted account, its executor had its full time, that
   * executor's own thread is idle, and a second read of the thread, after that check, agrees.
   */
  async function verifyInFlight(st, cfg, accounts, listBusy) {
    const { verifyAfterMs, maxFailureAgeMs, maxInFlightMs } = limits(cfg);
    const changed = new Set();
    for (const ev of st.recentEvents) {
      if (!ev || ev.status !== "dispatched") continue;
      const detectedMs = Date.parse(ev.at || "");
      const notAfter = detectedMs + Math.min(maxFailureAgeMs, maxInFlightMs);

      // Saved for a doorbell that never went out: ring it now (the same executor may take it).
      const lastAttempt = (ev.attempts || []).at(-1);
      if (!lastAttempt || neverRang(lastAttempt)) {
        const r = await ringChain(st, ev, cfg, notAfter);
        if (r.taker) log(`auto-relay rang ${ev.threadId} again: ${r.taker.id}`);
        else if (!r.aborted) giveUp(ev, r.expired ? "too_old" : "executors_exhausted");
        changed.add(ev);
        continue;
      }

      // Give the executor a moment to start; a finished relay is confirmed on the next tick.
      if (since(ev.lastAttemptAt || ev.at) < EARLY_CHECK_MS) continue;

      let thread = await readThread(ev.threadId);
      let outcome = outcomeOf(thread, ev, cfg);
      if (outcome === "relayed") {
        ev.status = "relayed";
        ev.resolvedAt = iso(nowFn());
        ev.resolvedInstance = thread.providerInstanceId;
        holdTarget(st, cfg, ev.resolvedInstance);
        markExecutor(st, ev.executorId, true, nowFn());
        changed.add(ev);
        log(`auto-relay verified ${ev.threadId}: now on ${ev.resolvedInstance} via ${ev.executorId}`);
        continue;
      }
      if (outcome === "resolved") {
        ev.status = "resolved";
        ev.resolvedAt = iso(nowFn());
        ev.resolvedInstance = thread?.providerInstanceId || null;
        if (thread && ACTIVE_STATUSES.has(thread.status)) holdTarget(st, cfg, ev.resolvedInstance);
        changed.add(ev);
        continue;
      }
      // Times are read after every await: a slow read never stretches a limit.
      if (since(ev.at) > maxInFlightMs) {
        giveUp(ev, outcome === "switching" ? "switched_not_resumed" : outcome === "unreadable" ? "verify_failed" : "too_old");
        changed.add(ev);
        continue;
      }
      // Unreadable, or already moved to the target by an executor: never moved again.
      if (outcome !== "pending") continue;
      if (since(ev.lastAttemptAt || ev.at) < verifyAfterMs) continue;
      if (since(ev.at) > maxFailureAgeMs) {
        giveUp(ev, "too_old");
        changed.add(ev);
        continue;
      }
      // Never move the thread out from under an executor that may still be working on it.
      const owner = normalizeExecutors(loadConfig()).find((x) => x.id === ev.executorId);
      if ((await executorBusy(owner)) !== false) continue;
      // The owner may have finished while we asked: read the thread again before anyone else moves it.
      thread = await readThread(ev.threadId);
      outcome = outcomeOf(thread, ev, cfg);
      if (outcome !== "pending" || since(ev.at) > maxFailureAgeMs) continue; // settled on the next tick

      const target = pickBestRelayTarget({
        accounts,
        allowedInstances: cfg.allowedInstances,
        sourceInstanceId: ev.from,
        busyInstances: new Set([...listBusy, ...takenTargets(st, ev)]),
        nowSec: Math.floor(nowFn() / 1000),
      });
      if (!target) {
        markExecutor(st, ev.executorId, false, nowFn());
        giveUp(ev, "no_target");
        changed.add(ev);
        continue;
      }
      const prevOwner = ev.executorId;
      const proposal = {
        to: target.instanceId,
        quotaSummary: `target=${target.instanceId} (5h ${target.fiveHourPct}%, wk ${target.weeklyPct}%, eff ${target.effectivePct}%)`,
        triedTargets: ev.to && ev.to !== target.instanceId
          ? [...new Set([...(Array.isArray(ev.triedTargets) ? ev.triedTargets : []), ev.to])]
          : (Array.isArray(ev.triedTargets) ? ev.triedTargets : []),
      };
      const r = await ringChain(st, ev, cfg, notAfter, proposal);
      // Switched to manual meanwhile: nothing rang, nothing changed, and the relay waits as it was.
      if (r.aborted) continue;
      markExecutor(st, prevOwner, false, nowFn());
      changed.add(ev);
      if (r.taker) log(`auto-relay retry ${ev.threadId}: next executor ${r.taker.id} -> ${ev.to}`);
      else giveUp(ev, r.expired ? "too_old" : "executors_exhausted");
    }
    return [...changed];
  }

  /**
   * Rewrite the queue from the state: only relays in flight and within their limit, owned by an
   * executor still configured, and nothing at all in manual mode. Runs after every state save and
   * at the start and end of every scan, so a queue an interrupted save left behind heals in a tick.
   */
  function syncQueue(st) {
    const cfg = loadConfig();
    const ids = new Set(normalizeExecutors(cfg).map((x) => x.id));
    const { maxInFlightMs } = limits(cfg);
    const events = cfg?.enabled === true
      ? st.recentEvents.filter((e) => e && ids.has(e.executorId) && since(e.at) <= maxInFlightMs)
      : [];
    const next = buildRelayQueue(events, nowFn());
    const cur = readJsonSafe(queuePath, null);
    if (cur && JSON.stringify(cur.pending) === JSON.stringify(next.pending)) return;
    writeJsonAtomic(queuePath, next);
  }

  function saveState(st) {
    // A failed run stays marked as handled for a week, never just because others came after it.
    const keepAfter = nowFn() - DEDUPE_KEEP_MS;
    let entries = Object.entries(st.dispatched || {}).filter(([, ts]) => Number(ts) >= keepAfter);
    if (entries.length > MAX_DEDUPE_ENTRIES) {
      entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
      entries = entries.slice(0, MAX_DEDUPE_ENTRIES);
    }
    st.dispatched = Object.fromEntries(entries);
    const now = nowFn();
    st.recentTargets = Object.fromEntries(Object.entries(st.recentTargets || {}).filter(([, until]) => Number(until) > now));
    if (Array.isArray(st.recentEvents) && st.recentEvents.length > MAX_RECENT_EVENTS) {
      // Relays still in flight are never trimmed away; only finished ones make room.
      const inFlight = st.recentEvents.filter((e) => e && e.status === "dispatched").length;
      let room = Math.max(0, MAX_RECENT_EVENTS - inFlight);
      st.recentEvents = st.recentEvents.filter((e) => {
        if (e && e.status === "dispatched") return true;
        if (room > 0) {
          room -= 1;
          return true;
        }
        return false;
      });
    }
    // State first: executors only ever see what is already on disk. If the queue write then
    // fails, the scan stops before any doorbell, the next scan rebuilds the queue, and the
    // attempt that never rang is rung then.
    writeJsonAtomic(statePath, st);
    syncQueue(st);
  }

  function getAccounts() {
    if (typeof getQuotaAccounts === "function") {
      const accs = getQuotaAccounts();
      if (Array.isArray(accs) && accs.length > 0) return accs;
    }
    const doc = readJsonSafe(quotaPath, null);
    return Array.isArray(doc?.accounts) ? doc.accounts : [];
  }

  async function scanOnce() {
    if (scanning) return { skipped: true, reason: "already_scanning" };
    scanning = true;
    const t0 = nowFn();
    try {
      const cfg = loadConfig();
      // Every scan starts by healing the queue, also when it stops right below.
      syncQueue(loadState());
      if (!cfg || cfg.enabled !== true) {
        return { skipped: true, reason: "disabled" };
      }
      // A scan that stops before the in-flight check still enforces the in-flight limit: it needs no T3 call.
      const stopEarly = (reason) => {
        const st0 = loadState();
        if (expireOverdue(st0, cfg) > 0) saveState(st0);
        return { skipped: true, reason };
      };
      const executors = normalizeExecutors(cfg);
      if (executors.length === 0) {
        lastError = "invalid_or_missing_webhook_url";
        return stopEarly(lastError);
      }

      const projects = discoverProjects(cfg, home);
      lastProjectCount = projects.length;
      if (projects.length === 0) {
        return stopEarly("no_projects");
      }

      const nowMs = nowFn();
      const listBusy = new Set();
      const failedCandidates = [];
      const seenThreadIds = new Set();
      const { maxFailureAgeMs, maxInFlightMs } = limits(cfg);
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
            listBusy.add(th.providerInstanceId);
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

      // Relays already in flight first: confirm them, or hand them to the next executor.
      const verified = await verifyInFlight(st, cfg, accounts, listBusy);
      if (verified.length > 0) saveState(st);

      for (const cand of failedCandidates) {
        if (!isEnabledNow()) break;
        const eventId = `${cand.threadId}::${cand.latestRunId}`;
        if (st.dispatched[eventId] || st.recentEvents.some((e) => e && e.eventId === eventId)) continue;

        let detail;
        try {
          detail = await runT3(["thread", "show", "--messages", "6", "--json", cand.threadId]);
        } catch (err) {
          log(`auto-relay show error (${cand.threadId}): ${err.message}`);
          continue;
        }
        // The list can lag behind: everything that made the thread a candidate is checked again on the fresh read.
        const fresh = detail?.thread;
        if (!fresh || fresh.status !== "failed") continue;
        if (fresh.latestRunId !== cand.latestRunId) continue;
        if (!stillRelayable(fresh, cfg)) continue;
        if (fresh.providerInstanceId && fresh.providerInstanceId !== cand.providerInstanceId) continue;
        if (fresh.model && fresh.model !== cand.model) continue;
        if (!isQuotaExhaustedError(detail.error)) continue;
        if (hasRelaySinceLastUserTurn(detail.messages)) continue;
        const failedMs = Date.parse(fresh.updatedAt || cand.updatedAt || "");
        if (Number.isFinite(failedMs) && nowFn() - failedMs > maxFailureAgeMs) continue;

        const target = pickBestRelayTarget({
          accounts,
          allowedInstances: cfg.allowedInstances,
          sourceInstanceId: cand.providerInstanceId,
          busyInstances: new Set([...listBusy, ...takenTargets(st)]),
          nowSec: Math.floor(nowFn() / 1000),
        });
        if (!target) {
          log(`auto-relay no available target for ${cand.threadId} (from ${cand.providerInstanceId})`);
          continue;
        }

        const detectedMs = nowFn();
        const quotaSummary = `target=${target.instanceId} (5h ${target.fiveHourPct}%, wk ${target.weeklyPct}%, eff ${target.effectivePct}%)`;
        const eventRecord = {
          at: iso(detectedMs),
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
          attempts: [],
          lastAttemptAt: iso(detectedMs),
        };

        // Recorded as handled before any doorbell rings: a crash or restart after the POST can
        // never ring for the same failed run again; the in-flight check picks it up instead.
        st.dispatched[eventId] = detectedMs;
        st.recentEvents.unshift(eventRecord);
        const notAfter = Math.min((Number.isFinite(failedMs) ? failedMs : detectedMs) + maxFailureAgeMs, detectedMs + maxInFlightMs);
        const r = await ringChain(st, eventRecord, cfg, notAfter);
        if (r.aborted) {
          // Switched to manual before any executor took it: as if never seen, so auto mode picks
          // the run up again once switched back on.
          const idx = st.recentEvents.indexOf(eventRecord);
          if (idx >= 0) st.recentEvents.splice(idx, 1);
          delete st.dispatched[eventId];
          saveState(st);
          break;
        }
        if (!r.taker) {
          const lastErr = [...eventRecord.attempts].reverse().find((a) => a.error)?.error || "no executor accepted";
          giveUp(eventRecord, r.expired ? "too_old" : "doorbell_failed");
          saveState(st);
          if (!r.expired) {
            tickError = `webhook_post_failed: ${lastErr}`;
            log(`auto-relay webhook error (${cand.threadId}): ${lastErr}`);
          }
          continue;
        }
        saveState(st);
        dispatchedNow.push(eventRecord);
        log(`auto-relay dispatched ${cand.threadId}: ${cand.providerInstanceId} -> ${target.instanceId} (${cand.model}) via ${r.taker.id}`);
      }

      // Heal a queue an interrupted save left behind.
      syncQueue(st);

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
      lastError = redactSecrets(err?.message);
      log(`auto-relay fatal tick error: ${lastError}`);
      return { skipped: false, error: lastError };
    } finally {
      scanning = false;
    }
  }

  function getStatus() {
    const cfg = loadConfig();
    const st = loadState();
    const executors = normalizeExecutors(cfg);
    const nowMs = nowFn();
    const cooldownMs = Number(cfg?.executorCooldownMs) > 0 ? Number(cfg.executorCooldownMs) : DEFAULT_EXECUTOR_COOLDOWN_MS;
    return {
      enabled: Boolean(cfg?.enabled === true),
      configured: executors.length > 0,
      // Executors never expose their webhook URL: it carries the hook's secret.
      executors: executors.map((ex) => {
        const h = st.executorHealth[ex.id] || {};
        const lastOkAt = Number(h.lastOkAt) || 0;
        const lastFailAt = Number(h.lastFailAt) || 0;
        return {
          id: ex.id,
          label: ex.label,
          // Without its thread DeskCat cannot tell when the executor is done, so it never hands its events on.
          threadKnown: Boolean(ex.threadId),
          lastOkAt: lastOkAt ? new Date(lastOkAt).toISOString() : null,
          lastFailAt: lastFailAt ? new Date(lastFailAt).toISOString() : null,
          fails: Number(h.fails) || 0,
          coolingDown: lastFailAt > lastOkAt && nowMs - lastFailAt < cooldownMs,
        };
      }),
      inFlight: st.recentEvents.filter((e) => e && e.status === "dispatched").length,
      needsManual: st.recentEvents.filter((e) => e && e.status === "needs_manual"
        && nowMs - Date.parse(e.resolvedAt || e.at || "") < 2 * 3600 * 1000).length,
      pollIntervalMs: Number(cfg?.pollIntervalMs) >= 5000 ? Number(cfg.pollIntervalMs) : DEFAULT_POLL_MS,
      projectCount: lastProjectCount || (cfg ? discoverProjects(cfg, home).length : 0),
      lastProjectsOk,
      lastThreadsSeen,
      lastScanAt,
      lastScanMs,
      lastError: lastError ? redactSecrets(lastError) : null,
      // Bumped by every switch, so the panel can drop a poll answer older than its last switch.
      rev: Number(cfg?.rev) || 0,
      recentEvents: st.recentEvents.slice(0, 10).map((e) => (e && Array.isArray(e.attempts)
        ? { ...e, attempts: e.attempts.map((a) => (a && a.error ? { ...a, error: redactSecrets(a.error) } : a)) }
        : e)),
    };
  }

  function setEnabled(enabled) {
    const cfg = loadConfig();
    if (!cfg) {
      throw Object.assign(new Error("auto-relay.json not configured"), { code: 400 });
    }
    const next = { enabled: Boolean(enabled), rev: (Number(cfg.rev) || 0) + 1, at: new Date(nowFn()).toISOString() };
    writeJsonAtomic(switchPath, next);
    // Switching to manual empties the queue at once: an executor whose doorbell already rang finds nothing.
    syncQueue(loadState());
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
