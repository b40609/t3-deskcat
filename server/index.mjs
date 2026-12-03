// T3 DeskCat Web Edition — pure Node.js server using official signed node.exe.
// Serves the exact built panel/analytics frontend (dist/) on loopback (127.0.0.1)
// and this PC's Tailscale IPv4 (100.64.0.0/10), sharing %APPDATA%\t3-deskcat\ state.

import { execFile, execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, homedir, networkInterfaces, platform } from "node:os";
import { dirname, extname, join, resolve } from "node:path";
import QRCode from "qrcode";

import {
  buildIsolatedEnv,
  clearAgyProfileLogin,
  fetchAntigravityCliQuota,
  findAgy,
  hasProfileSignin,
  launchAgyProfileLogin,
  profileHomeForAccount,
} from "./antigravity-cli.mjs";
import { credStamp, discoverAccounts, recentActivityTs, t3DisabledInstanceIds } from "./discovery.mjs";
import { validateInvokeRequest } from "./http-guard.mjs";
import { effectiveCredChanged, minIntervalFor } from "./probe-policy.mjs";
import {
  fetchAntigravityQuota,
  fetchClaudeQuota,
  fetchCodexQuota,
  readLocalClaudeQuota,
  readLocalCodexQuota,
  readT3CacheUpdatedAt,
} from "./providers.mjs";
import { setPriceOverrides, UsageLedger } from "./usage.mjs";
import { antigravityCachedView, readAntigravityObservation, historicalAntigravityQuota, observationConfigDir, saveOfficialAntigravityObservation } from "./agy-observation.mjs";
import {
  AgyActivityRefresher,
  DEFAULT_AGY_ACTIVE_REFRESH_SECS,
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
  launchOmniKitWorktree,
  maybeCollectCockpitSnapshot,
  refreshOmniKitCockpit,
  retireLegacyCockpitServer,
  searchOmniKitMem,
} from "./cockpit.mjs";
import { getWarRoom, refreshWarRoom, safeOpenUrl } from "./warroom.mjs";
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
const RATELIMIT_BASE_SECS = 120;
const RATELIMIT_MAX_SECS = 1800;
const ERROR_BASE_SECS = 60;
const ERROR_MAX_SECS = 300;
const BUCKET_SECS = 300;
const HISTORY_KEEP_SECS = 24 * 3600;
const RECENT_LOOKBACK = 90 * 60;
const RECENT_MIN_SPAN = 15 * 60;
const RECENT_MIN_DROP_PCT = 3;
const AVG_MIN_ELAPSED = 10 * 60;
const SHORT_AVG_MIN_USED_PCT = 5;
const LONG_WINDOW_SECS = 2 * 86400;
const LONG_MIN_ELAPSED = 12 * 3600;
const LONG_MIN_USED_PCT = 15;
const WEEKLY_IMMINENT_SECS = 48 * 3600;
const SHORT_IMMINENT_SECS = 90 * 60;
const WEEKLY_TIME_BUCKET_SECS = 12 * 3600;
const SHORT_TIME_BUCKET_SECS = 30 * 60;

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

function writeJsonAtomic(filePath, obj, pretty = false) {
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    const tmp = `${filePath}.tmp`;
    writeFileSync(tmp, pretty ? JSON.stringify(obj, null, 2) : JSON.stringify(obj), "utf8");
    renameSync(tmp, filePath);
  } catch {}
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

const DEFAULT_SETTINGS = {
  petSize: 96,
  workingThreshold: 70,
  sleepingThreshold: 20,
  scoreMode: "all_avg",
  refreshIntervalSecs: 60,
  notifyEnabled: true,
  showAntigravityExtra: false,
  launchAtStartup: false,
  showPet: true,
  petX: null,
  petY: null,
  petTheme: "hud_gauge",
  uiScale: 100,
  appearance: "dark",
  usageDisplay: "remaining",
  resetFormat: "relative",
  paceTick: "off",
  language: "zh-TW",
  modelPrices: {},
  showPicks: true,
  picksStrategy: "use_before_reset_weekly",
  picksScope: "per_provider",
  picksProvider: "all",
  picksCount: 1,
  picksPinActive: false,
  picksPinnedIds: [],
  hudCount: 2,
  hudLayout: "vertical",
  hudStrategy: "use_before_reset_weekly",
  hudScope: "per_provider",
  hudPinActive: true,
  hudPinnedIds: [],
  accountPrefs: {},
  accountOrder: [],
  accountSort: "smart",
  accountGroupByProvider: true,
  ignoredAccounts: [],
  panelLayout: "classic",
  panelTheme: "glass",
  panelOpacity: 100,
  compactAccounts: false,
  claudeMinIntervalSecs: 60,
  agyActiveRefreshSecs: DEFAULT_AGY_ACTIVE_REFRESH_SECS,
  showForecast: true,
  showUsageStats: false,
  trayStyle: "icon",
  mobileEnabled: true,
  mobilePort: 8765,
  extraAccountDirs: [],
  drawerHotkey: "Alt+O",
  petPrivacyMask: true,
};

const DESKTOP_ONLY_KEYS = [
  "launchAtStartup", "showPet", "hotkey", "drawerHotkey", "petPrivacyMask", "panelPosition", "panelPinned",
  "panelX", "panelY", "panelWidth", "panelHeight", "petX", "petY",
  "hudCount", "hudLayout", "hudStrategy", "hudScope", "hudPinActive", "hudPinnedIds",
  "extraAccountDirs", "ignoredAccounts", "mobileEnabled", "mobilePort",
  "agyActiveRefreshSecs",
  "customImageWorking", "customImageSweating", "customImageSleeping",
];

function loadSettings() {
  try {
    const parsed = JSON.parse(readFileSync(SETTINGS_PATH, "utf8"));
    const merged = { ...DEFAULT_SETTINGS, ...parsed };
    merged.agyActiveRefreshSecs = normalizeAgyActiveRefreshSecs(merged.agyActiveRefreshSecs);
    return merged;
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function isHidden(settings, id) {
  return Boolean(settings?.accountPrefs?.[id]?.hidden);
}

function displayName(settings, acc) {
  const alias = settings?.accountPrefs?.[acc.id]?.alias;
  return typeof alias === "string" && alias.trim() ? alias.trim() : acc.name;
}

// ============================================================================
// QuotaCache (JSON-compatible with quota_cache.json)
// ============================================================================

class QuotaCache {
  constructor() {
    this.last_good = {};
    this.backoff = {};
    this.last_attempt = {};
    this.last_error = {};
    this.last_expired = {};
    this.last_idle = new Set();
    this.idle_migrated = true;
    this.dirty = false;
    this._load();
  }

  _load() {
    if (!existsSync(CACHE_PATH)) return;
    try {
      const parsed = JSON.parse(readFileSync(CACHE_PATH, "utf8"));
      this.last_good = parsed.last_good ?? {};
      this.backoff = parsed.backoff ?? {};
      this.last_attempt = parsed.last_attempt ?? {};
      this.last_error = parsed.last_error ?? {};
      this.last_expired = parsed.last_expired ?? {};
      this.last_idle = new Set(Array.isArray(parsed.last_idle) ? parsed.last_idle : []);
      this.idle_migrated = parsed.idle_migrated ?? true;
    } catch {}
  }

  save() {
    if (!this.dirty) return;
    writeJsonAtomic(CACHE_PATH, {
      last_good: this.last_good,
      backoff: this.backoff,
      last_attempt: this.last_attempt,
      last_error: this.last_error,
      last_expired: this.last_expired,
      last_idle: Array.from(this.last_idle),
      idle_migrated: this.idle_migrated,
    });
    this.dirty = false;
  }

  lastGoodUpdatedAt(id) {
    return this.last_good[id]?.updatedAt ?? 0;
  }

  isKnownExpired(id) {
    return Object.prototype.hasOwnProperty.call(this.last_expired, id);
  }

  clearExpired(id) {
    const hadIdle = this.last_idle.delete(id);
    if (Object.prototype.hasOwnProperty.call(this.last_expired, id) || hadIdle) {
      delete this.last_expired[id];
      this.dirty = true;
    }
  }

  clearLastGood(id) {
    if (Object.prototype.hasOwnProperty.call(this.last_good, id)) {
      delete this.last_good[id];
      this.dirty = true;
    }
  }

  hasPassedReset(id, now) {
    const cached = this.last_good[id];
    if (!cached) return false;
    return [...(cached.primaryWindows ?? []), ...(cached.extraWindows ?? [])].some(
      (w) => w.remainingPercent < 100 && w.resetAt != null && w.resetAt <= now && w.resetAt > cached.updatedAt,
    );
  }

  mayFetch(id, now, minInterval, allowRetryErrors) {
    const b = this.backoff[id];
    if (b && now < b.next_allowed_at) {
      if (b.is_rate_limit || !allowRetryErrors) return false;
    }
    const last = this.last_attempt[id];
    return last == null ? true : now - last >= minInterval;
  }

  noteAttempt(id, now) {
    this.last_attempt[id] = now;
    this.dirty = true;
  }

  backoffRemaining(id, now) {
    const b = this.backoff[id];
    return b && b.next_allowed_at > now ? { rem: b.next_allowed_at - now, isRateLimit: Boolean(b.is_rate_limit) } : null;
  }

  _cachedView(current, now, status, note) {
    const cached = this.last_good[current.id];
    if (!cached) return null;
    const acc = structuredClone(cached);
    acc.name = current.name;
    if (current.plan) acc.plan = current.plan;
    acc.status = status;
    acc.error = note ?? null;

    // Antigravity windows past reset roll over to 100%; observations older than a day become stale history.
    if (acc.provider === "antigravity") return antigravityCachedView(acc, now);

    let changed = false;
    for (const w of [...(acc.primaryWindows ?? []), ...(acc.extraWindows ?? [])]) {
      if (w.resetAt != null && w.resetAt <= now) {
        w.remainingPercent = 100;
        w.resetAt = null;
        changed = true;
      }
    }
    if (changed && acc.primaryWindows?.length) {
      const plain = acc.primaryWindows.filter((w) => !w.label.includes(" "));
      const pool = plain.length ? plain : acc.primaryWindows;
      acc.effectiveRemaining = Math.min(...pool.map((w) => w.remainingPercent));
    }
    return acc;
  }

  reconcile(fresh, retryAfterSecs, now) {
    this.dirty = true;
    if (fresh.status === "ok") {
      delete this.backoff[fresh.id];
      delete this.last_error[fresh.id];
      delete this.last_expired[fresh.id];
      this.last_idle.delete(fresh.id);
      if (fresh.updatedAt > 0) {
        this.last_attempt[fresh.id] = Math.max(this.last_attempt[fresh.id] ?? 0, fresh.updatedAt);
      }
      this.last_good[fresh.id] = structuredClone(fresh);
      return fresh;
    }
    if (fresh.status === "expired" || fresh.status === "idle") {
      const status = fresh.status;
      delete this.backoff[fresh.id];
      delete this.last_error[fresh.id];
      const note = fresh.error ?? "憑證已過期";
      this.last_expired[fresh.id] = note;
      if (status === "idle") this.last_idle.add(fresh.id);
      else this.last_idle.delete(fresh.id);
      return this._cachedView(fresh, now, status, note) ?? fresh;
    }
    if (fresh.status === "cooldown") {
      delete this.last_expired[fresh.id];
      this.last_idle.delete(fresh.id);
      const b = this.backoff[fresh.id] ?? { next_allowed_at: 0, strikes: 0, is_rate_limit: true };
      if (!b.is_rate_limit) { b.strikes = 0; b.is_rate_limit = true; }
      b.strikes = Math.min(10, (b.strikes ?? 0) + 1);
      const expWait = Math.min(RATELIMIT_MAX_SECS, RATELIMIT_BASE_SECS << Math.min(6, b.strikes - 1));
      const wait = retryAfterSecs != null && retryAfterSecs > 0
        ? Math.min(RATELIMIT_MAX_SECS, Math.max(retryAfterSecs, expWait))
        : expWait;
      b.next_allowed_at = now + wait;
      this.backoff[fresh.id] = b;
      const mins = Math.max(1, Math.ceil(wait / 60));
      const note = `429 冷卻，${mins} 分後重試`;
      this.last_error[fresh.id] = note;
      return this._cachedView(fresh, now, "stale", note) ?? { ...fresh, error: note };
    }
    // Transient network / 5xx error
    delete this.last_expired[fresh.id];
    this.last_idle.delete(fresh.id);
    const b = this.backoff[fresh.id] ?? { next_allowed_at: 0, strikes: 0, is_rate_limit: false };
    if (b.is_rate_limit && b.next_allowed_at <= now) b.strikes = 0;
    b.is_rate_limit = false;
    b.strikes = Math.min(6, (b.strikes ?? 0) + 1);
    const wait = Math.min(ERROR_MAX_SECS, ERROR_BASE_SECS << Math.min(4, b.strikes - 1));
    b.next_allowed_at = now + wait;
    this.backoff[fresh.id] = b;
    const note = fresh.error ?? "暫時連線失敗";
    this.last_error[fresh.id] = note;
    return this._cachedView(fresh, now, "stale", note) ?? fresh;
  }

  skipped(id, fallback, now) {
    if (Object.prototype.hasOwnProperty.call(this.last_expired, id)) {
      const note = this.last_expired[id];
      const status = this.last_idle.has(id) ? "idle" : "expired";
      return this._cachedView(fallback, now, status, note) ?? { ...fallback, status, error: note };
    }
    const br = this.backoffRemaining(id, now);
    if (br) {
      const mins = Math.max(1, Math.ceil(br.rem / 60));
      const note = br.isRateLimit
        ? `429 冷卻，${mins} 分後重試`
        : (this.last_error[id] ?? `連線失敗，${mins} 分後重試`);
      return this._cachedView(fallback, now, "stale", note) ?? { ...fallback, status: br.isRateLimit ? "cooldown" : "error", error: note };
    }
    return this._cachedView(fallback, now, "ok", null) ?? fallback;
  }
}

// ============================================================================
// History + Forecast + Ranking
// ============================================================================

class HistoryStore {
  constructor() {
    this.samples = {};
    this.dirty = false;
    if (existsSync(HISTORY_PATH)) {
      try {
        const parsed = JSON.parse(readFileSync(HISTORY_PATH, "utf8"));
        this.samples = parsed?.samples ?? {};
      } catch {}
    }
  }
  record(key, ts, val) {
    const arr = (this.samples[key] ??= []);
    const last = arr[arr.length - 1];
    if (last && ts - last[0] < BUCKET_SECS) {
      if (last[1] !== val) { last[1] = val; this.dirty = true; }
    } else {
      arr.push([ts, val]);
      this.dirty = true;
    }
    const kept = arr.filter(([t]) => ts - t <= HISTORY_KEEP_SECS);
    if (kept.length !== arr.length) {
      this.samples[key] = kept;
      this.dirty = true;
    }
  }
  save() {
    if (!this.dirty) return;
    writeJsonAtomic(HISTORY_PATH, { samples: this.samples });
    this.dirty = false;
  }
}

function windowSecs(label) {
  if (label === "Wk" || label === "週") return 7 * 86400;
  if (label === "Mo") return 30 * 86400;
  if (/^\d+h$/.test(label)) return Number(label.slice(0, -1)) * 3600;
  if (/^\d+d$/.test(label)) return Number(label.slice(0, -1)) * 86400;
  return null;
}

function recentRateWithDrop(series, now, current) {
  if (!Array.isArray(series)) return null;
  const pts = series.filter(([t]) => t >= now - RECENT_LOOKBACK && t < now);
  pts.push([now, current]);
  let i = pts.length - 1;
  while (i > 0 && pts[i - 1][1] >= pts[i][1]) i--;
  const [t0, v0] = pts[i];
  const span = now - t0;
  if (span < RECENT_MIN_SPAN) return null;
  const drop = Math.max(0, v0 - current);
  return { rate: drop / span, drop };
}

function recentRate(series, now, current) {
  const res = recentRateWithDrop(series, now, current);
  return res ? res.rate : null;
}

function computeForecast(acc, history, now) {
  if (acc.status !== "ok" && acc.status !== "stale") return null;
  if (acc.provider === "antigravity" && acc.status !== "ok") return null;
  let best = null;
  for (const w of acc.primaryWindows ?? []) {
    if (w.label.includes(" ") || w.remainingPercent <= 0) continue;
    const len = windowSecs(w.label);
    if (!len) continue;
    if (w.resetAt != null && w.resetAt <= now) continue;
    const isLong = len >= LONG_WINDOW_SECS;
    const usedPct = Math.max(0, 100 - w.remainingPercent);
    let rate = null;
    if (isLong) {
      // Long windows (weekly/monthly) must NOT extrapolate a 15-90m burst across 7 days.
      if (usedPct >= LONG_MIN_USED_PCT && w.resetAt != null) {
        const elapsed = now - (w.resetAt - len);
        if (elapsed >= LONG_MIN_ELAPSED && elapsed < len) {
          rate = usedPct / elapsed;
        }
      }
    } else {
      const recent = recentRateWithDrop(history.samples[`${acc.id}|${w.label}`], now, w.remainingPercent);
      if (recent) {
        rate = recent.drop >= RECENT_MIN_DROP_PCT ? recent.rate : 0;
      } else if (usedPct >= SHORT_AVG_MIN_USED_PCT && w.resetAt != null) {
        const elapsed = now - (w.resetAt - len);
        if (elapsed >= AVG_MIN_ELAPSED && elapsed < len) {
          rate = usedPct / elapsed;
        }
      }
    }
    if (!rate || rate <= 0) continue;
    const exhaustAt = now + Math.round(w.remainingPercent / rate);
    const beforeReset = w.resetAt != null ? exhaustAt < w.resetAt : exhaustAt - now <= len;
    if (!beforeReset) continue;
    if (!best || exhaustAt < best.exhaustAt) {
      best = {
        label: w.label,
        exhaustAt,
        resetAt: w.resetAt ?? null,
        ratePerHour: Math.round(rate * 3600 * 10) / 10,
      };
    }
  }
  return best;
}

function computeBurnRate(acc, history, now) {
  if (acc.status !== "ok" && acc.status !== "stale") return null;
  if (acc.provider === "antigravity" && acc.status !== "ok") return null;
  const candidates = (acc.primaryWindows ?? [])
    .filter((w) => !w.label.includes(" "))
    .map((w) => ({ len: windowSecs(w.label), w }))
    .filter((x) => x.len != null)
    .sort((a, b) => a.len - b.len);
  if (!candidates.length) return null;
  const w = candidates[0].w;
  const rate = recentRate(history.samples[`${acc.id}|${w.label}`], now, w.remainingPercent);
  return rate != null ? Math.round(rate * 3600 * 10) / 10 : null;
}

function isUsable(a) {
  return a.status === "ok" || a.status === "stale" || ((a.status === "expired" || a.status === "idle") && (a.primaryWindows?.length ?? 0) > 0);
}

function bindingWindow(acc) {
  const plain = (acc.primaryWindows ?? []).filter((w) => !w.label.includes(" "));
  const pool = plain.length ? plain : (acc.primaryWindows ?? []);
  return pool.length ? pool.reduce((a, b) => (b.remainingPercent < a.remainingPercent ? b : a)) : null;
}

function formatCountdown(secs) {
  const s = Math.max(60, secs);
  if (s < 3600) return `${Math.ceil(s / 60)} 分鐘後`;
  if (s < 48 * 3600) return `${Math.round(s / 3600)} 小時後`;
  return `${Math.round(s / 86400)} 天後`;
}

function evalResetWindow(acc, isWeekly, now) {
  const eff = Math.max(0, Math.min(100, acc.effectiveRemaining));
  const w = (acc.primaryWindows ?? [])
    .filter((x) => !x.label.includes(" "))
    .find((x) => {
      const d = windowSecs(x.label);
      return d != null && (isWeekly ? d >= 2 * 86400 : d < 2 * 86400);
    });
  if (!w || !w.resetAt || w.resetAt <= now) {
    return { hasWindow: false, imminent: false, urgency: 0, resetAt: null, leftSecs: Number.MAX_SAFE_INTEGER, windowPct: eff, spendablePct: 0 };
  }
  const leftSecs = w.resetAt - now;
  const windowPct = Math.max(0, Math.min(100, w.remainingPercent));
  const spendablePct = Math.min(windowPct, eff);
  const imminentCap = isWeekly ? WEEKLY_IMMINENT_SECS : SHORT_IMMINENT_SECS;
  const imminent = spendablePct >= 10 && leftSecs <= imminentCap;
  const urgency = imminent ? spendablePct / Math.max(0.1, leftSecs / 3600) : 0;
  return { hasWindow: true, imminent, urgency, resetAt: w.resetAt, leftSecs, windowPct, spendablePct };
}

function compareResetStrategy(a, b, isWeekly, now) {
  const ea = evalResetWindow(a, isWeekly, now);
  const eb = evalResetWindow(b, isWeekly, now);
  const aOk = ea.hasWindow && ea.spendablePct >= 10 ? 1 : 0;
  const bOk = eb.hasWindow && eb.spendablePct >= 10 ? 1 : 0;
  if (bOk !== aOk) return bOk - aOk;
  const aImm = ea.imminent ? 1 : 0;
  const bImm = eb.imminent ? 1 : 0;
  if (bImm !== aImm) return bImm - aImm;
  if (ea.imminent && eb.imminent) {
    if (eb.urgency !== ea.urgency) return eb.urgency - ea.urgency;
  } else if (aOk && bOk) {
    const bucket = isWeekly ? WEEKLY_TIME_BUCKET_SECS : SHORT_TIME_BUCKET_SECS;
    const ba = Math.floor(ea.leftSecs / bucket);
    const bb = Math.floor(eb.leftSecs / bucket);
    if (ba !== bb) return ba - bb;
    if (eb.spendablePct !== ea.spendablePct) return eb.spendablePct - ea.spendablePct;
    if (ea.leftSecs !== eb.leftSecs) return ea.leftSecs - eb.leftSecs;
  }
  return 0;
}

function buildPick(acc, strategy, forecasts, now, isActive = false) {
  let resetAt = bindingWindow(acc)?.resetAt ?? null;
  if (resetAt != null && resetAt <= now) resetAt = null;
  let useBeforeReset = false;
  const note = acc.status === "expired"
    ? "憑證過期 · 上次額度"
    : null;
  const defaultReason = () => {
    const plain = (acc.primaryWindows ?? []).filter((w) => !w.label.includes(" "));
    return plain.length ? plain.map((w) => `${w.label} ${w.remainingPercent}%`).join(" / ") : `剩餘 ${acc.effectiveRemaining}%`;
  };
  let tag = "充裕";
  let reason = defaultReason();
  const s = strategy === "use_before_reset" ? "use_before_reset_weekly" : strategy;
  if (isActive) {
    tag = "使用中";
    reason = defaultReason();
  } else if (s === "use_before_reset_weekly") {
    const ev = evalResetWindow(acc, true, now);
    if (ev.hasWindow && ev.spendablePct >= 10) {
      resetAt = ev.resetAt;
      if (ev.imminent) {
        useBeforeReset = true;
        tag = "週將重設";
      } else {
        tag = "較早重設";
      }
      reason = `週額度剩 ${ev.windowPct}%，${formatCountdown(ev.resetAt - now)}重設`;
    }
  } else if (s === "use_before_reset_5h") {
    const ev = evalResetWindow(acc, false, now);
    if (ev.hasWindow && ev.spendablePct >= 10) {
      resetAt = ev.resetAt;
      if (ev.imminent) {
        useBeforeReset = true;
        tag = "5h 將重設";
      } else {
        tag = "較早重設";
      }
      reason = `5 小時剩 ${ev.windowPct}%，${formatCountdown(ev.resetAt - now)}重設`;
    }
  } else if (s === "soonest_reset") {
    const resets = (acc.primaryWindows ?? []).filter((w) => !w.label.includes(" ") && w.resetAt > now).map((w) => w.resetAt);
    const soon = resets.length ? Math.min(...resets) : null;
    resetAt = soon;
    tag = "最快重設";
    reason = soon ? `${formatCountdown(soon - now)}重設` : defaultReason();
  } else if (s === "risk_first") {
    if (acc.status === "cooldown") { tag = "受限"; reason = "限流冷卻中"; }
    else if (acc.status === "expired") { tag = "過期"; reason = "憑證過期（用一次即更新）"; }
    else if (acc.effectiveRemaining === 0) { tag = "用盡"; reason = "已用完"; }
    else if (forecasts[acc.id]) { tag = "偏低"; reason = `預計 ${formatCountdown(forecasts[acc.id].exhaustAt - now)} 用完`; }
    else { tag = "偏低"; reason = `剩 ${acc.effectiveRemaining}%`; }
  }
  return {
    provider: acc.provider,
    accountId: acc.id,
    accountName: acc.name,
    effectiveRemaining: acc.effectiveRemaining,
    reason,
    tag,
    resetAt,
    useBeforeReset,
    note,
  };
}

function detectActiveAccountId(discovered, now) {
  let bestId = null;
  let bestTs = 0;
  for (const acc of discovered) {
    const ts = recentActivityTs(acc);
    if (ts > bestTs && now - ts <= ACTIVE_WINDOW_SECS) {
      bestTs = ts;
      bestId = acc.id;
    }
  }
  return bestId;
}

function computeRankedPicks(accounts, settings, forecasts, now, opts) {
  const providerFilter = ["claude", "antigravity", "codex"].includes(opts.providerFilter) ? opts.providerFilter : null;
  const visible = accounts.filter((a) => !a.t3Disabled && !isHidden(settings, a.id) && (!providerFilter || a.provider === providerFilter));
  const strategy = opts.strategy ?? "use_before_reset_weekly";
  const scope = providerFilter ? "global" : (opts.scope ?? "per_provider");
  const limit = Math.max(1, Math.min(6, Number(opts.count ?? 1)));
  const pinActive = Boolean(opts.pinActive);
  const pinnedIds = Array.isArray(opts.pinnedIds) ? opts.pinnedIds : [];
  const activeId = opts.activeId ?? null;
  const out = [];
  const taken = new Set();

  if (strategy === "pinned") {
    const byId = new Map(visible.map((a) => [a.id, a]));
    for (const id of pinnedIds) {
      if (out.length >= limit) break;
      const acc = byId.get(id);
      if (!acc || taken.has(acc.id)) continue;
      const pk = buildPick({ ...acc, name: displayName(settings, acc) }, "most_left", forecasts, now);
      pk.tag = "已釘選";
      out.push(pk);
      taken.add(acc.id);
    }
    return out;
  }

  if (pinActive && activeId) {
    const activeAcc = visible.find((a) => a.id === activeId);
    if (activeAcc && isUsable(activeAcc)) {
      const pk = buildPick({ ...activeAcc, name: displayName(settings, activeAcc) }, strategy, forecasts, now, true);
      out.push(pk);
      taken.add(activeAcc.id);
    }
  }

  const rankList = (pool) => {
    const s = strategy === "use_before_reset" ? "use_before_reset_weekly" : strategy;
    const cmpMostLeft = (a, b) => b.effectiveRemaining - a.effectiveRemaining || a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    return [...pool].sort((a, b) => {
      if (s === "use_before_reset_weekly") {
        const d = compareResetStrategy(a, b, true, now);
        return d || cmpMostLeft(a, b);
      }
      if (s === "use_before_reset_5h") {
        const d = compareResetStrategy(a, b, false, now);
        return d || cmpMostLeft(a, b);
      }
      if (s === "soonest_reset") {
        const minR = (x) => {
          const rs = (x.primaryWindows ?? []).filter((w) => !w.label.includes(" ") && w.resetAt > now).map((w) => w.resetAt);
          return rs.length ? Math.min(...rs) : Number.MAX_SAFE_INTEGER;
        };
        return minR(a) - minR(b) || cmpMostLeft(a, b);
      }
      if (s === "risk_first") {
        return a.effectiveRemaining - b.effectiveRemaining;
      }
      return cmpMostLeft(a, b);
    });
  };

  const eligible = (a) => strategy === "risk_first" ? true : (isUsable(a) && a.effectiveRemaining > 0);
  const pickFrom = (pool, cap) => {
    const nonExp = pool.filter((a) => a.status !== "expired");
    const chosen = rankList(nonExp.length ? nonExp : pool).slice(0, cap);
    for (const acc of chosen) {
      out.push(buildPick({ ...acc, name: displayName(settings, acc) }, strategy, forecasts, now));
      taken.add(acc.id);
    }
  };

  if (scope === "per_provider") {
    for (const prov of ["claude", "antigravity", "codex"]) {
      const alreadyForProv = out.filter((p) => p.provider === prov).length;
      const need = Math.max(0, limit - alreadyForProv);
      if (need <= 0) continue;
      const pool = visible.filter((a) => a.provider === prov && !taken.has(a.id) && eligible(a));
      if (pool.length) pickFrom(pool, need);
    }
  } else {
    const need = Math.max(0, limit - out.length);
    if (need > 0) {
      const pool = visible.filter((a) => !taken.has(a.id) && eligible(a));
      if (pool.length) pickFrom(pool, need);
    }
  }
  return out;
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

function computeHudPicks(accounts, settings, forecasts, now) {
  const hudCount = Math.max(1, Math.min(4, Number(settings.hudCount ?? 2)));
  const hudScope = hudCount < 2 ? "global" : (settings.hudScope ?? "per_provider");
  const countArg = hudScope === "per_provider" ? 1 : hudCount;
  const picks = computeRankedPicks(accounts, settings, forecasts, now, {
    strategy: settings.hudStrategy ?? "use_before_reset_weekly",
    scope: hudScope,
    count: countArg,
    pinActive: settings.hudPinActive !== false,
    pinnedIds: settings.hudPinnedIds ?? [],
    activeId: state.activeAccountId,
  });
  if (hudScope === "per_provider" && picks.length < hudCount) {
    // Top up remaining slots across all providers if fewer providers than hudCount
    const taken = new Set(picks.map((p) => p.accountId));
    const extra = computeRankedPicks(accounts, settings, forecasts, now, {
      strategy: settings.hudStrategy ?? "use_before_reset_weekly",
      scope: "global",
      count: hudCount,
      pinActive: false,
      pinnedIds: settings.hudPinnedIds ?? [],
      activeId: null,
    });
    for (const pk of extra) {
      if (picks.length >= hudCount) break;
      if (!taken.has(pk.accountId)) {
        picks.push(pk);
        taken.add(pk.accountId);
      }
    }
  }
  return picks.slice(0, hudCount);
}

function computeOverallScore(accounts, settings) {
  const included = accounts.filter(
    (a) => !isHidden(settings, a.id) && !settings?.accountPrefs?.[a.id]?.excludeScore && isUsable(a),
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
  cache: new QuotaCache(),
  history: new HistoryStore(),
  notifyState: new NotifyStateStore(),
  ledger: new UsageLedger(LEDGER_PATH),
  credStamps: new Map(),
  allDiscovered: [],
  discovered: [],
  activeAccountId: null,
  hotkeyError: null,
  snapshot: null,
  usageToday: {},
  usageSummary: {},
  agyProfileSignedIn: {},
  agyT3CacheUpdatedAt: new Map(),
  lastUsageScan: 0,
  refreshPromise: null,
  loggedIds: "",
};

const agyRefresher = new AgyActivityRefresher({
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
    const activityTs = recentActivityTs(acc);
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
    `$ni.ShowBalloonTip(5000, '${esc(title)}', '${esc(body)}', [System.Windows.Forms.ToolTipIcon]::Info)`,
    "Start-Sleep -Seconds 6",
    "$ni.Visible = $false; $ni.Dispose()",
  ].join("; ");
  try {
    const conhost = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "conhost.exe");
    const child = spawn(conhost, ["--headless", "powershell.exe", "-NoProfile", "-WindowStyle", "Hidden", "-Command", ps], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    child.unref();
  } catch (err) {
    logLine(`notification error: ${err.message}`);
  }
}

function evaluateNotifications(accounts, now = nowSec()) {
  const s = state.settings;
  const ns = state.notifyState;
  const pendingAlerts = [];
  const nameById = new Map(accounts.map((a) => [a.id, displayName(s, a)]));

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
          pendingAlerts.push([`⚠️ ${name} 額度已用盡`, `${name} 目前剩餘 0%，建議切換其他帳號`]);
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
        if (w.label.includes(" ")) continue;
        const key = `${acc.id}|${w.label}`;
        if (w.remainingPercent < 50 && w.resetAt != null && w.resetAt > now) {
          const cur = ns.pending_resets[key];
          if (!cur || cur[0] !== w.resetAt) {
            ns.pending_resets[key] = [w.resetAt, acc.id, w.label];
            ns.dirty = true;
          }
        } else if (w.remainingPercent >= 95 && Object.prototype.hasOwnProperty.call(ns.pending_resets, key)) {
          delete ns.pending_resets[key];
          ns.dirty = true;
          const lbl = w.label === "Wk" ? "每週" : w.label === "5h" ? "5 小時" : w.label;
          pendingAlerts.push([`✨ ${name} 的 ${lbl} 額度已重設`, `${name} 的 ${lbl} 限制已恢復至 ${w.remainingPercent}%`]);
        }
      }
    }
  }

  // Fire resets whose scheduled resetAt timestamp has passed
  if (s.notifyOnReset !== false) {
    for (const [key, entry] of Object.entries(ns.pending_resets)) {
      if (!Array.isArray(entry) || entry.length < 3) continue;
      const [resetAt, accId, label] = entry;
      if (Number(resetAt) <= now) {
        delete ns.pending_resets[key];
        ns.dirty = true;
        if (!isHidden(s, accId)) {
          const name = nameById.get(accId) ?? accId;
          const lbl = label === "Wk" ? "每週" : label === "5h" ? "5 小時" : label;
          pendingAlerts.push([`✨ ${name} 的 ${lbl} 額度已重設`, `${name} 的 ${lbl} 限制已重設，可以繼續使用`]);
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
    if (summary) sendDesktopNotification(summary[0], summary[1]);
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

function buildSources(discovered) {
  return discovered.map((a) => {
    if (a.provider === "claude") return { kind: "claude", accountId: a.id, configDir: a.configDir };
    if (a.provider === "codex") return { kind: "codex", accountId: a.id, configDir: a.configDir };
    if (a.kind === "antigravity_cli") {
      return {
        kind: "antigravity",
        accountId: a.id,
        brainDirs: [join(a.configDir, "brain"), join(dirname(a.configDir), "antigravity", "brain")],
      };
    }
    return {
      kind: "antigravity",
      accountId: a.id,
      brainDirs: [join(a.configDir, "brain")],
    };
  });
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
    accounts,
    picks,
    overallScore,
    mood,
    tooltipText: `T3 DeskCat Web · ${overallScore}%`,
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
  // Reload settings if edited externally while running.
  state.settings = loadSettings();
  setPriceOverrides(state.settings.modelPrices);

  const allDiscovered = discoverAccounts(state.settings.extraAccountDirs);
  state.allDiscovered = allDiscovered;
  const ignoredSet = new Set(Array.isArray(state.settings.ignoredAccounts) ? state.settings.ignoredAccounts : []);
  const discovered = allDiscovered.filter((a) => !ignoredSet.has(a.id));
  state.discovered = discovered;
  const discoveredById = new Map(discovered.map((a) => [a.id, a]));

  const idKey = discovered.map((a) => a.id).join(",");
  if (idKey !== state.loggedIds) {
    state.loggedIds = idKey;
    logLine(`discovered ${discovered.length} account(s): ${discovered.map((a) => a.id).join(", ")}`);
  }

  // Incremental token usage scan (at most every 20s unless startup/manual).
  if (reason === "startup" || reason === "manual" || now - state.lastUsageScan >= 20) {
    try {
      const snap = state.ledger.computeSnapshot(buildSources(discovered), now);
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
      const credMtime = Number(stamp.split(":")[0]) || 0;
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
  // Read once per refresh; read/parse failure = nothing disabled (never blocks refreshing).
  const t3Disabled = t3DisabledInstanceIds();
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
      const localQ = readLocalCodexQuota(acc.id, acc.name, acc.configDir, state.cache.lastGoodUpdatedAt(acc.id), now);
      if (localQ) {
        results.set(acc.id, state.cache.reconcile(localQ, null, now));
        continue;
      }
    } else if (acc.provider === "antigravity") {
      if (acc.t3InstanceId && t3Disabled.has(acc.t3InstanceId)) {
        results.set(acc.id, { ...placeholder, status: "idle", error: "T3 已停用這個實例，不查詢額度", t3Disabled: true });
        continue;
      }
      const t3 = acc.kind === "antigravity" ? (await fetchAntigravityQuota(acc)).quota : null;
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

    const active = now - recentActivityTs(acc) <= ACTIVE_WINDOW_SECS;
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
          results.set(acc.id, state.cache.reconcile(out.quota, out.retryAfterSecs, ts));
        }
      }),
    );
  };

  await runCodexPool();

  const accounts = discovered.map((acc) => results.get(acc.id)).filter(Boolean);
  const doneTs = nowSec();
  for (const acc of accounts) {
    if (acc.status === "ok") {
      state.history.record(acc.id, doneTs, acc.effectiveRemaining);
      for (const w of acc.primaryWindows ?? []) {
        if (!w.label.includes(" ")) state.history.record(`${acc.id}|${w.label}`, doneTs, w.remainingPercent);
      }
    }
  }

  state.cache.save();
  state.history.save();
  writeQuotaContract(accounts, discoveredById, state.cache, doneTs);
  state.activeAccountId = detectActiveAccountId(discovered, doneTs);
  evaluateNotifications(accounts, doneTs);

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
  const s = snap.settings;
  const order = s.accountOrder ?? [];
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
  for (const [id, pref] of Object.entries(s.accountPrefs ?? {})) {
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
    accounts,
    totalCostUsd: s.showUsageStats ? accounts.reduce((sum, a) => sum + (a.usage?.costUsd ?? 0), 0) : null,
    hidden: snap.accounts.length - visible.length,
    avatars,
  };
}

function send(res, status, contentType, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": buf.length,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(buf);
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
    return isLoopback
      ? { ...snap, canRefreshOfficialAgy, petPrivacyShield: Date.now() < (state.petPrivacyShieldUntil ?? 0) }
      : { ...snap, canRefreshOfficialAgy };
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
  if (cmd === "get_omnikit_cockpit") {
    return await getOmniKitCockpit();
  }
  if (cmd === "refresh_omnikit_cockpit") {
    requireLoopback();
    return await refreshOmniKitCockpit();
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
  if (cmd === "tailscale_ip") {
    return getTailscaleIp();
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
    state.settings = { ...state.settings, panelPinned: pinned };
    writeJsonAtomic(SETTINGS_PATH, state.settings, true);
    if (state.snapshot) state.snapshot = buildSnapshot(state.snapshot.accounts, nowSec());
    return null;
  }
  if (cmd === "hide_panel") {
    requireLoopback();
    return null;
  }
  if (cmd === "clear_custom_images") {
    requireLoopback();
    state.settings = {
      ...state.settings,
      customImageWorking: null,
      customImageSweating: null,
      customImageSleeping: null,
    };
    writeJsonAtomic(SETTINGS_PATH, state.settings, true);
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
      { activityTs: recentActivityTs(found) },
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
    };
  }
  if (cmd === "update_settings") {
    const next = args?.newSettings;
    if (!next || typeof next !== "object") {
      throw Object.assign(new Error("missing newSettings"), { code: 400 });
    }
    const prevAutostart = Boolean(state.settings.launchAtStartup);
    const prevMobile = state.settings.mobileEnabled !== false;
    const prevPort = validPort(state.settings.mobilePort, currentPort);
    const prevAgyRefreshSecs = normalizeAgyActiveRefreshSecs(state.settings.agyActiveRefreshSecs);
    const prevIgnored = new Set(Array.isArray(state.settings.ignoredAccounts) ? state.settings.ignoredAccounts : []);
    const merged = { ...state.settings, ...next };
    if (!isLoopback) {
      for (const k of DESKTOP_ONLY_KEYS) {
        if (Object.prototype.hasOwnProperty.call(state.settings, k)) {
          merged[k] = state.settings[k];
        }
      }
    }
    if (Array.isArray(merged.ignoredAccounts)) {
      merged.ignoredAccounts = Array.from(new Set(merged.ignoredAccounts.map((x) => String(x ?? "").trim()).filter(Boolean)));
    } else {
      merged.ignoredAccounts = [];
    }
    if (Object.prototype.hasOwnProperty.call(merged, "mobilePort")) {
      merged.mobilePort = validPort(merged.mobilePort, prevPort);
    }
    merged.agyActiveRefreshSecs = normalizeAgyActiveRefreshSecs(merged.agyActiveRefreshSecs);
    state.settings = merged;
    setPriceOverrides(merged.modelPrices);
    writeJsonAtomic(SETTINGS_PATH, merged, true);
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
      const kept = state.snapshot.accounts.filter((a) => !nextIgnored.has(a.id));
      state.discovered = state.discovered.filter((a) => !nextIgnored.has(a.id));
      const byId = new Map(state.discovered.map((a) => [a.id, a]));
      const now = nowSec();
      writeQuotaContract(kept, byId, state.cache, now);
      state.snapshot = buildSnapshot(kept, now);
      return decorateSnapshot(state.snapshot);
    }
    if (state.snapshot) {
      state.snapshot = buildSnapshot(state.snapshot.accounts, nowSec());
    }
    return decorateSnapshot(state.snapshot ?? (await runRefresh("startup")));
  }
  if (cmd === "get_auto_relay_status") {
    return autoRelay.getStatus();
  }
  if (cmd === "set_auto_relay_enabled") {
    return autoRelay.setEnabled(Boolean(args?.enabled));
  }
  if (cmd === "scan_auto_relay_now") {
    if (!isLoopback) throw Object.assign(new Error("loopback only"), { code: 403 });
    return await autoRelay.scanOnce();
  }
  throw Object.assign(new Error("not allowed from web"), { code: 403 });
}

async function handleRequest(req, res) {
  const peer = req.socket?.remoteAddress ?? "";
  if (!isLoopbackIp(peer) && !isTailscaleIp(peer)) {
    return send(res, 403, "text/plain", "forbidden");
  }

  const pathname = (req.url ?? "/").split("?")[0];

  if (req.method === "POST") {
    if (!pathname.startsWith("/api/invoke/")) {
      return send(res, 404, "text/plain", "not found");
    }
    const guard = validateInvokeRequest(req.headers, { port: currentPort, tailscaleIp: boundTsIp });
    if (!guard.ok) {
      return send(res, guard.status, "text/plain; charset=utf-8", guard.error);
    }
    const cmd = decodeURIComponent(pathname.slice("/api/invoke/".length));
    let raw;
    try {
      raw = await readBody(req);
    } catch (err) {
      return send(res, err.code === 413 ? 413 : 400, "text/plain", err.message);
    }
    let args = {};
    try {
      args = raw.trim() ? JSON.parse(raw) : {};
    } catch {
      args = {};
    }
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
    if (existsSync(panelFile)) return send(res, 200, "text/html; charset=utf-8", readFileSync(panelFile));
    if (existsSync(FALLBACK_MOBILE_HTML)) return send(res, 200, "text/html; charset=utf-8", readFileSync(FALLBACK_MOBILE_HTML));
    return send(res, 503, "text/plain; charset=utf-8", "Run `npm run build` first.");
  }

  if (pathname === "/analytics.html" || pathname === "/cockpit.html" || pathname.startsWith("/assets/")) {
    const rel = pathname.replace(/^\/+/, "");
    if (rel.includes("..")) return send(res, 404, "text/plain", "not found");
    const full = resolve(DIST_DIR, rel);
    if (!full.startsWith(DIST_DIR) || !existsSync(full)) return send(res, 404, "text/plain", "not found");
    return send(res, 200, MIME[extname(full)] ?? "application/octet-stream", readFileSync(full));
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

function listenOn(host, targetPort) {
  return new Promise((resolveListen, rejectListen) => {
    const srv = createServer(handleRequest);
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
  const srv = createServer(handleRequest);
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

main().catch((err) => {
  logLine(`fatal startup error: ${err.message}`);
  process.exit(1);
});
