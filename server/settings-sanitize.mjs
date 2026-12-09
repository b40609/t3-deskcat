// Schema whitelist validation, type coercion/clamping, and self-healing for settings.json.
// Mirrors src-tauri/src/settings.rs so neither remote `update_settings` nor a previously
// corrupted settings.json can ever persist invalid types or crash /api/snapshot / panel.ts.

import { DEFAULT_AGY_ACTIVE_REFRESH_SECS, normalizeAgyActiveRefreshSecs } from "./agy-activity-refresh.mjs";

export const DEFAULT_SETTINGS = Object.freeze({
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
});

export const DESKTOP_ONLY_KEYS = Object.freeze([
  "launchAtStartup", "showPet", "hotkey", "drawerHotkey", "petPrivacyMask", "panelPosition", "panelPinned",
  "panelX", "panelY", "panelWidth", "panelHeight", "petX", "petY",
  "hudCount", "hudLayout", "hudStrategy", "hudScope", "hudPinActive", "hudPinnedIds",
  "extraAccountDirs", "ignoredAccounts", "mobileEnabled", "mobilePort",
  "agyActiveRefreshSecs",
  "customImageWorking", "customImageSweating", "customImageSleeping",
]);

const DESKTOP_ONLY_SET = new Set(DESKTOP_ONLY_KEYS);
const BANNED_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const SCORE_MODES = new Set(["max_avg", "all_avg"]);
const PET_THEMES = new Set(["hud_gauge", "custom"]);
const APPEARANCES = new Set(["system", "light", "dark"]);
const USAGE_DISPLAYS = new Set(["used", "remaining"]);
const RESET_FORMATS = new Set(["absolute", "relative"]);
const PACE_TICKS = new Set(["on", "ahead", "off"]);
const LANGUAGES = new Set(["system", "en", "zh-TW", "zh-CN", "ja", "ko"]);
const RANK_STRATEGIES = new Set([
  "most_left",
  "use_before_reset_weekly",
  "use_before_reset_5h",
  "risk_first",
  "soonest_reset",
  "pinned",
]);
const RANK_SCOPES = new Set(["per_provider", "global"]);
const PICKS_PROVIDERS = new Set(["all", "antigravity", "claude", "codex"]);
const HUD_LAYOUTS = new Set(["vertical", "horizontal"]);
const ACCOUNT_SORTS = new Set([
  "smart",
  "manual",
  "remaining_desc",
  "remaining_asc",
  "soonest_reset",
  "name",
]);
const PANEL_POSITIONS = new Set([
  "pet",
  "remember",
  "top_right",
  "bottom_right",
  "top_left",
  "bottom_left",
  "center",
]);
const PANEL_LAYOUTS = new Set(["classic", "dense"]);
const PANEL_THEMES = new Set(["glass", "ios", "default"]);
const TRAY_STYLES = new Set(["number", "ring", "icon"]);
const PET_ANIM_SPEEDS = new Set(["slow", "normal", "fast"]);
const PET_CLICK_ACTIONS = new Set(["single", "double"]);

const OPTIONAL_BOOL_KEYS = new Set([
  "petEffects",
  "notifyOnReset",
  "quietHoursEnabled",
  "petIdleFade",
  "petSnapEdge",
  "panelPinned",
]);

export const ALLOWED_SETTINGS_KEYS = Object.freeze(new Set([
  ...Object.keys(DEFAULT_SETTINGS),
  "customImageWorking",
  "customImageSweating",
  "customImageSleeping",
  "petEffects",
  "notifyOnReset",
  "quietHoursEnabled",
  "quietStartMin",
  "quietEndMin",
  "petAnimSpeed",
  "petOpacity",
  "petIdleFade",
  "petClickAction",
  "petSnapEdge",
  "panelPosition",
  "panelPinned",
  "panelX",
  "panelY",
  "panelWidth",
  "panelHeight",
  "hotkey",
]));

export function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function clampInt(val, min, max, fallback) {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val) || 0; // never -0: JSON would write it back as 0
  return Math.max(min, Math.min(max, n));
}

function nullableInt(val, min, max, fallback = null) {
  if (val === null) return null;
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val) || 0; // never -0: JSON would write it back as 0
  return Math.max(min, Math.min(max, n));
}

function validBool(val, fallback) {
  return typeof val === "boolean" ? val : fallback;
}

function validEnum(val, set, fallback) {
  return typeof val === "string" && set.has(val) ? val : fallback;
}

function normalizeStrategy(val, fallback) {
  if (val === "use_before_reset") return "use_before_reset_weekly";
  return validEnum(val, RANK_STRATEGIES, fallback);
}

/**
 * Strings in settings.json must be well-formed Unicode: a lone UTF-16 surrogate is written by
 * JSON.stringify as an escape (`\ud83d`) that the Rust backend's JSON parser rejects, so one bad
 * string would make the whole file unreadable there.
 */
function wellFormed(val) {
  return typeof val === "string" && val.isWellFormed();
}

/** Trims, keeps at most `max` Unicode scalar values (never half a surrogate pair), then trims again. */
function cleanShortText(val, max) {
  return Array.from(val.toWellFormed().trim()).slice(0, max).join("").trim();
}

export function sanitizeStringArray(val, fallback = []) {
  if (!Array.isArray(val)) return Array.isArray(fallback) ? [...fallback] : [];
  const out = [];
  const seen = new Set();
  for (const item of val) {
    if (!wellFormed(item)) continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function sanitizeAccountPrefs(val, fallback = {}) {
  if (!isPlainObject(val)) return isPlainObject(fallback) ? { ...fallback } : {};
  const out = {};
  for (const [id, pref] of Object.entries(val)) {
    if (BANNED_PROTO_KEYS.has(id) || !id.trim() || !wellFormed(id) || !isPlainObject(pref)) continue;
    const clean = {};
    if (typeof pref.alias === "string") {
      // Match Rust `str::trim()` (Unicode White_Space, including U+0085) + `.chars().take(40)` (P2-6).
      const trimmedEdge = pref.alias.toWellFormed().replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
      const trimmed = Array.from(trimmedEdge).slice(0, 40).join("").replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
      if (trimmed) clean.alias = trimmed;
    }
    if (pref.hidden === true) clean.hidden = true;
    if (pref.excludeScore === true) clean.excludeScore = true;
    if (typeof pref.notifyThreshold === "number" && Number.isFinite(pref.notifyThreshold)) {
      clean.notifyThreshold = Math.max(1, Math.min(90, Math.trunc(pref.notifyThreshold)));
    }
    if (wellFormed(pref.avatar) && pref.avatar.startsWith("data:image/") && pref.avatar.length <= 300_000) {
      clean.avatar = pref.avatar;
    }
    if (Object.keys(clean).length > 0) {
      out[id] = clean;
    }
  }
  return out;
}

export function sanitizeModelPrices(val, fallback = {}) {
  if (!isPlainObject(val)) return isPlainObject(fallback) ? { ...fallback } : {};
  const out = {};
  const REQUIRED_FIELDS = ["input", "output", "cacheRead", "cacheWrite"];
  for (const [model, entry] of Object.entries(val)) {
    if (BANNED_PROTO_KEYS.has(model) || !model.trim() || !wellFormed(model) || !isPlainObject(entry)) continue;
    const clean = {};
    let valid = true;
    for (const f of REQUIRED_FIELDS) {
      if (typeof entry[f] === "number" && Number.isFinite(entry[f]) && entry[f] >= 0) {
        clean[f] = entry[f] || 0; // -0 passes ">= 0" but JSON writes it back as 0
      } else {
        valid = false;
        break;
      }
    }
    if (!valid) continue;
    if (typeof entry.cacheWrite1h === "number" && Number.isFinite(entry.cacheWrite1h) && entry.cacheWrite1h >= 0) {
      clean.cacheWrite1h = entry.cacheWrite1h || 0;
    }
    out[model] = clean;
  }
  return out;
}

function sanitizeCustomImage(val, fallback = null) {
  if (val === null) return null;
  if (typeof val === "string") {
    if (val === "") return null;
    // Validate data:image/ prefix without imposing a 2M char cap that would wipe valid >1.43 MiB
    // custom pet images (HTTP layer already caps request bodies at MAX_BODY = 12 MiB).
    if (val.startsWith("data:image/") && val.isWellFormed()) return val;
  }
  return fallback;
}

function validPortValue(val, fallback = 8765) {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  const n = Math.trunc(val);
  return n >= 1024 && n <= 65535 ? n : fallback;
}

/**
 * Sanitizes a raw settings object against the AppSettings whitelist and type rules.
 * Invalid field types fall back to `fallback` (or `DEFAULT_SETTINGS`).
 * Returns `{ settings, repaired }` where `repaired` is true when raw had corrupt or dropped fields.
 */
export function sanitizeSettings(raw, fallback = DEFAULT_SETTINGS, defaultPort = 8765) {
  const base = isPlainObject(fallback) ? fallback : DEFAULT_SETTINGS;
  const src = isPlainObject(raw) ? raw : {};

  const sleepingThreshold = clampInt(src.sleepingThreshold, 0, 90, clampInt(base.sleepingThreshold, 0, 90, DEFAULT_SETTINGS.sleepingThreshold));
  const workingMin = Math.min(99, sleepingThreshold + 1);
  const workingFallback = clampInt(base.workingThreshold, workingMin, 99, Math.max(workingMin, DEFAULT_SETTINGS.workingThreshold));
  const workingThreshold = clampInt(src.workingThreshold, workingMin, 99, workingFallback);

  const out = {
    petSize: clampInt(src.petSize, 48, 128, clampInt(base.petSize, 48, 128, DEFAULT_SETTINGS.petSize)),
    workingThreshold,
    sleepingThreshold,
    scoreMode: validEnum(src.scoreMode, SCORE_MODES, validEnum(base.scoreMode, SCORE_MODES, DEFAULT_SETTINGS.scoreMode)),
    refreshIntervalSecs: clampInt(src.refreshIntervalSecs, 30, 3600, clampInt(base.refreshIntervalSecs, 30, 3600, DEFAULT_SETTINGS.refreshIntervalSecs)),
    notifyEnabled: validBool(src.notifyEnabled, validBool(base.notifyEnabled, DEFAULT_SETTINGS.notifyEnabled)),
    showAntigravityExtra: validBool(src.showAntigravityExtra, validBool(base.showAntigravityExtra, DEFAULT_SETTINGS.showAntigravityExtra)),
    launchAtStartup: validBool(src.launchAtStartup, validBool(base.launchAtStartup, DEFAULT_SETTINGS.launchAtStartup)),
    showPet: validBool(src.showPet, validBool(base.showPet, DEFAULT_SETTINGS.showPet)),
    petX: nullableInt(src.petX, -32768, 32768, nullableInt(base.petX, -32768, 32768, null)),
    petY: nullableInt(src.petY, -32768, 32768, nullableInt(base.petY, -32768, 32768, null)),
    petTheme: validEnum(src.petTheme, PET_THEMES, validEnum(base.petTheme, PET_THEMES, DEFAULT_SETTINGS.petTheme)),
    uiScale: clampInt(src.uiScale, 80, 125, clampInt(base.uiScale, 80, 125, DEFAULT_SETTINGS.uiScale)),
    appearance: validEnum(src.appearance, APPEARANCES, validEnum(base.appearance, APPEARANCES, DEFAULT_SETTINGS.appearance)),
    usageDisplay: validEnum(src.usageDisplay, USAGE_DISPLAYS, validEnum(base.usageDisplay, USAGE_DISPLAYS, DEFAULT_SETTINGS.usageDisplay)),
    resetFormat: validEnum(src.resetFormat, RESET_FORMATS, validEnum(base.resetFormat, RESET_FORMATS, DEFAULT_SETTINGS.resetFormat)),
    paceTick: validEnum(src.paceTick, PACE_TICKS, validEnum(base.paceTick, PACE_TICKS, DEFAULT_SETTINGS.paceTick)),
    language: validEnum(src.language, LANGUAGES, validEnum(base.language, LANGUAGES, DEFAULT_SETTINGS.language)),
    modelPrices: sanitizeModelPrices(src.modelPrices, sanitizeModelPrices(base.modelPrices, {})),
    showPicks: validBool(src.showPicks, validBool(base.showPicks, DEFAULT_SETTINGS.showPicks)),
    picksStrategy: normalizeStrategy(src.picksStrategy, normalizeStrategy(base.picksStrategy, DEFAULT_SETTINGS.picksStrategy)),
    picksScope: validEnum(src.picksScope, RANK_SCOPES, validEnum(base.picksScope, RANK_SCOPES, DEFAULT_SETTINGS.picksScope)),
    picksProvider: validEnum(src.picksProvider, PICKS_PROVIDERS, validEnum(base.picksProvider, PICKS_PROVIDERS, DEFAULT_SETTINGS.picksProvider)),
    picksCount: clampInt(src.picksCount, 1, 6, clampInt(base.picksCount, 1, 6, DEFAULT_SETTINGS.picksCount)),
    picksPinActive: validBool(src.picksPinActive, validBool(base.picksPinActive, DEFAULT_SETTINGS.picksPinActive)),
    picksPinnedIds: sanitizeStringArray(src.picksPinnedIds, sanitizeStringArray(base.picksPinnedIds, [])),
    hudCount: clampInt(src.hudCount, 1, 6, clampInt(base.hudCount, 1, 6, DEFAULT_SETTINGS.hudCount)),
    hudLayout: validEnum(src.hudLayout, HUD_LAYOUTS, validEnum(base.hudLayout, HUD_LAYOUTS, DEFAULT_SETTINGS.hudLayout)),
    hudStrategy: normalizeStrategy(src.hudStrategy, normalizeStrategy(base.hudStrategy, DEFAULT_SETTINGS.hudStrategy)),
    hudScope: validEnum(src.hudScope, RANK_SCOPES, validEnum(base.hudScope, RANK_SCOPES, DEFAULT_SETTINGS.hudScope)),
    hudPinActive: validBool(src.hudPinActive, validBool(base.hudPinActive, DEFAULT_SETTINGS.hudPinActive)),
    hudPinnedIds: sanitizeStringArray(src.hudPinnedIds, sanitizeStringArray(base.hudPinnedIds, [])),
    accountPrefs: sanitizeAccountPrefs(src.accountPrefs, sanitizeAccountPrefs(base.accountPrefs, {})),
    accountOrder: sanitizeStringArray(src.accountOrder, sanitizeStringArray(base.accountOrder, [])),
    accountSort: validEnum(src.accountSort, ACCOUNT_SORTS, validEnum(base.accountSort, ACCOUNT_SORTS, DEFAULT_SETTINGS.accountSort)),
    accountGroupByProvider: validBool(src.accountGroupByProvider, validBool(base.accountGroupByProvider, DEFAULT_SETTINGS.accountGroupByProvider)),
    ignoredAccounts: sanitizeStringArray(src.ignoredAccounts, sanitizeStringArray(base.ignoredAccounts, [])),
    panelLayout: validEnum(src.panelLayout, PANEL_LAYOUTS, validEnum(base.panelLayout, PANEL_LAYOUTS, DEFAULT_SETTINGS.panelLayout)),
    panelTheme: validEnum(src.panelTheme, PANEL_THEMES, validEnum(base.panelTheme, PANEL_THEMES, DEFAULT_SETTINGS.panelTheme)),
    panelOpacity: clampInt(src.panelOpacity, 0, 100, clampInt(base.panelOpacity, 0, 100, DEFAULT_SETTINGS.panelOpacity)),
    compactAccounts: validBool(src.compactAccounts, validBool(base.compactAccounts, DEFAULT_SETTINGS.compactAccounts)),
    claudeMinIntervalSecs: clampInt(src.claudeMinIntervalSecs, 60, 1800, clampInt(base.claudeMinIntervalSecs, 60, 1800, DEFAULT_SETTINGS.claudeMinIntervalSecs)),
    agyActiveRefreshSecs: normalizeAgyActiveRefreshSecs(
      Object.prototype.hasOwnProperty.call(src, "agyActiveRefreshSecs")
        ? src.agyActiveRefreshSecs
        : base.agyActiveRefreshSecs,
    ),
    showForecast: validBool(src.showForecast, validBool(base.showForecast, DEFAULT_SETTINGS.showForecast)),
    showUsageStats: validBool(src.showUsageStats, validBool(base.showUsageStats, DEFAULT_SETTINGS.showUsageStats)),
    trayStyle: validEnum(src.trayStyle, TRAY_STYLES, validEnum(base.trayStyle, TRAY_STYLES, DEFAULT_SETTINGS.trayStyle)),
    mobileEnabled: validBool(src.mobileEnabled, validBool(base.mobileEnabled, DEFAULT_SETTINGS.mobileEnabled)),
    mobilePort: validPortValue(src.mobilePort, validPortValue(base.mobilePort, defaultPort)),
    extraAccountDirs: sanitizeStringArray(src.extraAccountDirs, sanitizeStringArray(base.extraAccountDirs, [])),
    drawerHotkey: typeof src.drawerHotkey === "string"
      ? cleanShortText(src.drawerHotkey, 64)
      : (typeof base.drawerHotkey === "string" ? cleanShortText(base.drawerHotkey, 64) : DEFAULT_SETTINGS.drawerHotkey),
    petPrivacyMask: validBool(src.petPrivacyMask, validBool(base.petPrivacyMask, DEFAULT_SETTINGS.petPrivacyMask)),
  };

  // Optional desktop/Tauri fields: preserve only when present in raw (or fallback), strictly typed.
  for (const imgKey of ["customImageWorking", "customImageSweating", "customImageSleeping"]) {
    if (Object.prototype.hasOwnProperty.call(src, imgKey)) {
      out[imgKey] = sanitizeCustomImage(src[imgKey], Object.prototype.hasOwnProperty.call(base, imgKey) ? sanitizeCustomImage(base[imgKey], null) : null);
    } else if (Object.prototype.hasOwnProperty.call(base, imgKey)) {
      out[imgKey] = sanitizeCustomImage(base[imgKey], null);
    }
  }
  for (const bKey of OPTIONAL_BOOL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(src, bKey)) {
      out[bKey] = validBool(src[bKey], Object.prototype.hasOwnProperty.call(base, bKey) ? Boolean(base[bKey]) : false);
    } else if (Object.prototype.hasOwnProperty.call(base, bKey)) {
      out[bKey] = validBool(base[bKey], false);
    }
  }
  if (Object.prototype.hasOwnProperty.call(src, "quietStartMin") || Object.prototype.hasOwnProperty.call(base, "quietStartMin")) {
    const fb = clampInt(base.quietStartMin, 0, 1439, 23 * 60);
    out.quietStartMin = clampInt(src.quietStartMin, 0, 1439, fb);
  }
  if (Object.prototype.hasOwnProperty.call(src, "quietEndMin") || Object.prototype.hasOwnProperty.call(base, "quietEndMin")) {
    const fb = clampInt(base.quietEndMin, 0, 1439, 8 * 60);
    out.quietEndMin = clampInt(src.quietEndMin, 0, 1439, fb);
  }
  if (Object.prototype.hasOwnProperty.call(src, "petAnimSpeed") || Object.prototype.hasOwnProperty.call(base, "petAnimSpeed")) {
    out.petAnimSpeed = validEnum(src.petAnimSpeed, PET_ANIM_SPEEDS, validEnum(base.petAnimSpeed, PET_ANIM_SPEEDS, "normal"));
  }
  if (Object.prototype.hasOwnProperty.call(src, "petOpacity") || Object.prototype.hasOwnProperty.call(base, "petOpacity")) {
    out.petOpacity = clampInt(src.petOpacity, 30, 100, clampInt(base.petOpacity, 30, 100, 100));
  }
  if (Object.prototype.hasOwnProperty.call(src, "petClickAction") || Object.prototype.hasOwnProperty.call(base, "petClickAction")) {
    out.petClickAction = validEnum(src.petClickAction, PET_CLICK_ACTIONS, validEnum(base.petClickAction, PET_CLICK_ACTIONS, "single"));
  }
  if (Object.prototype.hasOwnProperty.call(src, "panelPosition") || Object.prototype.hasOwnProperty.call(base, "panelPosition")) {
    out.panelPosition = validEnum(src.panelPosition, PANEL_POSITIONS, validEnum(base.panelPosition, PANEL_POSITIONS, "pet"));
  }
  if (Object.prototype.hasOwnProperty.call(src, "panelX") || Object.prototype.hasOwnProperty.call(base, "panelX")) {
    out.panelX = nullableInt(src.panelX, -32768, 32768, nullableInt(base.panelX, -32768, 32768, null));
  }
  if (Object.prototype.hasOwnProperty.call(src, "panelY") || Object.prototype.hasOwnProperty.call(base, "panelY")) {
    out.panelY = nullableInt(src.panelY, -32768, 32768, nullableInt(base.panelY, -32768, 32768, null));
  }
  if (Object.prototype.hasOwnProperty.call(src, "panelWidth") || Object.prototype.hasOwnProperty.call(base, "panelWidth")) {
    out.panelWidth = nullableInt(src.panelWidth, 320, 680, nullableInt(base.panelWidth, 320, 680, null));
  }
  if (Object.prototype.hasOwnProperty.call(src, "panelHeight") || Object.prototype.hasOwnProperty.call(base, "panelHeight")) {
    out.panelHeight = nullableInt(src.panelHeight, 420, 1080, nullableInt(base.panelHeight, 420, 1080, null));
  }
  if (Object.prototype.hasOwnProperty.call(src, "hotkey") || Object.prototype.hasOwnProperty.call(base, "hotkey")) {
    out.hotkey = typeof src.hotkey === "string"
      ? cleanShortText(src.hotkey, 64)
      : (typeof base.hotkey === "string" ? cleanShortText(base.hotkey, 64) : "Ctrl+Alt+Q");
  }

  let repaired = !isPlainObject(raw);
  if (!repaired) {
    for (const [k, v] of Object.entries(src)) {
      if (!ALLOWED_SETTINGS_KEYS.has(k)) {
        repaired = true;
        break;
      }
      if (JSON.stringify(out[k]) !== JSON.stringify(v)) {
        repaired = true;
        break;
      }
    }
  }
  return { settings: out, repaired };
}

/**
 * Validates and merges an `update_settings` payload onto `current`.
 * - Rejects non-object payloads with HTTP 400.
 * - Drops unknown / prototype-pollution keys.
 * - For non-loopback callers, ignores all DESKTOP_ONLY_KEYS (even if absent from `current`).
 * - Falls back per-field to `current` when an incoming value has an invalid type.
 */
export function mergeSettingsUpdate(current, incoming, { isLoopback = false, defaultPort = 8765 } = {}) {
  if (!isPlainObject(incoming)) {
    throw Object.assign(new Error("invalid newSettings: expected plain object"), { code: 400 });
  }
  const cleanCurrent = sanitizeSettings(current, DEFAULT_SETTINGS, defaultPort).settings;
  const candidate = { ...cleanCurrent };
  for (const [k, v] of Object.entries(incoming)) {
    if (BANNED_PROTO_KEYS.has(k) || !ALLOWED_SETTINGS_KEYS.has(k)) continue;
    if (!isLoopback && DESKTOP_ONLY_SET.has(k)) continue;
    candidate[k] = v;
  }
  return sanitizeSettings(candidate, cleanCurrent, defaultPort).settings;
}

/**
 * Applies a partial `update_settings` patch (P2-3: clients send only the keys they changed, so a
 * stale window can no longer roll back fields another device just edited).
 * - Top-level keys replace their current value (same whitelist / desktop-only rules as
 *   `mergeSettingsUpdate`).
 * - `accountPrefs` is merged per account id: `{ id: pref }` replaces that account's prefs,
 *   `{ id: null }` removes them; other accounts' prefs are untouched.
 * Returns `{ settings, changedKeys }`.
 */
export function applySettingsPatch(current, patch, { isLoopback = false, defaultPort = 8765 } = {}) {
  if (!isPlainObject(patch)) {
    throw Object.assign(new Error("invalid patch: expected plain object"), { code: 400 });
  }
  const cleanCurrent = sanitizeSettings(current, DEFAULT_SETTINGS, defaultPort).settings;
  const incoming = {};
  for (const [k, v] of Object.entries(patch)) {
    if (BANNED_PROTO_KEYS.has(k)) continue;
    if (k === "accountPrefs") {
      if (!isPlainObject(v)) continue;
      const prefs = { ...cleanCurrent.accountPrefs };
      for (const [id, pref] of Object.entries(v)) {
        if (BANNED_PROTO_KEYS.has(id)) continue;
        if (pref === null) delete prefs[id];
        else if (isPlainObject(pref)) prefs[id] = pref;
      }
      incoming.accountPrefs = prefs;
    } else {
      incoming[k] = v;
    }
  }
  const settings = mergeSettingsUpdate(cleanCurrent, incoming, { isLoopback, defaultPort });
  const changedKeys = Object.keys(settings).filter(
    (k) => JSON.stringify(settings[k]) !== JSON.stringify(cleanCurrent[k]),
  );
  return { settings, changedKeys };
}
