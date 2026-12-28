// T3 DeskCat Web Edition — pure Node.js server using official signed node.exe.
// Serves the exact built panel/analytics frontend (dist/) on loopback (127.0.0.1)
// and this PC's Tailscale IPv4 (100.64.0.0/10), sharing %APPDATA%\t3-deskcat\ state.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, homedir, networkInterfaces, platform } from "node:os";
import { extname, join, resolve } from "node:path";
import QRCode from "qrcode";

import { isUsableAccount } from "../shared/account-health.mjs";
import {
  accountDisplayName,
  describePick,
  formatReason,
  prepareRankableAccounts,
  selectHudPicks,
  selectRankedPicks,
} from "../shared/ranking.mjs";
import {
  buildIsolatedEnv,
  clearAgyProfileLogin,
  fetchAntigravityCliQuota,
  findAgy,
  hasProfileSignin,
  launchAgyProfileLogin,
  profileHomeForAccount,
} from "./antigravity-cli.mjs";
import { credStamp, discoverAccountLifecycle, recentActivityTs, t3DisabledInstanceIds } from "./discovery.mjs";
import { buildCockpitExclusions, filterLiveAccounts } from "./account-lifecycle.mjs";
import { decodeInvokeCommand, parseInvokeBody, validateInvokeRequest, wrapSafeRequestHandler } from "./http-guard.mjs";
import { createStaticCache, IMMUTABLE_CACHE, sendBody } from "./http-send.mjs";
import { effectiveCredChanged, minIntervalFor } from "./probe-policy.mjs";
import { computeBurnRate, computeForecast } from "./forecast.mjs";
import { HistoryStore } from "./history-store.mjs";
import { buildQuota, publishQuota, POLICY, gptCount } from "./quota-smart.mjs";
import { ResetSources } from "./reset-sources.mjs";
import { QuotaCache } from "./quota-cache.mjs";
import { applySettingsPatch, DEFAULT_SETTINGS, isPlainObject, mergeSettingsUpdate, sanitizeSettings } from "./settings-sanitize.mjs";
import { DEFAULT_RETRY_DELAYS_MS, isTransientFsError, withFileLock, writeFileAtomic, writeFileAtomicSync } from "./atomic-write.mjs";
import {
  fetchAntigravityQuota,
  fetchClaudeQuota,
  fetchCodexQuota,
  readLocalClaudeQuota,
  readLocalCodexQuota,
  readT3CacheUpdatedAt,
} from "./providers.mjs";
import { setPriceOverrides, UsageLedger } from "./usage.mjs";
import { scanTranscripts, usageSourceOf } from "./transcript-scan.mjs";
import { readAntigravityObservation, historicalAntigravityQuota, observationConfigDir, saveOfficialAntigravityObservation } from "./agy-observation.mjs";
import {
  AgyActivityRefresher,
  normalizeAgyActiveRefreshSecs,
} from "./agy-activity-refresh.mjs";
import { createAgyConnect } from "./agy-connect.mjs";
import { createAutoRelayMonitor } from "./auto-relay.mjs";
import {
  fixOmniKitDoctor,
  getOmniKitCockpit,
  getOmniKitDispatchStats,
  getOmniKitDoctor,
  getOmniKitWorkbench,
  getPreviewSecret,
  launchOmniKitWorktree,
  maybeCollectCockpitSnapshot,
  noteCockpitActivity,
  openOmniKitPreviewWindows,
  refreshOmniKitCockpit,
  retireLegacyCockpitServer,
  saveOmniKitPreviewDecision,
  searchOmniKitMem,
  setOmniKitThreadDeferred,
  warmCockpitCli,
} from "./cockpit.mjs";
import {
  isPreviewPath,
  isPreviewReferer,
  sendPreviewError,
  servePreviewHttpRequest,
} from "./cockpit-previews.mjs";
import { boundedWorkloadRead, getWarRoom, refreshWarRoom, safeOpenUrl } from "./warroom.mjs";
import { cockpitReader } from "./cockpit.mjs";
import { DispositionStore } from "./dispositions.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const DIST_DIR = join(REPO_ROOT, "dist");
const SERVER_BOOT_TS = Date.now();
function currentBuildId() {
  try {
    return `${SERVER_BOOT_TS}:${Math.floor(statSync(join(DIST_DIR, "panel.html")).mtimeMs)}`;
  } catch {
    // Return null while `dist/` is mid-rebuild so open panels never reload into a 404/blank page.
    return null;
  }
}
const ICON_PATH = join(REPO_ROOT, "src-tauri", "icons", "touch-icon.png");
const FALLBACK_MOBILE_HTML = join(REPO_ROOT, "src-tauri", "src", "mobile.html");
const CONFIG_DIR = observationConfigDir();
const SETTINGS_PATH = join(CONFIG_DIR, "settings.json");
const SETTINGS_LOCK_PATH = `${SETTINGS_PATH}.lock`;
const CACHE_PATH = join(CONFIG_DIR, "quota_cache.json");
const HISTORY_PATH = join(CONFIG_DIR, "history.json");
const NOTIFY_STATE_PATH = join(CONFIG_DIR, "notify_state.json");
const CONTRACT_PATH = join(CONFIG_DIR, "quota_v1.json");
const dispositions = new DispositionStore({
  path: join(CONFIG_DIR, "omnikit_dispositions.json"),
  pairingPath: join(CONFIG_DIR, "mobile_action_pairing.json"),
});
const LEDGER_PATH = join(CONFIG_DIR, "usage-ledger.json");
const LOG_PATH = join(CONFIG_DIR, "deskcat-web.log");
const PID_PATH = join(CONFIG_DIR, "web-server.pid");

const MAX_BODY = 12 * 1024 * 1024;
const SCHEDULER_TICK_MS = 30_000;
const ACTIVE_WINDOW_SECS = 15 * 60;
const agyConnect = createAgyConnect();

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const MANIFEST = JSON.stringify({
  name: "T3 DeskCat",
  short_name: "額度",
  start_url: "/",
  display: "standalone",
  background_color: "#0b0c10",
  theme_color: "#0b0c10",
  icons: [{ src: "/icon.png", sizes: "256x256", type: "image/png" }],
});

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function logLine(msg) {
  const ts = new Date().toISOString().replace("T", " ").slice(0, 23);
  const line = `[${ts}] [pid ${process.pid}] ${msg}`;
  console.log(line);
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    appendFileSync(LOG_PATH, `${line}\n`, "utf8");
  } catch {}
}

/** Best-effort writer for caches/history/contract: never throws, but logs failures (P2-4). */
function writeJsonAtomic(filePath, obj, pretty = false) {
  try {
    writeFileAtomicSync(filePath, pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
  } catch (err) {
    logLine(`write ${filePath} failed (${err?.code || err?.message || err}); keeping previous file`);
  }
}

// ============================================================================
// Network helpers
// ============================================================================

function isTailscaleIp(ip) {
  const clean = String(ip ?? "").replace(/^::ffff:/, "");
  const parts = clean.split(".").map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] < 128;
}

function isLoopbackIp(ip) {
  const clean = String(ip ?? "").replace(/^::ffff:/, "");
  return clean === "::1" || clean.startsWith("127.");
}

function getTailscaleIp() {
  const nets = networkInterfaces();
  for (const entries of Object.values(nets)) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal && isTailscaleIp(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

// ============================================================================
// Settings
// ============================================================================

function settingsFileStamp() {
  try {
    const st = statSync(SETTINGS_PATH);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

/**
 * Reads settings.json. A missing file yields defaults; a file that is temporarily locked
 * (antivirus, another reader) or unparsable yields `fallback` — the settings already in memory —
 * instead of defaults, so a later write can never persist "defaults + one change" over the user's
 * real settings (P2-4). `locked` = the file exists but could not be read this time.
 */
function readSettings(fallback = null) {
  const keep = () => (fallback ? fallback : { ...DEFAULT_SETTINGS });
  let raw;
  try {
    raw = readFileSync(SETTINGS_PATH, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { settings: { ...DEFAULT_SETTINGS }, locked: false };
    logLine(`settings.json unreadable (${err?.code || err?.message || err}); keeping ${fallback ? "in-memory settings" : "defaults"}`);
    return { settings: keep(), locked: true };
  }
  try {
    const { settings, repaired } = sanitizeSettings(JSON.parse(raw), DEFAULT_SETTINGS);
    if (repaired) {
      logLine("settings.json contained invalid or non-schema fields; auto-repaired");
      writeJsonAtomic(SETTINGS_PATH, settings, true);
    }
    return { settings, locked: false };
  } catch (err) {
    logLine(`settings.json unparsable (${err?.message || err}); keeping ${fallback ? "in-memory settings" : "defaults"}`);
    return { settings: keep(), locked: false };
  }
}

function loadSettings(fallback = null) {
  return readSettings(fallback).settings;
}

/** Picks up external edits to settings.json (bumps `settingsRev` so open panels resync). */
function reloadSettingsIfChanged() {
  const stamp = settingsFileStamp();
  if (stamp !== null && stamp === state.settingsStamp) return;
  const { settings: next, locked } = readSettings(state.settings);
  // A locked read keeps the old stamp, so the edit is picked up on the next refresh once unlocked.
  if (locked) return;
  const changed = JSON.stringify(next) !== JSON.stringify(state.settings);
  state.settings = next;
  state.settingsStamp = settingsFileStamp();
  if (changed) state.settingsRev += 1;
}

let settingsLock = Promise.resolve();
/** Serializes read-modify-write of settings so concurrent requests never merge onto the same stale base. */
function withSettingsLock(fn) {
  const run = settingsLock.then(fn, fn);
  settingsLock = run.catch(() => {});
  return run;
}

/**
 * Reads settings.json for a read-modify-write cycle.
 * Unlike `readSettings` (which falls back to memory during passive polls), transient lock errors
 * are thrown so `updateSettingsAtomically` retries and never merges onto a stale in-memory base
 * while another process is editing the file (P2-3 / P2-4).
 */
function readSettingsForWrite() {
  let raw;
  try {
    raw = readFileSync(SETTINGS_PATH, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { settings: { ...DEFAULT_SETTINGS }, raw: null };
    throw err;
  }
  try {
    const { settings } = sanitizeSettings(JSON.parse(raw), DEFAULT_SETTINGS);
    return { settings, raw };
  } catch (err) {
    logLine(`settings.json unparsable before write (${err?.message || err}); using in-memory settings`);
    return { settings: state.settings, raw };
  }
}

/**
 * Serialized read-merge-write for settings.json (P2-3 / P2-4).
 * Every attempt re-reads the current file from disk, computes the next settings from that fresh
 * base, and verifies the disk content has not changed before atomically renaming into place.
 * On transient lock errors (or concurrent external edits), retries with fresh reads up to the
 * bounded delay budget; throws 503 (locked) / 500 (other) without mutating memory on failure.
 */
async function updateSettingsAtomically(computeNext) {
  return withSettingsLock(async () => {
    const delays = DEFAULT_RETRY_DELAYS_MS;
    let attempts = 0;
    try {
      return await withFileLock(SETTINGS_LOCK_PATH, async () => {
        for (;;) {
          attempts += 1;
          try {
            const { settings: diskBase, raw: rawBefore } = readSettingsForWrite();
            const next = computeNext(diskBase);
            await writeFileAtomic(SETTINGS_PATH, JSON.stringify(next, null, 2), {
              delays: [],
              beforeRename: () => {
                let currentRaw;
                try {
                  currentRaw = readFileSync(SETTINGS_PATH, "utf8");
                } catch (err) {
                  if (err?.code === "ENOENT") currentRaw = null;
                  else throw err;
                }
                if (currentRaw !== rawBefore) {
                  throw Object.assign(new Error("settings.json changed on disk before rename"), { code: "EAGAIN" });
                }
              },
            });
            state.settings = next;
            state.settingsStamp = settingsFileStamp();
            state.settingsRev += 1;
            return next;
          } catch (err) {
            if (isTransientFsError(err) && attempts <= delays.length) {
              await new Promise((r) => setTimeout(r, delays[attempts - 1]));
              continue;
            }
            throw Object.assign(err, { attempts });
          }
        }
      });
    } catch (err) {
      const locked = isTransientFsError(err);
      const totalAttempts = err?.attempts ?? Math.max(1, attempts);
      logLine(`settings write failed after ${totalAttempts} attempt(s): ${err?.code || err?.message || err}`);
      throw Object.assign(
        new Error(locked ? "設定檔暫時被其他程式鎖定，這次變更沒有存檔，請稍後再試" : "設定寫入失敗，這次變更沒有存檔"),
        { code: locked ? 503 : 500 },
      );
    }
  });
}

function isHidden(settings, id) {
  return Boolean(settings?.accountPrefs?.[id]?.hidden);
}

function displayName(settings, acc) {
  return accountDisplayName(acc, settings?.accountPrefs);
}

// ============================================================================
// Forecast + Ranking
// ============================================================================

/** Shapes one shared-ranking selection into the snapshot's `SmartPick` JSON (zh-TW text). */
function toSmartPick(settings, entry, forecasts, now) {
  const acc = { ...entry.acc, name: displayName(settings, entry.acc) };
  const d = describePick(acc, entry.strategy, entry.isActive, forecasts, now);
  return {
    provider: acc.provider,
    accountId: acc.id,
    accountName: acc.name,
    effectiveRemaining: acc.effectiveRemaining,
    reason: formatReason(d.reason, { now }),
    tag: d.tag,
    resetAt: d.resetAt,
    useBeforeReset: d.useBeforeReset,
    note: d.note,
  };
}

function rankableAccounts(accounts, settings) {
  if (state.dispatchPause) return [];
  return prepareRankableAccounts(accounts.filter(a => !state.dispatchBlocked?.has(a.id)), settings);
}

function detectActiveAccountId(discovered, now) {
  let bestId = null;
  let bestTs = 0;
  for (const acc of discovered) {
    const ts = activityTsOf(acc);
    if (ts > bestTs && now - ts <= ACTIVE_WINDOW_SECS) {
      bestTs = ts;
      bestId = acc.id;
    }
  }
  return bestId;
}

/** Panel recommendations: same selection, order, and tags as Rust `ranking::compute_ranked_picks` (P2-6). */
function computeRankedPicks(accounts, settings, forecasts, now, opts) {
  const entries = selectRankedPicks(rankableAccounts(accounts, settings), forecasts, {
    strategy: opts.strategy ?? "use_before_reset_weekly",
    scope: opts.scope ?? "per_provider",
    count: opts.count ?? 1,
    pinActive: Boolean(opts.pinActive),
    activeId: opts.activeId ?? null,
    pinnedIds: Array.isArray(opts.pinnedIds) ? opts.pinnedIds : [],
    providerFilter: opts.providerFilter,
  }, now);
  return entries.map((e) => toSmartPick(settings, e, forecasts, now));
}

function computePicks(accounts, settings, forecasts, now) {
  return computeRankedPicks(accounts, settings, forecasts, now, {
    strategy: settings.picksStrategy ?? "use_before_reset_weekly",
    scope: settings.picksScope ?? "per_provider",
    providerFilter: settings.picksProvider ?? "all",
    count: settings.picksCount ?? 1,
    pinActive: settings.picksPinActive === true,
    pinnedIds: settings.picksPinnedIds ?? [],
    activeId: state.activeAccountId,
  });
}

/** Web HUD slots: the exact selection the Tauri pet makes in `src/focus.ts` (shared `selectHudPicks`). */
function computeHudPicks(accounts, settings, forecasts, now) {
  const entries = selectHudPicks(rankableAccounts(accounts, settings), forecasts, {
    strategy: settings.hudStrategy ?? "use_before_reset_weekly",
    scope: settings.hudScope ?? "per_provider",
    count: settings.hudCount ?? 2,
    pinActive: settings.hudPinActive !== false,
    activeId: state.activeAccountId,
    pinnedIds: settings.hudPinnedIds ?? [],
  }, now);
  return entries.map((e) => toSmartPick(settings, e, forecasts, now));
}

function computeOverallScore(accounts, settings) {
  const included = accounts.filter(
    (a) => !a.t3Disabled && !isHidden(settings, a.id) && !settings?.accountPrefs?.[a.id]?.excludeScore && isUsableAccount(a),
  );
  if (!included.length) return 0;
  if (settings.scoreMode === "max_avg") {
    const byProv = new Map();
    for (const a of included) {
      byProv.set(a.provider, Math.max(byProv.get(a.provider) ?? 0, a.effectiveRemaining));
    }
    const vals = Array.from(byProv.values());
    return Math.round(vals.reduce((s, v) => s + v, 0) / vals.length);
  }
  return Math.round(included.reduce((s, a) => s + a.effectiveRemaining, 0) / included.length);
}

// ============================================================================
// quota_v1.json contract writer (keeps OmniKit dispatch fed with live data)
// ============================================================================

function writeQuotaContract(accounts, discoveredById, cache, now) {
  const inferSpan = (id, label) => {
    const il = String(id ?? "").toLowerCase();
    const ll = String(label ?? "").toLowerCase();
    if (il.includes("weekly") || ll.includes("wk")) return "weekly";
    if (il.includes("5h") || ll.includes("5h")) return "5h";
    if (il.includes("monthly") || ll.includes("mo")) return "monthly";
    return ll.replace(/\s+/g, "-");
  };
  const inferFamily = (provider, id, label) => {
    const il = String(id ?? "").toLowerCase();
    const ll = String(label ?? "").toLowerCase();
    if (provider === "antigravity") {
      if (il.includes("argon") || ll.includes("argon")) return "argon";
      if (il.includes("carbon") || ll.includes("carbon")) return "carbon";
      if (il.startsWith("3p") || ll.includes("3p")) return "3p";
      return "gemini";
    }
    if (provider === "claude" && label.includes(" ")) {
      return label.slice(label.indexOf(" ") + 1).trim().toLowerCase().replace(/\s+/g, "-") || "primary";
    }
    return "primary";
  };

  const items = accounts.map((acc) => {
    const meta = discoveredById.get(acc.id);
    const toWin = (w, isPrimary) => {
      const rem = Math.max(0, Math.min(100, w.remainingPercent));
      const span = inferSpan(w.id, w.label);
      const family = inferFamily(acc.provider, w.id, w.label);
      const obj = {
        id: w.id || `${family}-${span}`,
        family,
        span,
        label: w.label,
        remainingPercent: rem,
        usedPercent: 100 - rem,
        isPrimary,
      };
      if (w.resetAt != null) obj.resetsAt = w.resetAt;
      return obj;
    };
    const windows = [
      ...(acc.primaryWindows ?? []).map((w) => toWin(w, true)),
      ...(acc.extraWindows ?? []).map((w) => toWin(w, false)),
    ];
    const br = cache.backoffRemaining(acc.id, now);
    const out = {
      accountId: acc.id,
      canonicalId: meta?.canonicalId ?? acc.id,
      provider: acc.provider,
      displayName: acc.name,
      sourceKind: meta?.sourceKind ?? "unknown",
      ...(acc.provider === "antigravity" ? {
        ...(windows.length ? { quotaSource: acc.quotaSource ?? "t3_cache" } : {}),
        agyConnected: Boolean(state.agyProfileSignedIn[acc.id]),
      } : {}),
      bindings: meta
        ? {
            ...(meta.t3InstanceId ? { t3InstanceId: meta.t3InstanceId } : {}),
            ...(meta.configDir ? { configDir: meta.configDir } : {}),
            ...(meta.exe ? { cliExecutable: meta.exe } : {}),
            credentialKind: meta.credentialKind,
          }
        : {},
      status: acc.status,
      usable: windows.length > 0 && ["ok", "stale", "idle"].includes(acc.status),
      stale: acc.status !== "ok",
      effectiveRemaining: acc.effectiveRemaining,
      updatedAt: acc.updatedAt,
      ageSeconds: acc.updatedAt > 0 ? Math.max(0, now - acc.updatedAt) : 0,
      windows,
    };
    if (acc.plan) out.plan = acc.plan;
    if (br) out.backoffUntil = now + br.rem;
    if (acc.error) out.error = acc.error;
    return out;
  });

  writeJsonAtomic(
    CONTRACT_PATH,
    {
      schemaVersion: 1,
      producer: "deskcat-web",
      producerVersion: "0.2.0",
      generatedAt: now,
      accounts: items,
    },
    true,
  );
}

// ============================================================================
// Persistent NotifyState (JSON-compatible with src-tauri/src/notify_state.rs)
// ============================================================================

const QUIET_BACKLOG_MAX = 30;

class NotifyStateStore {
  constructor() {
    this.low_notified = {};
    this.zero_notified = {};
    this.prev_effective = {};
    this.pending_resets = {};
    this.quiet_backlog = [];
    this.dirty = false;
    this._load();
  }

  _load() {
    if (!existsSync(NOTIFY_STATE_PATH)) return;
    try {
      const parsed = JSON.parse(readFileSync(NOTIFY_STATE_PATH, "utf8"));
      if (parsed && typeof parsed === "object") {
        if (parsed.low_notified && typeof parsed.low_notified === "object") this.low_notified = parsed.low_notified;
        if (parsed.zero_notified && typeof parsed.zero_notified === "object") this.zero_notified = parsed.zero_notified;
        if (parsed.prev_effective && typeof parsed.prev_effective === "object") this.prev_effective = parsed.prev_effective;
        if (parsed.pending_resets && typeof parsed.pending_resets === "object") this.pending_resets = parsed.pending_resets;
        if (Array.isArray(parsed.quiet_backlog)) this.quiet_backlog = parsed.quiet_backlog;
      }
    } catch {}
  }

  pruneAccounts(liveIds) {
    const keep = liveIds instanceof Set ? liveIds : new Set(liveIds ?? []);
    let changed = false;
    for (const map of [this.low_notified, this.zero_notified, this.prev_effective]) {
      for (const id of Object.keys(map)) {
        if (!keep.has(id)) {
          delete map[id];
          changed = true;
        }
      }
    }
    for (const [key, entry] of Object.entries(this.pending_resets)) {
      const accId = Array.isArray(entry) ? entry[1] : null;
      if (!accId || !keep.has(accId)) {
        delete this.pending_resets[key];
        changed = true;
      }
    }
    if (changed) this.dirty = true;
    return changed;
  }

  save() {
    if (!this.dirty) return;
    writeJsonAtomic(NOTIFY_STATE_PATH, {
      low_notified: this.low_notified,
      zero_notified: this.zero_notified,
      prev_effective: this.prev_effective,
      pending_resets: this.pending_resets,
      quiet_backlog: this.quiet_backlog,
    });
    this.dirty = false;
  }

  defer(items) {
    if (!items.length) return;
    for (const [title, body] of items) {
      this.quiet_backlog = this.quiet_backlog.filter(([t]) => t !== title);
      this.quiet_backlog.push([title, body]);
    }
    if (this.quiet_backlog.length > QUIET_BACKLOG_MAX) {
      this.quiet_backlog = this.quiet_backlog.slice(this.quiet_backlog.length - QUIET_BACKLOG_MAX);
    }
    this.dirty = true;
  }

  takeBacklogSummary() {
    if (!this.quiet_backlog.length) return null;
    const items = this.quiet_backlog;
    this.quiet_backlog = [];
    this.dirty = true;
    if (items.length === 1) {
      const [t, b] = items[0];
      return [`🌙 勿擾期間：${t}`, b];
    }
    const stripEmoji = (s) => {
      const sp = String(s).indexOf(" ");
      if (sp > 0 && !/[A-Za-z0-9]/.test(String(s).slice(0, sp))) return String(s).slice(sp + 1);
      return String(s);
    };
    const lines = [];
    let len = 0;
    for (const [t] of items) {
      const line = stripEmoji(t);
      if (len + line.length > 180) {
        lines.push(`…等 ${items.length} 則`);
        break;
      }
      lines.push(line);
      len += line.length;
    }
    return [`🌙 勿擾期間有 ${items.length} 則通知`, lines.join("\n")];
  }
}

// ============================================================================
// App runtime & refresh engine
// ============================================================================

const state = {
  settings: loadSettings(),
  settingsStamp: null,
  // Starts at boot time so a restarted server never reports a lower rev than an open panel saw.
  settingsRev: Date.now(),
  cache: new QuotaCache({ path: CACHE_PATH, write: writeJsonAtomic }),
  history: new HistoryStore({ path: HISTORY_PATH, write: writeJsonAtomic }),
  notifyState: new NotifyStateStore(),
  ledger: new UsageLedger(LEDGER_PATH),
  credStamps: new Map(),
  allDiscovered: [],
  discovered: [],
  inactiveAccountIds: new Set(),
  activeAccountId: null,
  hotkeyError: null,
  snapshot: null,
  usageToday: {},
  usageSummary: {},
  agyProfileSignedIn: {},
  agyT3CacheUpdatedAt: new Map(),
  lastUsageScan: 0,
  refreshPromise: null,
  transcripts: null,
  loggedIds: "",
};

const agyRefresher = new AgyActivityRefresher({
  idlePollSecs: POLICY.poll,
  now: nowSec,
  log: logLine,
  statePath: join(CONFIG_DIR, "agy-activity-state.json"),
});

function collectAgyActivityCandidates() {
  const now = nowSec();
  const t3Disabled = t3DisabledInstanceIds();
  const candidates = [];
  for (const acc of state.discovered) {
    if (acc.kind !== "antigravity") continue;
    if (isHidden(state.settings, acc.id)) continue;
    if (acc.t3InstanceId && t3Disabled.has(acc.t3InstanceId)) continue;
    if (!hasProfileSignin(acc.id)) continue;
    const home = profileHomeForAccount(acc.id);
    if (!home) continue;
    const activityTs = activityTsOf(acc);
    const observed = readAntigravityObservation(CONFIG_DIR, acc.id, acc.name, now);
    const liveT3Ts = readT3CacheUpdatedAt(acc.cachePath, now);
    const cachedT3Ts = state.agyT3CacheUpdatedAt.get(acc.id) ?? 0;
    const t3CacheUpdatedAt = Math.max(cachedT3Ts, liveT3Ts);
    if (liveT3Ts > cachedT3Ts) state.agyT3CacheUpdatedAt.set(acc.id, liveT3Ts);
    const lastObservedAt = Math.max(observed?.updatedAt ?? 0, t3CacheUpdatedAt);
    candidates.push({ acc, home, activityTs, lastObservedAt, t3CacheUpdatedAt });
  }
  return candidates;
}

async function probeAndSaveOfficialAgy(acc, home) {
  const { quota } = await fetchAntigravityCliQuota(acc, { profileHome: home });
  if (quota.status !== "ok") {
    return { ok: false, status: quota.status, error: quota.error || "官方未回傳額度" };
  }
  if (!hasProfileSignin(acc.id)) {
    return { ok: false, status: "conflict", error: "帳號連結已變更" };
  }
  saveOfficialAntigravityObservation(CONFIG_DIR, quota);
  return { ok: true, quota };
}

function triggerAgyActivityRefresh(reason = "scheduled") {
  return agyRefresher.runBatch(
    collectAgyActivityCandidates,
    (acc, item) => probeAndSaveOfficialAgy(acc, item.home),
    {
      reason,
      intervalSecs: state.settings.agyActiveRefreshSecs,
      onAccountUpdated: async () => {
        if (state.refreshPromise) await state.refreshPromise.catch(() => {});
        await runRefresh("discover").catch(() => {});
      },
    },
  );
}

// ============================================================================
// Desktop support helpers (loopback-only: notifications, autostart, Tailscale,
// folder picker, diagnostics, add-account terminal launcher)
// ============================================================================

function shortenHome(p) {
  const h = homedir();
  if (h && p.toLowerCase().startsWith(h.toLowerCase())) {
    return `~${p.slice(h.length)}`;
  }
  return p;
}

function findTailscaleGui() {
  for (const envVar of ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"]) {
    const base = process.env[envVar];
    if (!base) continue;
    const candidate = join(base, "Tailscale", "tailscale-ipn.exe");
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function getTailscaleState() {
  const connected = Boolean(getTailscaleIp());
  return { installed: connected || Boolean(findTailscaleGui()), connected };
}

function inQuietHours(s) {
  if (!s.quietHoursEnabled) return false;
  const now = new Date();
  const cur = now.getHours() * 60 + now.getMinutes();
  const start = Number(s.quietStartMin ?? 23 * 60);
  const end = Number(s.quietEndMin ?? 9 * 60);
  if (start === end) return false;
  if (start < end) return cur >= start && cur < end;
  return cur >= start || cur < end;
}

function sendDesktopNotification(title, body) {
  if (platform() !== "win32") return;
  const esc = (str) => String(str ?? "").replace(/'/g, "''");
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
    "$ni = New-Object System.Windows.Forms.NotifyIcon",
    `$ico = '${esc(join(REPO_ROOT, "src-tauri", "icons", "icon.ico"))}'`,
    "if (Test-Path $ico) { $ni.Icon = New-Object System.Drawing.Icon($ico) } else { $ni.Icon = [System.Drawing.SystemIcons]::Information }",
    "$ni.Visible = $true",
    `$ni.ShowBalloonTip(5000, [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(title).toString("base64")}')), [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(body).toString("base64")}')), [System.Windows.Forms.ToolTipIcon]::Info)`,
    "$timer = New-Object System.Windows.Forms.Timer",
    "$timer.Interval = 30000",
    "$timer.add_Tick({ [System.Windows.Forms.Application]::ExitThread() })",
    "$ni.add_BalloonTipClosed({ [System.Windows.Forms.Application]::ExitThread() })",
    "$timer.Start()",
    "try { [System.Windows.Forms.Application]::Run() } finally { $timer.Dispose(); $ni.Dispose() }",
  ].join("; ");
  try {
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(powershell, ["-NoProfile", "-NonInteractive", "-STA", "-Command", ps], {
      stdio: "ignore",
      windowsHide: true,
    });
    child.once("error", err => logLine("notification launch error: " + err.code));
    child.once("exit", code => { if (code !== 0) logLine("notification exit: " + code); });
    child.unref();
  } catch (err) {
    logLine(`notification error: ${err.message}`);
  }
}

const resetSources = new ResetSources(join(CONFIG_DIR, "reset-sources.json"));

async function updateSmartQuota(accounts, byId, now, notify = false) {
  const path = join(CONFIG_DIR, "quota.json");
  // A missing workload suspends dispatch, not quota publication or reset tracking.
  let room;
  // Keep quota publication bounded even if the entire workload provider stops responding.
  state.readWorkload ??= boundedWorkloadRead(() => getWarRoom(), 2_500);
  try { room = await state.readWorkload(); }
  catch (e) { logLine("workload unavailable: " + (e?.code || e?.name)); }
  try {
    const running = gptCount(room, now);
    const input = accounts.filter(a => !isHidden(state.settings, a.id)).map(a => ({
      ...a, displayName: displayName(state.settings, a),
      activeGpt: a.provider === "codex" ? gptCount(room, now, byId.get(a.id)?.t3InstanceId) : null,
      identity: [byId.get(a.id)?.canonicalId, state.credStamps.get(a.id), state.agyProfileSignedIn[a.id]],
      status: (agyRefresher.lastAttemptAt.get(a.id) > a.updatedAt && agyRefresher.backoffStatus.has(a.id))
        ? "error" : a.status,
    }));
    const allow = notify && state.settings.notifyOnReset !== false && !inQuietHours(state.settings);
    const { doc, hint, events, alerts, view } = publishQuota(path, input, now, running, resetSources.view(now), allow);
    state.dispatchPause = doc.dispatchPause;
    state.dispatchBlocked = new Map();
    input.forEach((a,i) => {
      const row = doc.accounts[i];
      if (row.blockReason) state.dispatchBlocked.set(a.id, row.status);
    });
    state.quotaHint = hint;
    state.upcoming = view;
    return { events, alerts };
  } catch (e) {
    logLine("quota.json update skipped: " + (e.code || e.name));
    state.dispatchPause = state.quotaHint = "額度檔更新失敗，暫停派工";
    let saved;
    try { saved = JSON.parse(readFileSync(path, "utf8")); } catch {}
    // Show readable notices without treating old account data as a fresh snapshot.
    state.upcoming = buildQuota([], {knownNextReset:saved?.knownNextReset, manualResetSeen:saved?.manualResetSeen},
      now, null, resetSources.view(now), false).view;
    state.upcoming.summary = state.dispatchPause;
    return {};
  }
}

function evaluateNotifications(accounts, now = nowSec(), { events = [], alerts = [] } = {}) {
  const s = state.settings;
  const ns = state.notifyState;
  const pendingAlerts = [...alerts];
  const nameById = new Map(accounts.map((a) => [a.id, displayName(s, a)]));
  if (s.notifyOnReset !== false) {
    for (const e of events) {
      delete ns.pending_resets[e.id + "|" + e.label];
      ns.dirty = true;
      const time = t => new Date(t * 1000).toLocaleString("zh-TW", { timeZone: "Asia/Taipei" });
      pendingAlerts.push([nameById.get(e.id) + " " + e.label + " 剛重置",
        "剩餘 " + e.before + "% → " + e.after + "%（" + time(e.from) + " 至 " + time(e.to) + " 之間）"]);
    }
  }

  for (const acc of accounts) {
    if (isHidden(s, acc.id) || acc.status !== "ok") continue;
    const name = displayName(s, acc);
    const danger = Number(s.accountPrefs?.[acc.id]?.notifyThreshold ?? s.sleepingThreshold ?? 20);
    const eff = Math.max(0, Math.min(100, Number(acc.effectiveRemaining ?? 0)));

    if (ns.prev_effective[acc.id] !== eff) {
      ns.prev_effective[acc.id] = eff;
      ns.dirty = true;
    }

    if (s.notifyEnabled !== false) {
      if (eff <= 0) {
        if (!ns.zero_notified[acc.id]) {
          ns.zero_notified[acc.id] = true;
          ns.low_notified[acc.id] = true;
          ns.dirty = true;
          pendingAlerts.push([`⚠️ ${name} 額度已用盡`, `${name} 目前剩餘 0%，${state.dispatchPause || "建議切換其他帳號"}`]);
        }
      } else {
        if (ns.zero_notified[acc.id]) {
          ns.zero_notified[acc.id] = false;
          ns.dirty = true;
        }
        if (eff < danger) {
          if (!ns.low_notified[acc.id]) {
            ns.low_notified[acc.id] = true;
            ns.dirty = true;
            pendingAlerts.push([`⚠️ ${name} 額度偏低`, `${name} 剩餘 ${eff}%（低於危險線 ${danger}%）`]);
          }
        } else if (eff >= danger + 5 && ns.low_notified[acc.id]) {
          ns.low_notified[acc.id] = false;
          ns.dirty = true;
        }
      }
    }

    if (s.notifyOnReset !== false) {
      for (const w of acc.primaryWindows ?? []) {
        if (w.label.includes(" ") || w.label === "5h") continue;
        const key = `${acc.id}|${w.label}`;
        if (w.remainingPercent < 50 && w.resetAt != null && w.resetAt > now) {
          const cur = ns.pending_resets[key];
          if (!cur || cur[0] !== w.resetAt) {
            ns.pending_resets[key] = [w.resetAt, acc.id, w.label];
            ns.dirty = true;
          }
        } else if (w.remainingPercent >= 95 && ns.pending_resets[key]?.[0] > now) {
          delete ns.pending_resets[key];
          ns.dirty = true;
        }
      }
    }
  }

  // Fire resets whose scheduled resetAt timestamp has passed
  if (s.notifyOnReset !== false) {
    for (const [key, entry] of Object.entries(ns.pending_resets)) {
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [resetAt, accId, label] = entry;
      if (label === "5h") {
        delete ns.pending_resets[key];
        ns.dirty = true;
        continue;
      }
      if (Number(resetAt) <= now) {
        delete ns.pending_resets[key];
        ns.dirty = true;
        if (nameById.has(accId) && !isHidden(s, accId)) {
          const name = nameById.get(accId);
          const lbl = label === "Wk" ? "每週" : label === "5h" ? "5 小時" : label;
          const blocked = state.dispatchPause || state.dispatchBlocked?.get(accId);
          pendingAlerts.push(blocked
            ? [`${name} 的 ${lbl} 額度到期`, `${name} · ${blocked}`]
            : [`✨ ${name} 的 ${lbl} 額度已重設`, `${name} 的 ${lbl} 限制已重設，可以繼續使用`]);
        }
      }
    }
  } else {
    if (Object.keys(ns.pending_resets).length > 0) {
      ns.pending_resets = {};
      ns.dirty = true;
    }
  }

  if (inQuietHours(s)) {
    ns.defer(pendingAlerts);
  } else {
    const summary = ns.takeBacklogSummary();
    if (summary) sendDesktopNotification(summary[0], state.dispatchPause || summary[1]);
    for (const [title, body] of pendingAlerts) {
      sendDesktopNotification(title, body);
    }
  }

  ns.save();
}

function syncAutostartShortcut(enabled) {
  if (platform() !== "win32") return;
  const startupDir = join(process.env.APPDATA ?? "", "Microsoft", "Windows", "Start Menu", "Programs", "Startup");
  const lnkPath = join(startupDir, "T3 DeskCat.lnk");
  try {
    if (!enabled) {
      if (existsSync(lnkPath)) unlinkSync(lnkPath);
      return;
    }
    mkdirSync(startupDir, { recursive: true });
    const conhost = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
    const hudScript = join(REPO_ROOT, "scripts", "deskcat-hud.ps1");
    const icon = join(REPO_ROOT, "src-tauri", "icons", "icon.ico");
    const esc = (v) => v.replace(/'/g, "''");
    const ps = [
      "$wsh = New-Object -ComObject WScript.Shell",
      `$sc = $wsh.CreateShortcut('${esc(lnkPath)}')`,
      `$sc.TargetPath = '${esc(conhost)}'`,
      `$sc.Arguments = '--headless powershell.exe -STA -NoProfile -ExecutionPolicy Bypass -File "${esc(hudScript)}"'`,
      `$sc.WorkingDirectory = '${esc(REPO_ROOT)}'`,
      `if (Test-Path '${esc(icon)}') { $sc.IconLocation = '${esc(icon)},0' }`,
      "$sc.Description = 'T3 DeskCat Floating HUD'",
      "$sc.Save()",
    ].join("; ");
    execFileSync("powershell.exe", ["-NoProfile", "-Command", ps], { windowsHide: true, timeout: 8000 });
  } catch (err) {
    logLine(`autostart sync error: ${err.message}`);
  }
}

function openDesktopTarget(target) {
  if (target === "logs") {
    mkdirSync(CONFIG_DIR, { recursive: true });
    spawn("explorer.exe", [CONFIG_DIR], { detached: true, stdio: "ignore" }).unref();
    return null;
  }
  if (target === "tailscale-download") {
    spawn("explorer.exe", ["https://tailscale.com/download/windows"], { detached: true, stdio: "ignore" }).unref();
    return null;
  }
  if (target === "tailscale-app") {
    const gui = findTailscaleGui();
    if (!gui) throw Object.assign(new Error("找不到 Tailscale"), { code: 400 });
    spawn(gui, [], { detached: true, stdio: "ignore" }).unref();
    return null;
  }
  throw Object.assign(new Error("unknown target"), { code: 400 });
}

function pickLocalFolder() {
  const ps = [
    "Add-Type -AssemblyName System.Windows.Forms",
    "$d = New-Object System.Windows.Forms.FolderBrowserDialog",
    "$d.Description = '選擇帳號設定資料夾'",
    "$d.ShowNewFolderButton = $false",
    "if ($d.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8; Write-Output $d.SelectedPath }",
  ].join("; ");
  return new Promise((resolveFolder, rejectFolder) => {
    execFile(
      "powershell.exe",
      ["-STA", "-NoProfile", "-Command", ps],
      { encoding: "utf8", windowsHide: true, timeout: 120_000 },
      (err, stdout) => {
        if (err) return rejectFolder(err);
        const out = String(stdout ?? "").trim();
        resolveFolder(out || null);
      },
    );
  });
}

function launchAddAccountLogin(provider, name) {
  const home = homedir();
  const slug = String(name ?? "").trim().toLowerCase();
  const valid = slug.length > 0 && slug.length <= 24 && /^[a-z0-9_-]+$/.test(slug);
  let envVar = "";
  let dir = null;
  let cmd = "";
  let marker = "";
  if (provider === "claude") {
    envVar = "CLAUDE_CONFIG_DIR";
    dir = join(home, `.claude-${slug}`);
    cmd = "claude auth login";
    marker = ".credentials.json";
  } else if (provider === "codex") {
    envVar = "CODEX_HOME";
    dir = join(home, `.codex-${slug}`);
    cmd = "codex login";
    marker = "auth.json";
  } else if (provider === "antigravity") {
    cmd = "agy";
  } else {
    throw Object.assign(new Error("不支援的平台"), { code: 400 });
  }
  if (dir) {
    if (!valid) throw Object.assign(new Error("名稱只能用英文字母、數字、- 或 _"), { code: 400 });
    if (existsSync(join(dir, marker))) throw Object.assign(new Error("已經有叫這個名稱的帳號"), { code: 400 });
    mkdirSync(dir, { recursive: true });
  }
  const childEnv = { ...process.env };
  if (dir && envVar) childEnv[envVar] = dir;
  spawn("cmd.exe", ["/C", "start", "", "cmd.exe", "/K", cmd], {
    env: childEnv,
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  }).unref();
  return dir ?? home;
}

function buildDiagnosticsText() {
  const ts = getTailscaleState();
  const tsIp = getTailscaleIp();
  const activePort = currentPort;
  const mobileDesc = state.settings.mobileEnabled === false
    ? "off"
    : (tsIp ? `http://${tsIp}:${activePort}` : `http://127.0.0.1:${activePort} (no Tailscale)`);
  const lines = [
    `T3 DeskCat 0.2.0 (Web Edition · node ${process.version})`,
    `OS: ${platform()} ${arch()}`,
    `Phone page: ${mobileDesc}`,
    `Tailscale: installed=${ts.installed} connected=${ts.connected}`,
    "",
  ];
  const srcById = new Map(state.discovered.map((a) => [a.id, shortenHome(a.filePath)]));
  if (state.snapshot) {
    const now = nowSec();
    lines.push(`Accounts (${state.snapshot.accounts.length}):`);
    for (const a of state.snapshot.accounts) {
      const age = a.updatedAt > 0 ? ` age=${Math.max(0, now - a.updatedAt)}s` : "";
      const err = a.error ? ` (${a.error})` : "";
      lines.push(`  ${a.id} [${a.plan ?? ""}] status=${a.status}${age}${err} <- ${srcById.get(a.id) ?? "?"}`);
    }
    const extra = state.settings.extraAccountDirs ?? [];
    if (extra.length) lines.push(`Extra folders: ${extra.join("; ")}`);
  } else {
    lines.push("Accounts: no snapshot yet");
  }
  if (existsSync(LOG_PATH)) {
    try {
      const logLines = readFileSync(LOG_PATH, "utf8").split(/\r?\n/).filter(Boolean);
      lines.push("", "Log (last 40 lines):", ...logLines.slice(-40));
    } catch {}
  }
  return lines.join("\n");
}

setPriceOverrides(state.settings.modelPrices);

/** 最新一筆對話紀錄的時間：用這一輪刷新掃好的結果；掃描沒涵蓋到的帳號才退回同步走訪。 */
function activityTsOf(acc) {
  return state.transcripts?.has(acc.id) ? state.transcripts.activityTs(acc.id) : recentActivityTs(acc);
}

function buildSnapshot(accounts, now) {
  const s = state.settings;
  const forecasts = {};
  const burnRates = {};
  for (const acc of accounts) {
    const fc = computeForecast(acc, state.history, now);
    if (fc) forecasts[acc.id] = fc;
    const br = computeBurnRate(acc, state.history, now);
    if (br != null) burnRates[acc.id] = br;
  }
  const picks = s.showPicks === false ? [] : computePicks(accounts, s, forecasts, now);
  const overallScore = computeOverallScore(accounts, s);
  const mood = overallScore >= s.workingThreshold ? "working" : overallScore >= s.sleepingThreshold ? "sweating" : "sleeping";
  const visible = accounts.filter((a) => !isHidden(s, a.id));
  const offline = visible.length > 0 && visible.every((a) => a.status !== "ok" && a.status !== "idle");

  return {
    accounts: accounts.map(a => ({ ...a, dispatchStatus: state.dispatchBlocked?.get(a.id) })),
    picks,
    overallScore,
    mood,
    tooltipText: `T3 DeskCat Web · ${overallScore}%`,
    quotaHint: state.quotaHint,
    dispatchPause: state.dispatchPause,
    upcoming: state.upcoming,
    lastRefreshedAt: now,
    settings: s,
    offline,
    forecasts,
    usageToday: state.usageToday,
    usageSummary: state.usageSummary,
    agyProfileSignedIn: state.agyProfileSignedIn,
    buildId: currentBuildId(),
    burnRates,
  };
}

async function runRefresh(reason = "scheduled") {
  if (state.refreshPromise) {
    if (reason === "scheduled" && state.snapshot) return state.snapshot;
    return state.refreshPromise;
  }
  const p = _doRefresh(reason).finally(() => {
    state.refreshPromise = null;
  });
  state.refreshPromise = p;
  return p;
}

async function _doRefresh(reason) {
  const now = nowSec();
  // Reload settings if edited externally while running (a locked/corrupt file keeps the in-memory copy).
  reloadSettingsIfChanged();
  setPriceOverrides(state.settings.modelPrices);

  const lifecycle = discoverAccountLifecycle(state.settings.extraAccountDirs, { now });
  const allDiscovered = lifecycle.accounts;
  state.allDiscovered = allDiscovered;
  const ignoredSet = new Set(Array.isArray(state.settings.ignoredAccounts) ? state.settings.ignoredAccounts : []);
  // Read once per refresh; defensive guard against concurrent T3 settings edits.
  const t3Disabled = t3DisabledInstanceIds();
  const inactiveIds = new Set([...lifecycle.excludedIds, ...ignoredSet]);
  const discovered = [];
  for (const acc of allDiscovered) {
    if (ignoredSet.has(acc.id)) continue;
    if (acc.t3InstanceId && t3Disabled.has(acc.t3InstanceId)) {
      inactiveIds.add(acc.id);
      continue;
    }
    discovered.push(acc);
  }
  state.discovered = discovered;

  const idKey = discovered.map((a) => a.id).join(",");
  if (idKey !== state.loggedIds) {
    state.loggedIds = idKey;
    logLine(`discovered ${discovered.length} account(s): ${discovered.map((a) => a.id).join(", ")}`);
  }

  // 每一輪只走訪一次對話紀錄目錄（非同步），用量掃描與活躍偵測共用這份結果。
  const sources = discovered.map(usageSourceOf);
  try {
    state.transcripts = await scanTranscripts(sources);
  } catch (err) {
    state.transcripts = null;
    logLine(`transcript scan error: ${err.message}`);
  }

  // Incremental token usage scan (at most every 20s unless startup/manual).
  if (reason === "startup" || reason === "manual" || now - state.lastUsageScan >= 20) {
    try {
      const scan = state.transcripts;
      const snap = state.ledger.computeSnapshot(sources, now, scan ? (src, sinceMs) => scan.usageFiles(src, sinceMs) : undefined);
      state.usageToday = snap.today;
      state.usageSummary = snap.summary;
      state.lastUsageScan = now;
    } catch (err) {
      logLine(`usage scan error: ${err.message}`);
    }
  }

  const credChanged = new Set();
  for (const acc of discovered) {
    // Antigravity reads T3's usage cache; no credential file is watched for it.
    if (acc.provider === "antigravity") continue;
    const stamp = credStamp(acc);
    if (stamp) {
      const prev = state.credStamps.get(acc.id);
      state.credStamps.set(acc.id, stamp);
      const credMtime = Math.floor((Number(stamp.split(":")[0]) || 0) / 1000);
      const lastAttempt = state.cache.last_attempt[acc.id] ?? 0;
      const refreshedOffline = !prev && state.cache.isKnownExpired(acc.id) && credMtime > lastAttempt;
      if ((prev && prev !== stamp) || refreshedOffline) {
        credChanged.add(acc.id);
        state.cache.clearExpired(acc.id);
      }
    }
  }

  const results = new Map();
  const claudeDue = [];
  const codexDue = [];
  state.agyProfileSignedIn = Object.fromEntries(
    discovered.filter((acc) => acc.kind === "antigravity").map((acc) => [acc.id, hasProfileSignin(acc.id)]),
  );

  for (const acc of discovered) {
    const placeholder = {
      id: acc.id,
      provider: acc.provider,
      name: acc.name,
      plan: null,
      effectiveRemaining: 0,
      primaryWindows: [],
      extraWindows: [],
      status: "error",
      error: "尚未更新",
      updatedAt: now,
    };

    if (isHidden(state.settings, acc.id)) {
      results.set(acc.id, state.cache.skipped(acc.id, placeholder, now));
      continue;
    }

    // Zero-network local cache checks for Claude, Codex & T3 Antigravity instances.
    if (acc.provider === "claude") {
      const localQ = readLocalClaudeQuota(acc.id, acc.name, acc.filePath, state.cache.lastGoodUpdatedAt(acc.id), now);
      if (localQ) {
        results.set(acc.id, state.cache.reconcile(localQ, null, now));
        continue;
      }
    } else if (acc.provider === "codex") {
      // Local logs are display-only on cold start. They never skip an official probe.
      if (!state.cache.last_good[acc.id] && !state.cache.isKnownExpired(acc.id)) {
        const localQ = readLocalCodexQuota(acc.id, acc.name, acc.configDir, 0, now);
        if (localQ) state.cache.reconcile(localQ, null, now);
      }
    } else if (acc.provider === "antigravity") {
      const t3 = acc.kind === "antigravity" ? (await fetchAntigravityQuota(acc)).quota : null;
      if (t3?.status === "expired") {
        state.cache.clearLastGood(acc.id);
        state.agyT3CacheUpdatedAt.delete(acc.id);
        results.set(acc.id, state.cache.reconcile(t3, null, now));
        continue;
      }
      const observed = readAntigravityObservation(CONFIG_DIR, acc.id, acc.name, now);
      const t3WithWindows = t3 && (t3.primaryWindows.length || t3.extraWindows.length) ? { ...t3, quotaSource: "t3_cache" } : null;
      state.agyT3CacheUpdatedAt.set(acc.id, t3WithWindows?.updatedAt ?? 0);
      const chosen = observed && (!t3WithWindows || observed.updatedAt >= t3WithWindows.updatedAt)
        ? observed
        : t3WithWindows;
      const retained = historicalAntigravityQuota(state.cache.last_good[acc.id], acc.name, now);
      if (chosen?.status === "ok" && (!retained || chosen.updatedAt >= retained.updatedAt)) {
        results.set(acc.id, state.cache.reconcile(chosen, null, now));
      } else {
        results.set(acc.id, chosen && (!retained || chosen.updatedAt >= retained.updatedAt)
          ? chosen
          : retained ?? t3 ?? { ...placeholder, status: "idle" });
      }
      continue;
    }

    const isChanged = effectiveCredChanged(acc.provider, credChanged.has(acc.id));
    if (reason === "discover" && !isChanged && (state.cache.last_good[acc.id] || state.cache.isKnownExpired(acc.id))) {
      results.set(acc.id, state.cache.skipped(acc.id, placeholder, now));
      continue;
    }

    if (state.cache.isKnownExpired(acc.id) && !isChanged && reason !== "manual" && reason !== "startup") {
      results.set(acc.id, state.cache.skipped(acc.id, placeholder, now));
      continue;
    }

    const active = now - activityTsOf(acc) <= ACTIVE_WINDOW_SECS;
    const resetPassed = state.cache.hasPassedReset(acc.id, now);
    const minInterval = minIntervalFor({
      provider: acc.provider,
      reason,
      active,
      credChanged: isChanged,
      resetPassed,
      claudeMinIntervalSecs: state.settings.claudeMinIntervalSecs,
    });
    const allowRetryErrors = reason === "manual" || reason === "startup" || isChanged;
    const shouldFetch = state.cache.mayFetch(acc.id, now, minInterval, allowRetryErrors);

    if (!shouldFetch) {
      results.set(acc.id, state.cache.skipped(acc.id, placeholder, now));
      continue;
    }

    if (acc.provider === "claude") claudeDue.push(acc);
    else codexDue.push(acc);
  }

  // Run Claude sequentially (gentle spacing to avoid 429).
  for (let i = 0; i < claudeDue.length; i++) {
    const acc = claudeDue[i];
    if (i > 0) await new Promise((r) => setTimeout(r, 400));
    const ts = nowSec();
    const out = await fetchClaudeQuota(acc);
    if (out.networkHit) state.cache.noteAttempt(acc.id, ts);
    if (out.quota.status === "cooldown") {
      logLine(`quota rate-limited id=${acc.id} retry_after=${out.retryAfterSecs}`);
    }
    results.set(acc.id, state.cache.reconcile(out.quota, out.retryAfterSecs, ts));
  }

  const runCodexPool = async () => {
    let nextIdx = 0;
    const workerCount = Math.min(2, codexDue.length);
    await Promise.all(
      Array.from({ length: workerCount }, async (_, workerIdx) => {
        if (workerIdx > 0) await new Promise((r) => setTimeout(r, 200));
        while (nextIdx < codexDue.length) {
          const acc = codexDue[nextIdx++];
          const ts = nowSec();
          const out = await fetchCodexQuota(acc);
          if (out.networkHit) state.cache.noteAttempt(acc.id, ts);
          results.set(acc.id, state.cache.reconcile(out.quota, out.retryAfterSecs, nowSec(), out.apiAllowed));
        }
      }),
    );
  };

  await runCodexPool();

  for (const acc of discovered) {
    const res = results.get(acc.id);
    if (!res || res.status === "expired" || res.t3Disabled) {
      inactiveIds.add(acc.id);
    }
  }
  state.inactiveAccountIds = inactiveIds;

  const accounts = filterLiveAccounts(results, discovered);
  const liveIds = new Set(accounts.map((a) => a.id));
  // Keep `last_expired` / `last_attempt` entries for accounts still on disk with valid local expiry
  // so 401-revoked credentials stay throttled instead of re-hitting APIs every 30s (their `last_good`
  // is already dropped on `reconcile`). Everything removed/disabled/logged-out/locally-expired is purged.
  const keepCacheIds = new Set(discovered.map((a) => a.id));
  const liveDiscovered = discovered.filter((a) => liveIds.has(a.id));
  state.discovered = liveDiscovered;
  const discoveredById = new Map(liveDiscovered.map((a) => [a.id, a]));

  const doneTs = nowSec();
  const liveIdentities = new Map(liveDiscovered.map((a) => [a.id, a.canonicalId ?? null]));
  state.cache.prune(keepCacheIds);
  state.history.reconcileAccounts(liveIdentities, doneTs);
  state.notifyState.pruneAccounts(liveIds);
  agyRefresher.pruneAccounts(liveIds);
  for (const id of Array.from(state.credStamps.keys())) {
    if (!keepCacheIds.has(id)) state.credStamps.delete(id);
  }
  for (const id of Array.from(state.agyT3CacheUpdatedAt.keys())) {
    if (!liveIds.has(id)) state.agyT3CacheUpdatedAt.delete(id);
  }
  state.agyProfileSignedIn = Object.fromEntries(
    Object.entries(state.agyProfileSignedIn).filter(([id]) => liveIds.has(id)),
  );
  state.usageToday = Object.fromEntries(Object.entries(state.usageToday).filter(([id]) => liveIds.has(id)));
  state.usageSummary = Object.fromEntries(Object.entries(state.usageSummary).filter(([id]) => liveIds.has(id)));

  for (const acc of accounts) {
    if (acc.status === "ok") {
      state.history.record(acc.id, doneTs, acc.effectiveRemaining);
      for (const w of acc.primaryWindows ?? []) {
        if (!w.label.includes(" ")) state.history.record(`${acc.id}|${w.label}`, doneTs, w.remainingPercent);
      }
    }
  }
  state.history.prune(doneTs);

  state.cache.save();
  state.history.save();
  writeQuotaContract(accounts, discoveredById, state.cache, doneTs);
  state.activeAccountId = detectActiveAccountId(liveDiscovered, doneTs);
  if (reason === "scheduled" || reason === "startup") {
    const providers = new Set(accounts.filter(a=>!isHidden(state.settings,a.id)).map(a=>a.provider));
    await resetSources.refresh(providers, doneTs).catch(()=>logLine("reset source cache unavailable"));
  }
  const checkedAt = nowSec();
  evaluateNotifications(accounts, checkedAt, await updateSmartQuota(accounts, discoveredById, checkedAt, true));

  state.snapshot = buildSnapshot(accounts, doneTs);
  if (reason === "scheduled" || reason === "startup") {
    void triggerAgyActivityRefresh("scheduled").catch((e) => logLine(`agy activity refresh error: ${e.message}`));
  }
  return state.snapshot;
}

// ============================================================================
// HTTP server (exact route parity with src-tauri/src/mobile.rs)
// ============================================================================

function legacyMobileView(snap) {
  const s = snap.settings ?? {};
  const order = Array.isArray(s.accountOrder) ? s.accountOrder : [];
  const visible = snap.accounts
    .map((a, i) => ({ a, r: order.includes(a.id) ? order.indexOf(a.id) : order.length + i }))
    .filter(({ a }) => !isHidden(s, a.id))
    .sort((x, y) => x.r - y.r)
    .map(({ a }) => a);
  const accounts = visible.map((a) => ({
    id: a.id,
    provider: a.provider,
    name: displayName(s, a),
    plan: a.plan,
    status: a.status,
    error: a.error,
    updatedAt: a.updatedAt,
    windows: (a.primaryWindows ?? []).map((w) => ({ label: w.label, remainingPercent: w.remainingPercent, resetAt: w.resetAt })),
    extraWindows: (a.extraWindows ?? []).map((w) => ({ label: w.label, remainingPercent: w.remainingPercent, resetAt: w.resetAt })),
    forecast: s.showForecast ? (snap.forecasts?.[a.id] ?? null) : null,
    usage: s.showUsageStats ? (snap.usageToday?.[a.id] ?? null) : null,
  }));
  const avatars = {};
  const prefs = isPlainObject(s.accountPrefs) ? s.accountPrefs : {};
  for (const [id, pref] of Object.entries(prefs)) {
    if (!isHidden(s, id) && pref?.avatar) avatars[id] = pref.avatar;
  }
  return {
    updatedAt: snap.lastRefreshedAt,
    offline: snap.offline,
    overallScore: snap.overallScore,
    usageDisplay: s.usageDisplay ?? "remaining",
    resetFormat: s.resetFormat ?? "relative",
    refreshIntervalSecs: s.refreshIntervalSecs ?? 60,
    workingThreshold: s.workingThreshold ?? 70,
    sleepingThreshold: s.sleepingThreshold ?? 20,
    picks: s.showPicks ? snap.picks : [],
    dispatchPause: snap.dispatchPause,
    accounts,
    totalCostUsd: s.showUsageStats ? accounts.reduce((sum, a) => sum + (a.usage?.costUsd ?? 0), 0) : null,
    hidden: snap.accounts.length - visible.length,
    avatars,
  };
}

/** 每個回應對應的請求：`send()` 要看 Accept-Encoding／If-None-Match，但呼叫點只拿得到 res。 */
const requestOf = new WeakMap();
const staticCache = createStaticCache();

function send(res, status, contentType, body, opts) {
  return sendBody(requestOf.get(res), res, status, contentType, body, opts);
}

/** 送 dist 裡的檔案：HTML 每次向 server 確認（ETag／304），雜湊檔名的 assets 永久快取。 */
function sendStaticFile(res, full, { immutable = false } = {}) {
  const contentType = MIME[extname(full)] ?? "application/octet-stream";
  const entry = staticCache.get(full, contentType);
  if (!entry) return send(res, 404, "text/plain", "not found");
  // 檔案在，但被鎖住讀不到、手上也沒有上一份：請用戶端稍後再試，不要回 500 或假的 404
  if (entry.unavailable) return send(res, 503, "text/plain; charset=utf-8", "temporarily unavailable, retry shortly");
  return send(res, 200, contentType, entry.buf, {
    cacheControl: immutable ? IMMUTABLE_CACHE : "no-cache",
    etag: entry.etag,
    encoded: entry.encoded,
  });
}

function readBody(req) {
  return new Promise((resolveBody, rejectBody) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > MAX_BODY) {
        rejectBody(Object.assign(new Error("too large"), { code: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", rejectBody);
  });
}

async function handleInvoke(cmd, args, ctx = {}) {
  const isLoopback = Boolean(ctx.isLoopback);
  const requireLoopback = () => {
    if (!isLoopback) throw Object.assign(new Error("desktop only"), { code: 403 });
  };
  const decorateSnapshot = (snap) => {
    if (!snap) return snap;
    const canRefreshOfficialAgy = dispositions.canRefreshQuota({ isLoopback, headers: ctx.headers });
    // `settings` and `settingsRev` always describe the same saved state (a snapshot built before an
    // external settings.json edit was picked up must not pair old settings with the new rev).
    const settingsRev = state.settingsRev;
    const settings = state.settings;
    return isLoopback
      ? { ...snap, settings, settingsRev, canRefreshOfficialAgy, petPrivacyShield: Date.now() < (state.petPrivacyShieldUntil ?? 0) }
      : { ...snap, settings, settingsRev, canRefreshOfficialAgy };
  };

  if (cmd === "get_snapshot") {
    const base = state.snapshot ?? (await runRefresh("startup"));
    return decorateSnapshot(base);
  }
  if (cmd === "get_omnikit_warroom") {
    return await getWarRoom();
  }
  if (cmd === "refresh_omnikit_warroom") {
    requireLoopback(); // spawns the local OmniKit collector
    return await refreshWarRoom();
  }
  const currentCockpitExclusions = () =>
    buildCockpitExclusions({
      t3Disabled: t3DisabledInstanceIds(),
      inactiveIds: state.inactiveAccountIds,
      ignoredIds: state.settings.ignoredAccounts,
    });
  if (cmd === "get_omnikit_cockpit") {
    noteCockpitActivity(); // 有人開指揮台：先在背景把 Doctor／工作台／分派統計暖起來
    return await getOmniKitCockpit({ excludedAccounts: currentCockpitExclusions() });
  }
  if (cmd === "refresh_omnikit_cockpit") {
    requireLoopback();
    return await refreshOmniKitCockpit({ excludedAccounts: currentCockpitExclusions() });
  }
  if (cmd === "get_omnikit_doctor") {
    return await getOmniKitDoctor({ force: isLoopback && Boolean(args?.force) });
  }
  if (cmd === "fix_omnikit_doctor") {
    requireLoopback();
    return await fixOmniKitDoctor();
  }
  if (cmd === "get_omnikit_workbench") {
    return await getOmniKitWorkbench({ force: isLoopback && Boolean(args?.force) });
  }
  if (cmd === "get_omnikit_dispatch_stats") {
    return await getOmniKitDispatchStats({ force: isLoopback && Boolean(args?.force) });
  }
  if (cmd === "get_omnikit_dispositions") {
    return dispositions.list({ isLoopback, headers: ctx.headers });
  }
  if (cmd === "set_omnikit_disposition") {
    // Remote writes need the desktop-issued pairing token; it only unlocks this one command.
    const snap = await cockpitReader.read();
    return dispositions.apply(args ?? {}, { isLoopback, headers: ctx.headers, attentionQueue: snap?.attention_queue });
  }
  if (cmd === "get_mobile_action_pairing") {
    requireLoopback();
    return dispositions.pairingStatus();
  }
  if (cmd === "create_mobile_action_pairing") {
    requireLoopback();
    const ip = boundTsIp || getTailscaleIp();
    if (!ip) throw Object.assign(new Error("找不到 Tailscale 位址，無法產生手機配對連結"), { code: 503 });
    const pairing = dispositions.createPairing();
    const url = `http://${ip}:${currentPort}/cockpit.html#pair=${pairing.token}`;
    const qrSvg = await QRCode.toString(url, { type: "svg", margin: 2, width: 168, color: { dark: "#000000", light: "#ffffff" } });
    return { ...pairing, url, qrSvg };
  }
  if (cmd === "revoke_mobile_action_pairing") {
    requireLoopback();
    return dispositions.revokePairing();
  }
  if (cmd === "search_omnikit_mem") {
    return await searchOmniKitMem({ projectId: args?.projectId, query: args?.query });
  }
  if (cmd === "launch_omnikit_worktree") {
    requireLoopback();
    return await launchOmniKitWorktree(args ?? {});
  }
  if (cmd === "retire_legacy_cockpit_server") {
    requireLoopback();
    return await retireLegacyCockpitServer();
  }
  if (cmd === "set_omnikit_thread_deferred") {
    requireLoopback();
    return await setOmniKitThreadDeferred(args ?? {});
  }
  if (cmd === "save_omnikit_preview_decision") {
    requireLoopback();
    return await saveOmniKitPreviewDecision(args ?? {});
  }
  if (cmd === "open_omnikit_preview_windows") {
    requireLoopback();
    return await openOmniKitPreviewWindows(args ?? {}, { serverPort: currentPort });
  }
  if (cmd === "set_pet_privacy_shield") {
    requireLoopback();
    const active = Boolean(args?.active);
    state.petPrivacyShieldUntil = active ? Date.now() + 180_000 : 0;
    return { ok: true, active };
  }
  if (cmd === "open_cockpit") {
    requireLoopback();
    const q = new URLSearchParams({ host: "desktop" });
    if (typeof args?.tab === "string" && /^[a-z0-9_-]{1,24}$/i.test(args.tab)) q.set("tab", args.tab);
    if (typeof args?.projectId === "string" && /^[a-z0-9._-]{1,64}$/i.test(args.projectId)) q.set("project", args.projectId);
    if (typeof args?.specId === "string" && /^[a-z0-9._-]{1,80}$/i.test(args.specId)) q.set("spec", args.specId);
    if (typeof args?.nextAc === "string" && args.nextAc.trim()) q.set("ac", args.nextAc.trim().slice(0, 80));
    const targetUrl = `http://127.0.0.1:${currentPort}/cockpit.html?${q.toString()}`;
    if (process.platform === "win32") {
      const edgeCandidates = [
        join(process.env["ProgramFiles(x86)"] || "C:/Program Files (x86)", "Microsoft/Edge/Application/msedge.exe"),
        join(process.env.ProgramFiles || "C:/Program Files", "Microsoft/Edge/Application/msedge.exe"),
        join(process.env.LOCALAPPDATA || "", "Microsoft/Edge/Application/msedge.exe"),
      ];
      const edge = edgeCandidates.find((p) => p && existsSync(p));
      if (edge) {
        spawn(edge, [`--app=${targetUrl}`], { detached: true, stdio: "ignore", windowsHide: true }).unref();
        return { ok: true, url: targetUrl };
      }
      spawn("explorer.exe", [targetUrl], { detached: true, stdio: "ignore", windowsHide: true }).unref();
      return { ok: true, url: targetUrl };
    }
    const opener = process.platform === "darwin" ? "open" : "xdg-open";
    spawn(opener, [targetUrl], { detached: true, stdio: "ignore" }).unref();
    return { ok: true, url: targetUrl };
  }
  if (cmd === "open_omnikit_url") {
    requireLoopback();
    const safe = safeOpenUrl(args?.url);
    if (!safe) throw Object.assign(new Error("blocked url"), { code: 400 });
    const opener = process.platform === "win32" ? "explorer.exe" : process.platform === "darwin" ? "open" : "xdg-open";
    spawn(opener, [safe], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    return null;
  }
  if (cmd === "get_settings") {
    return state.settings;
  }
  if (cmd === "refresh_now") {
    const snap = await runRefresh("manual");
    if (dispositions.canRefreshQuota({ isLoopback, headers: ctx.headers })) {
      const batch = await triggerAgyActivityRefresh("manual").catch((e) => {
        logLine(`manual agy smart refresh error: ${e.message}`);
        return { updated: [] };
      });
      if (batch.updated.length > 0) {
        if (state.refreshPromise) await state.refreshPromise.catch(() => {});
        return decorateSnapshot(await runRefresh("discover"));
      }
    }
    return decorateSnapshot(snap);
  }
  if (cmd === "rescan_accounts") {
    return decorateSnapshot(await runRefresh("discover"));
  }
  if (cmd === "usage_report") {
    const period = typeof args?.period === "string" ? args.period : "week";
    return state.ledger.report(period);
  }
  if (cmd === "account_sources") {
    const out = {};
    for (const a of state.allDiscovered.length ? state.allDiscovered : state.discovered) {
      out[a.id] = shortenHome(a.filePath);
    }
    return out;
  }
  if (cmd === "ignored_accounts") {
    requireLoopback();
    const ids = Array.isArray(state.settings.ignoredAccounts) ? state.settings.ignoredAccounts : [];
    const byId = new Map((state.allDiscovered.length ? state.allDiscovered : state.discovered).map((a) => [a.id, a]));
    return ids.map((id) => {
      const d = byId.get(id);
      const prov = d?.provider ?? (id.startsWith("codex:") ? "codex" : id.startsWith("ag:") ? "antigravity" : "claude");
      const rawName = d?.name ?? id.replace(/^[^:]+:/, "");
      const alias = state.settings?.accountPrefs?.[id]?.alias;
      return {
        id,
        provider: prov,
        name: typeof alias === "string" && alias.trim() ? alias.trim() : rawName,
        source: d ? shortenHome(d.filePath) : null,
      };
    });
  }
  if (cmd === "mobile_status") {
    if (state.settings.mobileEnabled === false) {
      return { url: null, error: null };
    }
    const ts = getTailscaleIp();
    return {
      url: ts ? `http://${ts}:${currentPort}` : null,
      error: ts ? null : "找不到 Tailscale：請確認已安裝並登入 Tailscale",
    };
  }
  if (cmd === "tailscale_state") {
    requireLoopback();
    return getTailscaleState();
  }
  if (cmd === "qr_svg") {
    requireLoopback();
    const text = String(args?.text ?? "").trim();
    if (!text) throw Object.assign(new Error("missing text"), { code: 400 });
    return await QRCode.toString(text, {
      type: "svg",
      margin: 2,
      width: 168,
      color: { dark: "#000000", light: "#ffffff" },
    });
  }
  if (cmd === "diagnostics") {
    requireLoopback();
    return buildDiagnosticsText();
  }
  if (cmd === "open_target") {
    requireLoopback();
    return openDesktopTarget(String(args?.target ?? ""));
  }
  if (cmd === "pick_folder") {
    requireLoopback();
    return await pickLocalFolder();
  }
  if (cmd === "add_account_login") {
    requireLoopback();
    return launchAddAccountLogin(String(args?.provider ?? ""), String(args?.name ?? ""));
  }
  if (cmd === "test_notification") {
    requireLoopback();
    sendDesktopNotification("T3 DeskCat 測試通知", "通知功能正常運作，達到門檻時會在這裡提醒你。");
    return null;
  }
  if (cmd === "hotkey_status") {
    requireLoopback();
    return state.hotkeyError;
  }
  if (cmd === "report_hotkey_status") {
    requireLoopback();
    state.hotkeyError = typeof args?.error === "string" && args.error.trim() ? args.error.trim() : null;
    return null;
  }
  if (cmd === "set_panel_pinned") {
    requireLoopback();
    const pinned = Boolean(args?.pinned);
    await updateSettingsAtomically((cur) => ({ ...cur, panelPinned: pinned }));
    if (state.snapshot) state.snapshot = buildSnapshot(state.snapshot.accounts, nowSec());
    return null;
  }
  if (cmd === "hide_panel") {
    requireLoopback();
    return null;
  }
  if (cmd === "clear_custom_images") {
    requireLoopback();
    await updateSettingsAtomically((cur) => ({
      ...cur,
      customImageWorking: null,
      customImageSweating: null,
      customImageSleeping: null,
    }));
    if (state.snapshot) state.snapshot = buildSnapshot(state.snapshot.accounts, nowSec());
    return decorateSnapshot(state.snapshot ?? (await runRefresh("startup")));
  }
  if (cmd === "get_activity") {
    requireLoopback();
    return { activeAccountId: state.activeAccountId };
  }
  if (cmd === "agy_connect_start") {
    requireLoopback();
    const accountId = String(args?.accountId ?? "");
    if (!state.allDiscovered.some((account) => account.id === accountId && account.kind === "antigravity")) {
      throw Object.assign(new Error("找不到這個 Antigravity 帳號"), { code: 400 });
    }
    return agyConnect.start(accountId);
  }
  if (cmd === "agy_connect_update") {
    requireLoopback();
    const action = args?.action;
    const view = agyConnect.update(args?.flowId, action, args?.code);
    if (view.phase === "connected" && action === "status") {
      await runRefresh("discover").catch(() => {});
    }
    return view;
  }
  if (cmd === "refresh_official_agy_quota") {
    dispositions.authorizeQuotaRefresh({ isLoopback, headers: ctx.headers });
    const accountId = String(args?.accountId ?? "");
    const found = state.discovered.find((a) => a.id === accountId && a.kind === "antigravity");
    const home = found && !isHidden(state.settings, accountId) && hasProfileSignin(accountId) && profileHomeForAccount(accountId);
    if (!home) {
      throw Object.assign(new Error("請先連結這個 Google 帳號"), { code: 400 });
    }
    if (found.t3InstanceId && t3DisabledInstanceIds().has(found.t3InstanceId)) {
      throw Object.assign(new Error("T3 已停用這個實例，不查詢額度"), { code: 403 });
    }
    const res = await agyRefresher.runSingleManual(
      accountId,
      () => probeAndSaveOfficialAgy(found, home),
      { activityTs: activityTsOf(found) },
    );
    if (!res.ok) {
      const code = res.status === "conflict" ? 409 : res.status === "cooldown" ? 429 : 503;
      throw Object.assign(new Error(res.error || "官方未回傳額度"), { code });
    }
    if (state.refreshPromise) {
      // A refresh that started before the file write may still have the previous reading.
      await state.refreshPromise.catch(() => {});
    }
    return decorateSnapshot(await runRefresh("discover"));
  }
  if (cmd === "view_official_agy_quota") {
    requireLoopback();
    const accountId = String(args?.accountId ?? "");
    const found = state.allDiscovered.find((account) => account.id === accountId && account.kind === "antigravity");
    if (found?.t3InstanceId && t3DisabledInstanceIds().has(found.t3InstanceId)) {
      throw Object.assign(new Error("T3 已停用這個實例，不查詢額度"), { code: 403 });
    }
    const home = found && hasProfileSignin(accountId) && profileHomeForAccount(accountId);
    const exe = home && findAgy();
    if (!home || !exe || process.platform !== "win32") {
      throw Object.assign(new Error("請先連結這個 Google 帳號"), { code: 400 });
    }
    const env = {
      ...buildIsolatedEnv(home),
      DESKCAT_LOGIN_EXE: exe,
      DESKCAT_AGY_NODE: process.execPath,
      DESKCAT_AGY_STATUSLINE: join(REPO_ROOT, "scripts", "agy-quota-statusline.mjs"),
      DESKCAT_AGY_OBSERVATION_DIR: CONFIG_DIR,
      DESKCAT_AGY_OBSERVATION_ID: accountId,
    };
    await new Promise((resolveSpawn, reject) => {
      const child = spawn("cmd.exe", ["/c", "start", "Antigravity Models and Quota", "powershell.exe", "-NoProfile", "-File",
        join(REPO_ROOT, "scripts", "agy-view-quota.ps1")], { env, cwd: home, stdio: "ignore" });
      child.once("error", reject);
      child.once("close", (code) => code === 0 ? resolveSpawn() : reject(new Error("無法開啟官方額度畫面")));
    });
    return null;
  }
  if (cmd === "launch_agy_profile_login") {
    requireLoopback();
    const accountId = String(args?.accountId ?? "").trim();
    if (!accountId || !accountId.startsWith("ag:")) {
      throw Object.assign(new Error("不支援的帳號識別碼"), { code: 400 });
    }
    const found = state.allDiscovered.find((a) => a.id === accountId);
    const label = state.settings.accountPrefs?.[accountId]?.alias?.trim() || found?.name || accountId;
    return await launchAgyProfileLogin(accountId, label);
  }
  if (cmd === "clear_agy_profile_login") {
    requireLoopback();
    const accountId = String(args?.accountId ?? "").trim();
    if (!accountId || !accountId.startsWith("ag:") || accountId === "ag:agy") {
      throw Object.assign(new Error("不支援的帳號識別碼"), { code: 400 });
    }
    if (agyRefresher.isBusy(accountId)) {
      throw Object.assign(new Error("官方額度查詢進行中，請稍候再試"), { code: 409 });
    }
    clearAgyProfileLogin(accountId);
    agyRefresher.clearAccount(accountId);
    state.cache.clearLastGood(accountId);
    state.cache.clearExpired(accountId);
    state.cache.save();
    return decorateSnapshot(await runRefresh("manual"));
  }
  if (cmd === "get_hud_data") {
    requireLoopback();
    const snap = state.snapshot ?? (await runRefresh("startup"));
    const now = nowSec();
    const hudPicks = computeHudPicks(snap.accounts, state.settings, snap.forecasts ?? {}, now);
    const byId = new Map(snap.accounts.map((a) => [a.id, a]));
    const items = hudPicks.map((pk) => {
      const acc = byId.get(pk.accountId);
      const plainWins = (acc?.primaryWindows ?? []).filter((w) => !w.label.includes(" ")).slice(0, 2);
      return {
        accountId: pk.accountId,
        provider: pk.provider,
        name: pk.accountName,
        effectiveRemaining: pk.effectiveRemaining,
        tag: pk.tag,
        windows: plainWins.map((w) => ({ label: w.label, remainingPercent: w.remainingPercent, resetAt: w.resetAt })),
      };
    });
    return {
      settings: state.settings,
      overallScore: snap.overallScore,
      mood: snap.mood,
      activeAccountId: state.activeAccountId,
      items,
      dispatchPause: snap.dispatchPause,
      quotaHint: snap.upcoming?.summary || snap.quotaHint,
      quotaDetails: [snap.upcoming?.summary, ...((snap.upcoming?.notices ?? []).map(n=>n.text)),
        snap.upcoming?.errors, snap.quotaHint].filter(Boolean).join("\n"),
    };
  }
  if (cmd === "update_settings") {
    // Preferred: `{ patch }` = only the keys this client changed (P2-3). Legacy: `{ newSettings }`
    // (partial objects merge the same way; full objects from old clients still replace every key).
    const patch = args?.patch;
    const next = args?.newSettings;
    if (!isPlainObject(patch) && !isPlainObject(next)) {
      throw Object.assign(new Error("missing or invalid patch / newSettings"), { code: 400 });
    }
    let prevAutostart, prevMobile, prevPort, prevAgyRefreshSecs, prevIgnored;
    const merged = await updateSettingsAtomically((diskBase) => {
      prevAutostart = Boolean(state.settings.launchAtStartup);
      prevMobile = state.settings.mobileEnabled !== false;
      prevPort = validPort(state.settings.mobilePort, currentPort);
      prevAgyRefreshSecs = normalizeAgyActiveRefreshSecs(state.settings.agyActiveRefreshSecs);
      prevIgnored = new Set(Array.isArray(state.settings.ignoredAccounts) ? state.settings.ignoredAccounts : []);
      const basePort = validPort(diskBase.mobilePort, currentPort);
      return isPlainObject(patch)
        ? applySettingsPatch(diskBase, patch, { isLoopback, defaultPort: basePort }).settings
        : mergeSettingsUpdate(diskBase, next, { isLoopback, defaultPort: basePort });
    });
    setPriceOverrides(merged.modelPrices);
    if (isLoopback) {
      if (Boolean(merged.launchAtStartup) !== prevAutostart) {
        syncAutostartShortcut(Boolean(merged.launchAtStartup));
      }
      const nextPort = validPort(merged.mobilePort, currentPort);
      if (nextPort !== currentPort && !process.env.DESKCAT_PORT) {
        setTimeout(() => {
          void rebindListeners(nextPort);
        }, 60);
      } else if ((merged.mobileEnabled !== false) !== prevMobile) {
        syncTailscaleListener();
      }
      if (merged.agyActiveRefreshSecs > 0 && merged.agyActiveRefreshSecs !== prevAgyRefreshSecs) {
        void triggerAgyActivityRefresh("scheduled").catch((e) => logLine(`agy activity refresh error: ${e.message}`));
      }
    }
    const nextIgnored = new Set(merged.ignoredAccounts);
    const restoredAny = Array.from(prevIgnored).some((id) => !nextIgnored.has(id));
    const addedAny = Array.from(nextIgnored).some((id) => !prevIgnored.has(id));
    if (restoredAny) {
      return decorateSnapshot(await runRefresh("discover"));
    }
    if (addedAny && state.snapshot) {
      for (const id of nextIgnored) state.inactiveAccountIds.add(id);
      const kept = state.snapshot.accounts.filter((a) => !nextIgnored.has(a.id));
      state.discovered = state.discovered.filter((a) => !nextIgnored.has(a.id));
      const now = nowSec();
      const keptIds = new Set(kept.map((a) => a.id));
      const keptIdentities = new Map(state.discovered.map((a) => [a.id, a.canonicalId ?? null]));
      state.cache.prune(keptIds);
      state.cache.save();
      state.history.reconcileAccounts(keptIdentities, now);
      state.history.save();
      state.notifyState.pruneAccounts(keptIds);
      state.notifyState.save();
      agyRefresher.pruneAccounts(keptIds);
      for (const id of Array.from(state.credStamps.keys())) {
        if (!keptIds.has(id)) state.credStamps.delete(id);
      }
      const byId = new Map(state.discovered.map((a) => [a.id, a]));
      writeQuotaContract(kept, byId, state.cache, now);
      evaluateNotifications(kept, now, await updateSmartQuota(kept, byId, now, true));
      state.snapshot = buildSnapshot(kept, now);
      return decorateSnapshot(state.snapshot);
    }
    if (state.snapshot) {
      const rows=state.snapshot.accounts;
      evaluateNotifications(rows, nowSec(), await updateSmartQuota(rows, new Map(state.discovered.map(a => [a.id, a])), nowSec(), true));
      state.snapshot = buildSnapshot(state.snapshot.accounts, nowSec());
    }
    return decorateSnapshot(state.snapshot ?? (await runRefresh("startup")));
  }
  if (cmd === "get_auto_relay_status") {
    return { ...autoRelay.getStatus(), canToggle: dispositions.canToggleAutoRelay({ isLoopback, headers: ctx.headers }) };
  }
  if (cmd === "set_auto_relay_enabled") {
    // Turning auto-relay on makes DeskCat dispatch work to executor webhooks: loopback, or a phone
    // paired with the dedicated `set_auto_relay_enabled` scope only (P2-1).
    dispositions.authorizeAutoRelayToggle({ isLoopback, headers: ctx.headers });
    return { ...autoRelay.setEnabled(Boolean(args?.enabled)), canToggle: true };
  }
  if (cmd === "scan_auto_relay_now") {
    if (!isLoopback) throw Object.assign(new Error("loopback only"), { code: 403 });
    return await autoRelay.scanOnce();
  }
  throw Object.assign(new Error("not allowed from web"), { code: 403 });
}

async function handleRequest(req, res) {
  requestOf.set(res, req);
  const peer = req.socket?.remoteAddress ?? "";
  if (!isLoopbackIp(peer) && !isTailscaleIp(peer)) {
    return send(res, 403, "text/plain", "forbidden");
  }

  const pathname = (req.url ?? "/").split("?")[0];

  if (isPreviewPath(pathname)) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return sendPreviewError(res, 405, "不支援的預覽請求方法");
    }
    return await servePreviewHttpRequest(req, res, {
      reader: cockpitReader,
      secret: getPreviewSecret(),
      port: currentPort,
      tailscaleIp: boundTsIp,
      headOnly: req.method === "HEAD",
    });
  }

  if (req.method === "POST") {
    if (!pathname.startsWith("/api/invoke/")) {
      return send(res, 404, "text/plain", "not found");
    }
    if (isPreviewReferer(req.headers)) {
      return send(res, 403, "text/plain; charset=utf-8", "forbidden: preview sandbox referer blocked");
    }
    const guard = validateInvokeRequest(req.headers, { port: currentPort, tailscaleIp: boundTsIp });
    if (!guard.ok) {
      return send(res, guard.status, "text/plain; charset=utf-8", guard.error);
    }
    const decoded = decodeInvokeCommand(pathname);
    if (!decoded.ok) {
      return send(res, decoded.status, "text/plain; charset=utf-8", decoded.error);
    }
    const cmd = decoded.cmd;
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      return send(res, err.code === 413 ? 413 : 400, "text/plain", err.message);
    }
    const body = parseInvokeBody(raw);
    if (!body.ok) return send(res, body.status, "text/plain; charset=utf-8", body.error);
    const args = body.args;
    try {
      const out = await handleInvoke(cmd, args, { isLoopback: isLoopbackIp(peer), headers: req.headers });
      return send(res, 200, "application/json; charset=utf-8", JSON.stringify(out));
    } catch (err) {
      const code = [400, 403, 409, 429, 503].includes(err.code) ? err.code : 500;
      return send(res, code, "text/plain; charset=utf-8", err.message || "internal error");
    }
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    return send(res, 405, "text/plain", "GET or POST");
  }

  if (pathname === "/api/omnikit-snapshot") {
    // Read-only War Room view of ~/.omnikit/cockpit/snapshot.json (same shape as the Tauri command).
    return send(res, 200, "application/json; charset=utf-8", JSON.stringify(await getWarRoom()));
  }
  if (pathname === "/api/auto-relay") {
    return send(res, 200, "application/json; charset=utf-8", JSON.stringify(autoRelay.getStatus()));
  }
  if (pathname === "/api/snapshot") {
    if (!state.snapshot) return send(res, 503, "application/json", '{"loading":true}');
    return send(res, 200, "application/json; charset=utf-8", JSON.stringify(legacyMobileView(state.snapshot)));
  }
  if (pathname === "/manifest.webmanifest") {
    return send(res, 200, "application/manifest+json", MANIFEST);
  }
  if (pathname === "/icon.png" || pathname === "/apple-touch-icon.png") {
    if (existsSync(ICON_PATH)) return send(res, 200, "image/png", readFileSync(ICON_PATH));
    return send(res, 404, "text/plain", "not found");
  }

  if (pathname === "/" || pathname === "/index.html" || pathname === "/panel.html") {
    const cockpitPort = validPort(process.env.OMNIKIT_COCKPIT_PORT || 3780, 3780);
    const cockpitOrigins = Array.from({ length: Math.min(10, 65536 - cockpitPort) }, (_, offset) => (
      `http://127.0.0.1:${cockpitPort + offset} http://localhost:${cockpitPort + offset}`
    )).join(" ");
    res.setHeader("Content-Security-Policy",
      new URLSearchParams((req.url ?? "").split("?")[1]).has("embed-agy") && isLoopbackIp(peer)
        ? `frame-ancestors 'self' ${cockpitOrigins}`
        : "frame-ancestors 'self'");
    const panelFile = join(DIST_DIR, "panel.html");
    if (existsSync(panelFile)) return sendStaticFile(res, panelFile);
    if (existsSync(FALLBACK_MOBILE_HTML)) return sendStaticFile(res, FALLBACK_MOBILE_HTML);
    return send(res, 503, "text/plain; charset=utf-8", "Run `npm run build` first.");
  }

  if (pathname === "/analytics.html" || pathname === "/cockpit.html" || pathname.startsWith("/assets/")) {
    const rel = pathname.replace(/^\/+/, "");
    if (rel.includes("..")) return send(res, 404, "text/plain", "not found");
    const full = resolve(DIST_DIR, rel);
    if (!full.startsWith(DIST_DIR) || !existsSync(full)) return send(res, 404, "text/plain", "not found");
    return sendStaticFile(res, full, { immutable: pathname.startsWith("/assets/") });
  }

  return send(res, 404, "text/plain", "not found");
}

// ============================================================================
// Multi-interface listener supervisor (127.0.0.1 + Tailscale IP, hot-rebindable)
// ============================================================================

function validPort(val, fallback = 8765) {
  const n = Math.trunc(Number(val));
  return Number.isFinite(n) && n >= 1024 && n <= 65535 ? n : fallback;
}

let currentPort = validPort(process.env.DESKCAT_PORT || state.settings.mobilePort, 8765);
let localServer = null;
let tsServer = null;
let boundTsIp = null;
let boundTsPort = null;
let rebinding = false;

const safeHandleRequest = wrapSafeRequestHandler(handleRequest, {
  onError: (err, req) => {
    logLine(`unhandled request error ${req?.method ?? ""} ${req?.url ?? ""}: ${err?.stack || err?.message || err}`);
  },
});

function listenOn(host, targetPort) {
  return new Promise((resolveListen, rejectListen) => {
    const srv = createServer(safeHandleRequest);
    const onErr = (err) => {
      try { srv.close(); } catch {}
      rejectListen(err);
    };
    srv.once("error", onErr);
    srv.listen(targetPort, host, () => {
      srv.removeListener("error", onErr);
      resolveListen(srv);
    });
  });
}

function syncTailscaleListener() {
  const wantIp = state.settings.mobileEnabled === false ? null : getTailscaleIp();
  if (wantIp === boundTsIp && (wantIp === null || boundTsPort === currentPort)) return;
  if (tsServer) {
    try { tsServer.close(); } catch {}
    tsServer = null;
    boundTsIp = null;
    boundTsPort = null;
  }
  if (!wantIp) return;
  const targetPort = currentPort;
  const srv = createServer(safeHandleRequest);
  srv.on("error", (err) => {
    logLine(`tailscale listener (${wantIp}:${targetPort}) error: ${err.message}`);
    if (tsServer === srv) { tsServer = null; boundTsIp = null; boundTsPort = null; }
  });
  srv.listen(targetPort, wantIp, () => {
    tsServer = srv;
    boundTsIp = wantIp;
    boundTsPort = targetPort;
    logLine(`listening on http://${wantIp}:${targetPort} (Tailscale)`);
  });
}

async function rebindListeners(nextPort) {
  const target = validPort(nextPort, currentPort);
  if (target === currentPort || rebinding) return false;
  rebinding = true;
  try {
    const nextLocal = await listenOn("127.0.0.1", target);
    const prevLocal = localServer;
    const prevPort = currentPort;
    localServer = nextLocal;
    currentPort = target;
    logLine(`hot-rebound loopback listener http://127.0.0.1:${prevPort} -> http://127.0.0.1:${target}`);
    if (prevLocal) {
      try { prevLocal.close(); } catch {}
    }
    syncTailscaleListener();
    return true;
  } catch (err) {
    logLine(`hot-rebind to port ${target} failed (keeping ${currentPort}): ${err.message}`);
    return false;
  } finally {
    rebinding = false;
  }
}

const autoRelay = createAutoRelayMonitor({ configDir: CONFIG_DIR, log: logLine });

async function main() {
  mkdirSync(CONFIG_DIR, { recursive: true });
  writeFileSync(PID_PATH, String(process.pid), "utf8");
  logLine(`start deskcat-web v0.2.0 node=${process.version} port=${currentPort}`);

  localServer = await listenOn("127.0.0.1", currentPort);
  logLine(`listening on http://127.0.0.1:${currentPort} (loopback)`);

  // Ensure Windows Startup shortcut matches launchAtStartup on every launch
  syncAutostartShortcut(Boolean(state.settings.launchAtStartup));

  syncTailscaleListener();
  await runRefresh("startup");
  void maybeCollectCockpitSnapshot().catch((e) => logLine(`startup cockpit snapshot error: ${e.message}`));
  logLine(`initial refresh complete: ${state.snapshot?.accounts?.length ?? 0} account(s)`);
  warmCockpitCli(); // 背景預熱，不擋啟動
  autoRelay.start();

  setInterval(() => {
    const cfgPort = validPort(state.settings.mobilePort, currentPort);
    if (!process.env.DESKCAT_PORT && cfgPort !== currentPort) {
      void rebindListeners(cfgPort);
    } else {
      syncTailscaleListener();
    }
    void runRefresh("scheduled").catch((e) => logLine(`scheduled refresh error: ${e.message}`));
    void maybeCollectCockpitSnapshot().catch((e) => logLine(`scheduled cockpit snapshot error: ${e.message}`));
  }, SCHEDULER_TICK_MS);
}

process.on("unhandledRejection", (reason) => {
  logLine(`unhandledRejection: ${reason?.stack || reason?.message || reason}`);
});

main().catch((err) => {
  logLine(`fatal startup error: ${err.message}`);
  process.exit(1);
});
