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
// How long an executor gets to switch the account before DeskCat checks the thread and,
// if nothing changed, rings the next executor in the chain.
const DEFAULT_VERIFY_AFTER_MS = 180_000;
const EARLY_CHECK_MS = 30_000;
// An executor whose last relay failed goes to the back of the chain for this long.
const DEFAULT_EXECUTOR_COOLDOWN_MS = 30 * 60 * 1000;
const MAX_STATE_EVENTS = 250;
const MAX_RECENT_EVENTS = 25;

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
  const queuePath = join(configDir, RELAY_QUEUE_FILE);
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
    const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
    if (!isObj(raw)) return { dispatched: {}, recentEvents: [], executorHealth: {} };
    return {
      dispatched: isObj(raw.dispatched) ? raw.dispatched : {},
      recentEvents: Array.isArray(raw.recentEvents) ? raw.recentEvents : [],
      executorHealth: isObj(raw.executorHealth) ? raw.executorHealth : {},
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

  /** Read straight from the config file, so a switch to manual stops the very next doorbell. */
  function isEnabledNow() {
    return loadConfig()?.enabled === true;
  }

  /** Ring one executor's doorbell. Only the action and event id leave this machine. */
  async function ringExecutor(executor, eventRecord) {
    const resp = await fetchImpl(executor.webhookUrl, {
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
    if (!resp.ok) {
      // The body is never kept: an error page can echo the hook URL back.
      throw new Error(`HTTP ${resp.status}`);
    }
  }

  /**
   * Ring executors down the chain until one accepts the doorbell. Before each doorbell the event
   * is saved with that executor as its owner, so the queue already names it when it reads.
   * Returns `{ taker }`, `{ taker: null }` once every executor has been tried, or
   * `{ taker: null, aborted: true }` when auto-relay was switched off meanwhile.
   */
  async function ringChain(st, executors, eventRecord, cfg) {
    const cooldownMs = Number(cfg.executorCooldownMs) > 0 ? Number(cfg.executorCooldownMs) : DEFAULT_EXECUTOR_COOLDOWN_MS;
    const tried = (eventRecord.attempts || []).map((a) => a.executorId);
    for (;;) {
      const next = pickNextExecutor(executors, tried, st.executorHealth, nowFn(), cooldownMs);
      if (!next) return { taker: null, aborted: false };
      // Nothing between this check and the POST yields, so once the switch to manual has
      // returned, no further doorbell can ring.
      if (!isEnabledNow()) return { taker: null, aborted: true };
      const attempt = { executorId: next.id, at: iso(nowFn()) };
      eventRecord.attempts = [...(eventRecord.attempts || []), attempt];
      eventRecord.executorId = next.id;
      eventRecord.executorLabel = next.label;
      eventRecord.lastAttemptAt = attempt.at;
      saveState(st);
      try {
        await ringExecutor(next, eventRecord);
        // The executor's time starts when its doorbell actually rang.
        eventRecord.lastAttemptAt = iso(nowFn());
        return { taker: next, aborted: false };
      } catch (err) {
        tried.push(next.id);
        attempt.error = redactSecrets(err?.message).slice(0, 160);
        markExecutor(st, next.id, false, nowFn());
        log(`auto-relay doorbell failed (${next.id}): ${attempt.error}`);
      }
    }
  }

  /** Accounts other relays still in flight are headed to; `except` keeps an event's own target usable. */
  function inFlightTargets(st, except = null) {
    const out = new Set();
    for (const e of st.recentEvents) {
      if (e && e !== except && e.status === "dispatched" && typeof e.to === "string" && e.to) out.add(e.to);
    }
    return out;
  }

  function giveUp(ev, reason, nowMs) {
    ev.status = "needs_manual";
    ev.resolvedAt = iso(nowMs);
    ev.reason = reason;
    log(`auto-relay gave up on ${ev.threadId}: ${reason}`);
  }

  /**
   * Check every relay still in flight. An executor that did not move the thread on in time
   * is marked failed and the next one in the chain is rung; with none left, or once the relay
   * has waited too long to be confirmed, the event waits for a person.
   */
  async function verifyInFlight(st, executors, cfg, accounts, busyInstances) {
    const verifyAfterMs = Number(cfg.verifyAfterMs) >= 30_000 ? Number(cfg.verifyAfterMs) : DEFAULT_VERIFY_AFTER_MS;
    const maxFailureAgeMs = Number(cfg.maxFailureAgeMs) > 0 ? Number(cfg.maxFailureAgeMs) : DEFAULT_MAX_FAILURE_AGE_MS;
    // However the thread reads, nothing stays "in flight" past this.
    const maxInFlightMs = Number(cfg.maxInFlightMs) > 0 ? Number(cfg.maxInFlightMs) : maxFailureAgeMs + 2 * verifyAfterMs;
    const changed = [];
    for (const ev of st.recentEvents) {
      if (!ev || ev.status !== "dispatched") continue;
      const nowMs = nowFn();
      const lastAt = Date.parse(ev.lastAttemptAt || ev.at || "");
      const elapsed = Number.isFinite(lastAt) ? nowMs - lastAt : Infinity;
      const detectedAt = Date.parse(ev.at || "");
      const age = Number.isFinite(detectedAt) ? nowMs - detectedAt : Infinity;
      // Give the executor a moment to start; a finished relay is confirmed on the next tick,
      // but only a relay still stuck after verifyAfterMs moves on to the next executor.
      if (elapsed < EARLY_CHECK_MS) continue;
      const due = elapsed >= verifyAfterMs;

      let detail = null;
      try {
        detail = await runT3(["thread", "show", "--messages", "0", "--json", ev.threadId]);
      } catch (err) {
        log(`auto-relay verify error (${ev.threadId}): ${err.message}`);
      }
      if (!detail?.thread) {
        // A thread DeskCat cannot read is never handed to another executor; past the limit a person takes over.
        if (age > maxInFlightMs) {
          giveUp(ev, "verify_failed", nowMs);
          changed.push(ev);
        }
        continue;
      }
      const outcome = classifyRelayOutcome(detail.thread, ev);
      if (outcome === "relayed") {
        ev.status = "relayed";
        ev.resolvedAt = iso(nowMs);
        ev.resolvedInstance = detail.thread.providerInstanceId;
        markExecutor(st, ev.executorId, true, nowMs);
        changed.push(ev);
        log(`auto-relay verified ${ev.threadId}: now on ${ev.resolvedInstance} via ${ev.executorId}`);
        continue;
      }
      if (outcome === "resolved") {
        ev.status = "resolved";
        ev.resolvedAt = iso(nowMs);
        ev.resolvedInstance = detail.thread.providerInstanceId || null;
        changed.push(ev);
        continue;
      }
      if (outcome === "switching") {
        // The executor already moved the thread; another executor must not move it again.
        if (age > maxInFlightMs) {
          giveUp(ev, "switched_not_resumed", nowMs);
          changed.push(ev);
        }
        continue;
      }

      if (!due) continue;

      // Still on the failed run and the exhausted account: this executor did not get it done.
      markExecutor(st, ev.executorId, false, nowMs);
      changed.push(ev);
      if (age > maxFailureAgeMs) {
        giveUp(ev, "too_old", nowMs);
        continue;
      }
      const target = pickBestRelayTarget({
        accounts,
        allowedInstances: cfg.allowedInstances,
        sourceInstanceId: ev.from,
        busyInstances: new Set([...busyInstances, ...inFlightTargets(st, ev)]),
        nowSec: Math.floor(nowMs / 1000),
      });
      if (!target) {
        giveUp(ev, "no_target", nowMs);
        continue;
      }
      if (ev.to && ev.to !== target.instanceId) {
        ev.triedTargets = [...new Set([...(Array.isArray(ev.triedTargets) ? ev.triedTargets : []), ev.to])];
      }
      ev.to = target.instanceId;
      ev.quotaSummary = `target=${target.instanceId} (5h ${target.fiveHourPct}%, wk ${target.weeklyPct}%, eff ${target.effectivePct}%)`;
      const { taker, aborted } = await ringChain(st, executors, ev, cfg);
      if (taker) {
        reservedTargets.set(target.instanceId, nowFn() + (Number(cfg.reserveTargetMs) || DEFAULT_RESERVE_MS));
        log(`auto-relay retry ${ev.threadId}: next executor ${taker.id} -> ${ev.to}`);
      } else {
        giveUp(ev, aborted ? "switched_to_manual" : "executors_exhausted", nowFn());
      }
    }
    return changed;
  }

  /**
   * Rewrite the queue from the state. Runs on every save and once per scan, so a queue left
   * behind by an interrupted save heals within one tick. With auto-relay off the queue is empty.
   */
  function syncQueue(st, enabled) {
    const next = buildRelayQueue(enabled ? st.recentEvents : [], nowFn());
    const cur = readJsonSafe(queuePath, null);
    if (cur && JSON.stringify(cur.pending) === JSON.stringify(next.pending)) return;
    writeJsonAtomic(queuePath, next);
  }

  function saveState(st) {
    const entries = Object.entries(st.dispatched || {});
    if (entries.length > MAX_STATE_EVENTS) {
      entries.sort((a, b) => Number(b[1] || 0) - Number(a[1] || 0));
      st.dispatched = Object.fromEntries(entries.slice(0, MAX_STATE_EVENTS));
    }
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
    writeJsonAtomic(statePath, st);
    syncQueue(st, isEnabledNow());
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
        // Manual mode: executors must find nothing to act on.
        syncQueue(loadState(), false);
        return { skipped: true, reason: "disabled" };
      }
      const executors = normalizeExecutors(cfg);
      if (executors.length === 0) {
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

      // Relays already in flight first: confirm them, or hand them to the next executor.
      const verified = await verifyInFlight(st, executors, cfg, accounts, busyInstances);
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
        if (fresh.archived || fresh.settled || fresh.snoozed || fresh.parentThreadId) continue;
        if (Number(fresh.pendingRequestCount || 0) > 0) continue;
        if (Array.isArray(fresh.pendingBackgroundTasks) && fresh.pendingBackgroundTasks.length > 0) continue;
        if (fresh.providerInstanceId && fresh.providerInstanceId !== cand.providerInstanceId) continue;
        if (fresh.model && fresh.model !== cand.model) continue;
        if (!isQuotaExhaustedError(detail.error)) continue;
        if (hasRelaySinceLastUserTurn(detail.messages)) continue;

        const target = pickBestRelayTarget({
          accounts,
          allowedInstances: cfg.allowedInstances,
          sourceInstanceId: cand.providerInstanceId,
          // Accounts that relays still in flight are headed to stay taken until those relays finish.
          busyInstances: new Set([...busyInstances, ...inFlightTargets(st)]),
          nowSec,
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
        const { taker, aborted } = await ringChain(st, executors, eventRecord, cfg);
        if (!taker) {
          const lastErr = [...eventRecord.attempts].reverse().find((a) => a.error)?.error || "no executor accepted";
          giveUp(eventRecord, aborted ? "switched_to_manual" : "doorbell_failed", nowFn());
          saveState(st);
          if (!aborted) {
            tickError = `webhook_post_failed: ${lastErr}`;
            log(`auto-relay webhook error (${cand.threadId}): ${lastErr}`);
          }
          continue;
        }
        saveState(st);
        reservedTargets.set(target.instanceId, nowFn() + (Number(cfg.reserveTargetMs) || DEFAULT_RESERVE_MS));
        dispatchedNow.push(eventRecord);
        log(`auto-relay dispatched ${cand.threadId}: ${cand.providerInstanceId} -> ${target.instanceId} (${cand.model}) via ${taker.id}`);
      }

      // Heal a queue an interrupted save left behind.
      syncQueue(st, isEnabledNow());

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
    const next = { ...cfg, enabled: Boolean(enabled), rev: (Number(cfg.rev) || 0) + 1 };
    writeJsonAtomic(configPath, next);
    // Switching to manual empties the queue at once: an executor whose doorbell already rang finds nothing.
    syncQueue(loadState(), next.enabled);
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
