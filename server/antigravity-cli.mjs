// Antigravity quota via the official `agy` CLI:
// - Uses `agy usage --json` on agy >= 1.5.22 (dedicated read-only quota subcommand, no prompt session).
// - Falls back to `agy -p /usage --output-format json` on older 1.1.11–1.5.21 releases.
//
// Strictly parity with src-tauri/src/providers/antigravity_cli.rs:
// - Supports both the single native `agy` sign-in AND per-account user-signed-in `agy` profile homes
//   (`%APPDATA%\t3-deskcat\agy-profiles\<slug>`) with `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1`.
// - NEVER opens, reads, copies or rewrites any OAuth token file (filename existence check only).
// - Checks `agy --version >= 1.1.11` (standalone) / `>= 1.5.16` (isolated profile homes), and prefers
//   a validated >= 1.5.22 binary (including T3's managed `agy`) when available.
// - Runs a fail-closed isolation canary before any profile-home probe so it can never leak the OS keyring.
// - Permanently latches off an executable (persisted on disk) if stdout ever shows `num_turns > 0` or `conversation_id`.
// - Aborts and kills the process tree immediately if stdout/stderr prints interactive sign-in prompts.

import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { commitTmpSync } from "./atomic-write.mjs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { observationBindingPath, observationConfigDir, observationPath } from "./agy-observation.mjs";

const PROBE_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 5_000;
const PIPE_DRAIN_TIMEOUT_MS = 2_000;
const LOGIN_LAUNCH_COOLDOWN_MS = 5_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MIN_VALID_RESET_TS = 946_684_800; // 2000-01-01T00:00:00Z
const LOGIN_SCRIPT_PATH = resolve(import.meta.dirname, "..", "scripts", "agy-login.ps1");
export const MIN_STANDALONE_VERSION = [1, 1, 11];
export const MIN_ISOLATED_VERSION = [1, 5, 16];
export const MIN_USAGE_SUBCOMMAND_VERSION = [1, 5, 22];

const INTERACTIVE_SIGN_IN_MARKERS = [
  "authentication required",
  "please visit the url",
  "accounts.google.com/o/oauth2",
];

const SIGNED_OUT_PHRASES = [
  "not logged into antigravity",
  "not logged in",
  "not signed in",
  "not authenticated",
  "not-authenticated",
  "unauthenticated",
  "run agy login",
  "please sign in",
  "please log in",
  "sign in to antigravity",
  "no credentials",
  "authentication required",
];

const versionCache = new Map();
// Per-executable isolation canary result: "verified" | "leaked"
const isolationCanaryCache = new Map();
const latchedModelTurnExes = new Set();
const lastLoginLaunchAt = new Map();
let latchLoadedFrom = null;
let keyringCache = { checkedAt: 0, ok: false };

const ISOLATED_STRIP_ENV_KEYS = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_FORCE_FILE_TOKEN_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "GEMINI_HOME",
  "BROWSER",
  "ELECTRON_RUN_AS_NODE",
  "CHROME_CRASHPAD_PIPE_NAME",
  "SSH_CONNECTION",
  "SSH_CLIENT",
  "SSH_TTY",
  "SSH_AUTH_SOCK",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
]);

function deskcatConfigDir(env = process.env, home = homedir()) {
  const base =
    process.platform === "win32"
      ? env.APPDATA || join(home, "AppData", "Roaming")
      : env.XDG_CONFIG_HOME || join(home, ".config");
  return join(base, "t3-deskcat");
}

export function agyProfilesRoot(env = process.env, home = homedir()) {
  const custom = env.DESKCAT_AGY_PROFILES_DIR?.trim();
  if (custom) return resolve(custom);
  return join(deskcatConfigDir(env, home), "agy-profiles");
}

/**
 * Deterministic, collision-free, path-traversal-safe directory slug for an account id.
 * Strictly mirrors Rust `profile_slug_for_account`:
 * - Per-character replace of non-[A-Za-z0-9._-] with `_`
 * - ASCII lowercase, trim leading/trailing `.`, truncate to 48 chars (fallback `"acct"`)
 * - Append `-<first 10 hex of sha256(trimmed raw accountId)>` (prevents case/punctuation/CJK collisions
 *   and Windows reserved device names like CON/NUL/PRN).
 */
export function profileSlugForAccount(accountId) {
  const raw = String(accountId ?? "").trim();
  if (!raw || raw === "ag:agy") return null;
  const stripped = raw.startsWith("ag:") ? raw.slice(3) : raw;
  if (!stripped || stripped === "." || stripped === "..") return null;
  let mapped = "";
  for (const ch of stripped) {
    if (/[A-Za-z0-9._-]/.test(ch)) mapped += ch.toLowerCase();
    else mapped += "_";
  }
  const prefix = mapped.replace(/^\.+|\.+$/g, "").slice(0, 48) || "acct";
  const hash10 = createHash("sha256").update(raw, "utf8").digest("hex").slice(0, 10);
  return `${prefix}-${hash10}`;
}

/** Isolated `agy` home directory owned by DeskCat for one Antigravity account. */
export function profileHomeForAccount(accountId, env = process.env, home = homedir()) {
  const slug = profileSlugForAccount(accountId);
  if (!slug) return null;
  const root = agyProfilesRoot(env, home);
  const full = resolve(root, slug);
  // Strict containment check prevents any path traversal outside `agy-profiles`.
  const prefix = root.endsWith("\\") || root.endsWith("/") ? root : `${root}${process.platform === "win32" ? "\\" : "/"}`;
  if (process.platform === "win32") {
    if (!full.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  } else if (!full.startsWith(prefix)) {
    return null;
  }
  return full;
}

/** Filename-only check for whether an account's dedicated DeskCat `agy` profile has signed in. */
export function hasProfileSignin(accountId, env = process.env, home = homedir()) {
  const pHome = profileHomeForAccount(accountId, env, home);
  return pHome ? hasAgyFileToken(pHome) : false;
}

/** Builds a clean isolated env pointing `agy` exclusively at `profileHome` with file-only token storage. */
export function buildIsolatedEnv(profileHome, baseEnv = process.env) {
  const cleanHome = String(profileHome).replace(/^\\\\\?\\/, "");
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    if (ISOLATED_STRIP_ENV_KEYS.has(k.toUpperCase())) continue;
    env[k] = v;
  }
  env.USERPROFILE = cleanHome;
  env.HOME = cleanHome;
  env.XDG_CONFIG_HOME = join(cleanHome, ".config");
  env.XDG_DATA_HOME = join(cleanHome, ".local", "share");
  env.XDG_CACHE_HOME = join(cleanHome, ".cache");
  env.XDG_STATE_HOME = join(cleanHome, ".local", "state");
  env.APPDATA = join(cleanHome, "AppData", "Roaming");
  env.LOCALAPPDATA = join(cleanHome, "AppData", "Local");
  if (process.platform === "win32" && /^[A-Za-z]:[\\/]/.test(cleanHome)) {
    env.HOMEDRIVE = cleanHome.slice(0, 2);
    env.HOMEPATH = cleanHome.slice(2);
  }
  env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE = "1";
  env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  return env;
}

function defaultLatchFilePath() {
  if (process.env.DESKCAT_AGY_LATCH_FILE) return process.env.DESKCAT_AGY_LATCH_FILE;
  return join(deskcatConfigDir(), "agy-cli-latched.json");
}

function readLatchedSet(latchFile) {
  if (latchFile && latchFile !== latchLoadedFrom) {
    try {
      const parsed = JSON.parse(readFileSync(latchFile, "utf8"));
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item === "string" && item) latchedModelTurnExes.add(item);
        }
      }
    } catch {}
    latchLoadedFrom = latchFile;
  }
  return latchedModelTurnExes;
}

function isLatchedModelTurn(fp, latchFile = defaultLatchFilePath()) {
  if (latchFile && latchFile !== defaultLatchFilePath()) {
    try {
      const parsed = JSON.parse(readFileSync(latchFile, "utf8"));
      if (Array.isArray(parsed) && parsed.includes(fp)) return true;
    } catch {}
    return false;
  }
  return readLatchedSet(latchFile).has(fp);
}

function latchModelTurn(fp, latchFile = defaultLatchFilePath()) {
  const customFile = Boolean(latchFile && latchFile !== defaultLatchFilePath());
  let list;
  if (customFile) {
    let existing = [];
    try {
      const parsed = JSON.parse(readFileSync(latchFile, "utf8"));
      if (Array.isArray(parsed)) existing = parsed.filter((x) => typeof x === "string" && x);
    } catch {}
    const next = new Set(existing);
    next.add(fp);
    list = Array.from(next);
  } else {
    const set = readLatchedSet(latchFile);
    set.add(fp);
    list = Array.from(set);
  }
  if (!latchFile) return;
  try {
    mkdirSync(dirname(latchFile), { recursive: true });
    const tmp = `${latchFile}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 2), "utf8");
    commitTmpSync(tmp, latchFile);
  } catch {}
}

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function parseRfc3339(str) {
  if (typeof str !== "string" || !str.trim()) return null;
  const ms = Date.parse(str);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function agyExeName() {
  return process.platform === "win32" ? "agy.exe" : "agy";
}

function findT3ManagedAgy(env = process.env, home = homedir()) {
  const t3Home = env.T3CODE_HOME?.trim()
    ? env.T3CODE_HOME.trim().replace(/^~(?=$|[\\/])/, home)
    : join(home, ".t3");
  const platformDir =
    process.platform === "win32"
      ? process.arch === "arm64" ? "win32-arm64" : "win32-x64"
      : process.platform === "darwin"
        ? process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
        : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
  const versionsDir = join(t3Home, "tools", "antigravity-acp", platformDir, "versions");
  const exe = agyExeName();
  let best = null;
  let bestMtime = -1;
  try {
    for (const ent of readdirSync(versionsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const candidate = join(versionsDir, ent.name, exe);
      try {
        const st = statSync(candidate);
        if (st.isFile() && st.mtimeMs > bestMtime) {
          bestMtime = st.mtimeMs;
          best = candidate;
        }
      } catch {}
    }
  } catch {}
  return best;
}

function pushUniqueExe(list, seen, candidate) {
  if (!candidate || !isFile(candidate)) return;
  let key = candidate;
  try {
    key = realpathSync(candidate);
  } catch {}
  if (process.platform === "win32") key = key.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(candidate);
}

/** Collects all candidate `agy` binaries (installed, PATH, T3-managed) in discovery order. */
export function findAllAgyCandidates(env = process.env, home = homedir()) {
  if (env.ANTIGRAVITY_CLI_PATH !== undefined) {
    const explicit = String(env.ANTIGRAVITY_CLI_PATH).trim();
    // An explicit override is authoritative, even when wrong or empty (matches Rust find_agy).
    return explicit !== "" && isFile(explicit) ? [explicit] : [];
  }
  const out = [];
  const seen = new Set();
  const exe = agyExeName();
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    pushUniqueExe(out, seen, join(env.LOCALAPPDATA, "agy", "bin", exe));
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    pushUniqueExe(out, seen, join(dir, exe));
  }
  pushUniqueExe(out, seen, findT3ManagedAgy(env, home));
  return out;
}

/** `ANTIGRAVITY_CLI_PATH`, the default install folder, `agy` on PATH, or T3's managed `agy` binary. */
export function findAgy(env = process.env, home = homedir()) {
  return findAllAgyCandidates(env, home)[0] ?? null;
}

export function forceFileTokenStorage(raw) {
  const v = String(raw ?? "").trim().toLowerCase();
  return v !== "" && !["0", "false", "no", "off"].includes(v);
}

/**
 * Checks whether `~/.gemini/antigravity-cli/` contains any `*-oauth-token` file.
 * ONLY file names are checked; file contents are NEVER opened or read.
 */
export function hasAgyFileToken(home = homedir()) {
  const dir = join(home, ".gemini", "antigravity-cli");
  try {
    return readdirSync(dir, { withFileTypes: true }).some(
      (ent) => ent.isFile() && ent.name.endsWith("-oauth-token"),
    );
  } catch {
    return false;
  }
}

function hasWindowsKeyringSignin() {
  if (process.platform !== "win32") return true;
  const now = Date.now();
  if (now - keyringCache.checkedAt < 60_000) return keyringCache.ok;
  let ok = false;
  try {
    // Only checks target names listed by cmdkey; credentials/passwords are never printed or read.
    const out = execFileSync("cmdkey.exe", ["/list"], {
      encoding: "utf8",
      timeout: 3000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
    ok = out.toLowerCase().includes("gemini:antigravity");
  } catch {
    ok = false;
  }
  keyringCache = { checkedAt: now, ok };
  return ok;
}

/** Whether standalone `agy` has a stored sign-in (existence-only check; never reads secrets). */
export function hasAgySignin(home = homedir(), env = process.env) {
  if (forceFileTokenStorage(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE)) {
    return hasAgyFileToken(home);
  }
  return hasAgyFileToken(home) || hasWindowsKeyringSignin();
}

export function parseSemver(raw) {
  const m = String(raw ?? "").match(/(?:^|[^\d])(\d+)\.(\d+)\.(\d+)(?!\d)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function versionLt(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] < b[i];
  }
  return false;
}

export function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

/** True when `agy` supports the dedicated read-only `agy usage --json` subcommand (>= 1.5.22). */
export function supportsUsageSubcommand(ver) {
  return Array.isArray(ver) && ver.length === 3 && !versionLt(ver, MIN_USAGE_SUBCOMMAND_VERSION);
}

/** Builds argv for `agy` quota queries (`usage --json` on >= 1.5.22, `-p /usage --output-format json` otherwise). */
export function usageSubprocessArgs(ver, prefixArgs = []) {
  return [
    ...(prefixArgs ?? []),
    ...(supportsUsageSubcommand(ver) ? ["usage", "--json"] : ["-p", "/usage", "--output-format", "json"]),
  ];
}

export function exeFingerprint(exe) {
  let canon = exe;
  try {
    canon = realpathSync(exe);
  } catch {}
  try {
    const st = statSync(canon);
    return `${canon}|${Math.floor(st.mtimeMs / 1000)}|${st.size}`;
  } catch {
    return `${canon}|0|0`;
  }
}

function probeEnv(baseEnv = process.env) {
  const env = { ...baseEnv, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  delete env.BROWSER;
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

function killChildTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    try {
      const tk = spawn("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      tk.unref();
    } catch {}
  }
  try {
    child.kill("SIGKILL");
  } catch {}
}

function containsInteractiveSignin(text) {
  const lower = String(text ?? "").toLowerCase();
  return INTERACTIVE_SIGN_IN_MARKERS.some((m) => lower.includes(m));
}

export function outputLooksSignedOut(text) {
  if (!text) return false;
  const lower = String(text).toLowerCase();
  if (SIGNED_OUT_PHRASES.some((p) => lower.includes(p))) return true;
  for (const line of String(text).split(/\r?\n/)) {
    const idx = line.indexOf("AGY_ERROR:");
    if (idx < 0) continue;
    try {
      const v = JSON.parse(line.slice(idx + "AGY_ERROR:".length).trim());
      if (String(v?.status ?? "").toUpperCase() === "UNAUTHENTICATED" || v?.error_code === 401) {
        return true;
      }
    } catch {}
  }
  return false;
}

export function extractJsonObjects(stdout) {
  const out = [];
  const text = String(stdout ?? "");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const v = JSON.parse(trimmed);
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
    } catch {}
  }
  if (!out.length) {
    const start = text.indexOf("{");
    if (start >= 0) {
      try {
        const v = JSON.parse(text.slice(start).trim());
        if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
      } catch {}
    }
  }
  return out;
}

export function outputShowsModelTurn(stdout) {
  for (const v of extractJsonObjects(stdout)) {
    if (typeof v.num_turns === "number" && v.num_turns > 0) return true;
    if (typeof v.conversation_id === "string" && v.conversation_id.trim() !== "") return true;
  }
  return false;
}

/**
 * Parses `agy -p /usage --output-format json` `command.data.groups` into DeskCat windows.
 * Exact parity with Rust `parse_quota_groups_at`.
 */
export function parseQuotaGroups(raw, now = null) {
  const groups = Array.isArray(raw?.groups) ? raw.groups : [];
  let gemini5h = null;
  let geminiWk = null;
  const extras = [];

  for (const grp of groups) {
    if (!grp || typeof grp !== "object") continue;
    const groupName = String(grp.displayName ?? grp.name ?? "").toLowerCase();
    const buckets = Array.isArray(grp.buckets) ? grp.buckets : [];
    for (const bucket of buckets) {
      if (!bucket || typeof bucket !== "object") continue;
      const bucketId = String(bucket.bucketId ?? bucket.id ?? "").trim().toLowerCase();
      const win = String(bucket.window ?? "").toLowerCase();
      const isWeekly = win === "weekly" || bucketId.endsWith("weekly");
      const is5h = win === "5h" || bucketId.endsWith("5h");
      if (!isWeekly && !is5h) continue;

      const disabled = bucket.disabled === true;
      let remaining = 0;
      let precision = {};
      if (!disabled) {
        const frac = Number(bucket.remainingFraction ?? bucket.remaining_fraction);
        if (Number.isFinite(frac)) {
          remaining = Math.max(0, Math.min(100, Math.round(frac * 100)));
          if (remaining === 100 && frac !== 1) precision = { unconfirmedFull: true };
        }
      }

      const windowSecs = isWeekly ? 7 * 86_400 : 5 * 3600;
      let resetAt = parseRfc3339(bucket.resetTime ?? bucket.reset_time);
      if (resetAt != null && resetAt < MIN_VALID_RESET_TS) resetAt = null;
      if (resetAt != null && remaining === 100 && now != null && Math.abs(resetAt - now - windowSecs) <= 60) {
        resetAt = null;
      }

      const winTag = isWeekly ? "Wk" : "5h";
      const spanSlug = isWeekly ? "weekly" : "5h";
      const rawId = String(bucket.bucketId ?? bucket.id ?? "").trim();

      if (groupName.includes("argon") || bucketId.includes("argon")) {
        extras.push({
          id: rawId || `gemini-argon-${spanSlug}`,
          label: `Argon ${winTag}`,
          remainingPercent: remaining,
          ...precision,
          resetAt,
        });
      } else if (groupName.includes("claude") || groupName.includes("gpt") || bucketId.startsWith("3p")) {
        extras.push({
          id: rawId || `3p-${spanSlug}`,
          label: `3P ${winTag}`,
          remainingPercent: remaining,
          ...precision,
          resetAt,
        });
      } else if (groupName.includes("gemini") || bucketId.startsWith("gemini")) {
        const item = {
          id: rawId || `gemini-${spanSlug}`,
          label: winTag,
          remainingPercent: remaining,
          ...precision,
          resetAt,
        };
        if (isWeekly) {
          if (!geminiWk) geminiWk = item;
        } else if (!gemini5h) {
          gemini5h = item;
        }
      }
    }
  }

  const primary = [];
  if (gemini5h) primary.push(gemini5h);
  if (geminiWk) primary.push(geminiWk);
  return { primary, extras };
}

export function parseAgyReport(stdout, now = null) {
  const objs = extractJsonObjects(stdout);
  if (!objs.length) {
    return {
      ok: false,
      error: String(stdout ?? "").includes("{") ? "agy 用量報告格式無法解析：invalid JSON" : "agy 沒有輸出用量報告",
    };
  }
  let lastErr = null;
  for (const v of objs) {
    if (v.status === "SUCCESS") {
      const data = v?.command?.data;
      if (!data || typeof data !== "object") {
        lastErr = "agy 用量報告缺少資料";
        continue;
      }
      const { primary, extras } = parseQuotaGroups(data, now);
      if (!primary.length && !extras.length) {
        lastErr = "agy 用量報告沒有可用的額度";
        continue;
      }
      return { ok: true, primary, extras };
    }
    const detail = typeof v.error === "string" ? v.error : typeof v.response === "string" ? v.response : "";
    lastErr = (detail || "agy 回報失敗，請在終端機執行 agy 確認已登入").slice(0, 200);
  }
  return { ok: false, error: lastErr || "agy 沒有輸出用量報告" };
}

function probeWorkDir() {
  const base = process.env.APPDATA || tmpdir();
  const dir = join(base, "t3-deskcat", "agy-probe");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {}
  return dir;
}

function checkAgyVersion(exe, fp, workDir, opts = {}) {
  const skipCache = Boolean(opts.skipVersionCache);
  if (!skipCache && versionCache.has(fp)) return Promise.resolve({ ok: true, ver: versionCache.get(fp) });
  const timeoutMs = opts.versionTimeoutMs ?? VERSION_TIMEOUT_MS;
  const drainMs = opts.drainTimeoutMs ?? PIPE_DRAIN_TIMEOUT_MS;
  const spawnArgs = [...(opts.prefixArgs ?? []), "--version"];
  return new Promise((resolve) => {
    let done = false;
    let combined = "";
    let exitCode = null;
    let timer = null;
    let drainTimer = null;
    let child = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      try { child?.stdout?.destroy(); } catch {}
      try { child?.stderr?.destroy(); } catch {}
      resolve(res);
    };
    const settleVersion = (code) => {
      if (code !== 0) {
        finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
        return;
      }
      const ver = parseSemver(combined);
      if (!ver) {
        finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
        return;
      }
      if (!skipCache) versionCache.set(fp, ver);
      finish({ ok: true, ver });
    };
    try {
      child = spawn(exe, spawnArgs, {
        cwd: workDir,
        env: probeEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: `無法執行 agy：${err.message}` });
      return;
    }
    timer = setTimeout(() => {
      killChildTree(child);
      finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
    }, timeoutMs);
    const onData = (d) => {
      if (combined.length < 4096) combined += String(d);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => finish({ ok: false, error: `無法執行 agy：${err.message}` }));
    child.on("exit", (code) => {
      exitCode = code;
      if (!done && !drainTimer) {
        drainTimer = setTimeout(() => settleVersion(exitCode), drainMs);
      }
    });
    child.on("close", (code) => settleVersion(code ?? exitCode));
  });
}

function spawnUsageSubprocess(exe, workDir, opts = {}) {
  const timeoutMs = opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS;
  const drainMs = opts.drainTimeoutMs ?? PIPE_DRAIN_TIMEOUT_MS;
  const spawnArgs = usageSubprocessArgs(opts.ver, opts.prefixArgs);
  const env = opts.profileHome ? buildIsolatedEnv(opts.profileHome) : probeEnv();
  return new Promise((resolve) => {
    let done = false;
    let stdout = "";
    let stderr = "";
    let authHit = false;
    let timedOut = false;
    let timer = null;
    let drainTimer = null;
    let child = null;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearTimeout(drainTimer);
      try { child?.stdout?.destroy(); } catch {}
      try { child?.stderr?.destroy(); } catch {}
      resolve(res);
    };
    const scheduleDrain = () => {
      if (done || drainTimer) return;
      // Bounded drain prevents inherited grandchild pipes from blocking `close` forever.
      drainTimer = setTimeout(
        () => finish({ ok: true, stdout, stderr, authHit, timedOut }),
        drainMs,
      );
    };
    try {
      child = spawn(exe, spawnArgs, {
        cwd: workDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: `無法執行 agy：${err.message}` });
      return;
    }
    timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
      scheduleDrain();
    }, timeoutMs);
    const checkAuth = (text) => {
      if (!authHit && containsInteractiveSignin(text)) {
        authHit = true;
        killChildTree(child);
        scheduleDrain();
      }
    };
    child.stdout?.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += String(d).slice(0, MAX_OUTPUT_BYTES - stdout.length);
      checkAuth(stdout);
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += String(d).slice(0, MAX_OUTPUT_BYTES - stderr.length);
      checkAuth(stderr);
    });
    child.on("error", (err) => finish({ ok: false, error: `無法執行 agy：${err.message}` }));
    child.on("exit", () => scheduleDrain());
    child.on("close", () => finish({ ok: true, stdout, stderr, authHit, timedOut }));
  });
}

function errorAccount(id, name, now, status, msg) {
  return {
    id,
    provider: "antigravity",
    name,
    plan: null,
    effectiveRemaining: 0,
    primaryWindows: [],
    extraWindows: [],
    status,
    error: msg,
    updatedAt: now,
  };
}

/**
 * Fail-closed isolation self-check: runs `agy -p /usage` in an empty isolated temp home.
 * Only passes when `agy` explicitly reports signed-out / auth-required without succeeding.
 * If it succeeds (leaking the shared OS keyring), permanently latches this executable off isolated mode.
 */
async function ensureIsolatedCanary(exe, fp, opts = {}) {
  const skipCanaryCache = Boolean(opts.skipCanaryCache);
  if (!skipCanaryCache) {
    const cached = isolationCanaryCache.get(fp);
    if (cached === "verified") return { ok: true };
    if (cached === "leaked") {
      return { ok: false, error: "agy 隔離自檢失敗：可能讀到系統金鑰圈，已停用隔離探測" };
    }
  }
  const canaryHome = mkdtempSync(join(tmpdir(), "dc-agy-canary-"));
  try {
    mkdirSync(join(canaryHome, "AppData", "Roaming"), { recursive: true });
    mkdirSync(join(canaryHome, "AppData", "Local"), { recursive: true });
    const run = await spawnUsageSubprocess(exe, canaryHome, {
      ...opts,
      profileHome: canaryHome,
      probeTimeoutMs: Math.min(opts.probeTimeoutMs ?? PROBE_TIMEOUT_MS, 10_000),
    });
    if (!run.ok) return { ok: false, error: run.error };
    if (outputShowsModelTurn(run.stdout)) {
      latchModelTurn(fp, opts.latchFile ?? defaultLatchFilePath());
      return { ok: false, error: "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費" };
    }
    const parsed = parseAgyReport(run.stdout);
    if (parsed.ok) {
      if (!skipCanaryCache) isolationCanaryCache.set(fp, "leaked");
      return { ok: false, error: "agy 隔離自檢失敗：可能讀到系統金鑰圈，已停用隔離探測" };
    }
    if (run.authHit || outputLooksSignedOut(run.stdout) || outputLooksSignedOut(run.stderr)) {
      if (!skipCanaryCache) isolationCanaryCache.set(fp, "verified");
      return { ok: true };
    }
    return { ok: false, error: "agy 隔離自檢未確認拒絕（可能逾時或無回應），稍後重試" };
  } finally {
    try {
      rmSync(canaryHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
    } catch {}
  }
}

export async function resolveValidatedAgyExe({ explicitExe = null, isolated, env = process.env, home = homedir(), opts = {} }) {
  const minVer = isolated ? MIN_ISOLATED_VERSION : MIN_STANDALONE_VERSION;
  const latchFile = opts.latchFile ?? defaultLatchFilePath();
  const rawCandidates = Array.isArray(opts.candidates)
    ? opts.candidates
    : explicitExe
      ? [explicitExe]
      : findAllAgyCandidates(env, home);
  const candidates = rawCandidates.map((entry) =>
    typeof entry === "string" ? { exe: entry, prefixArgs: opts.prefixArgs, fingerprint: opts.fingerprint } : entry,
  );
  if (!candidates.length) {
    return { ok: false, error: "找不到 agy CLI，請先安裝官方 agy CLI 或 T3 Code" };
  }

  let lastErr = "找不到 agy CLI，請先安裝官方 agy CLI 或 T3 Code";
  const versionWorkDir = opts.workDir ?? probeWorkDir();
  const eligible = [];
  for (let idx = 0; idx < candidates.length; idx++) {
    const cand = candidates[idx];
    const exe = cand.exe;
    const candOpts = { ...opts, prefixArgs: cand.prefixArgs ?? opts.prefixArgs };
    const fp = cand.fingerprint ?? exeFingerprint(exe);
    if (isLatchedModelTurn(fp, latchFile)) {
      lastErr = "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費";
      continue;
    }
    const vRes = await checkAgyVersion(exe, fp, versionWorkDir, candOpts);
    if (!vRes.ok) {
      lastErr = vRes.error;
      continue;
    }
    if (versionLt(vRes.ver, minVer)) {
      lastErr = `agy CLI 版本過舊（需要 ${minVer.join(".")} 以上），無法安全讀取額度`;
      continue;
    }
    eligible.push({ exe, fp, ver: vRes.ver, idx, candOpts });
  }

  // Prefer binaries that support the dedicated `agy usage --json` subcommand (>= 1.5.22),
  // then higher semver, preserving discovery order on ties.
  eligible.sort((a, b) => {
    const subDiff = Number(supportsUsageSubcommand(b.ver)) - Number(supportsUsageSubcommand(a.ver));
    if (subDiff !== 0) return subDiff;
    const verDiff = compareSemver(b.ver, a.ver);
    if (verDiff !== 0) return verDiff;
    return a.idx - b.idx;
  });

  for (const item of eligible) {
    if (isolated) {
      const canary = await ensureIsolatedCanary(item.exe, item.fp, { ...item.candOpts, ver: item.ver });
      if (!canary.ok) {
        lastErr = canary.error;
        continue;
      }
    }
    return { ok: true, exe: item.exe, fp: item.fp, ver: item.ver, prefixArgs: item.candOpts.prefixArgs, latchFile };
  }
  return { ok: false, error: lastErr };
}

/**
 * Runs `agy usage --json` (>= 1.5.22) or `agy -p /usage --output-format json` (< 1.5.22)
 * either in the native environment (`opts.profileHome` omitted)
 * or inside a dedicated user-signed-in profile home (`opts.profileHome` set).
 * NEVER reads, copies or rewrites any OAuth token file.
 */
export async function fetchAntigravityCliQuota(acc, opts = {}) {
  const now = nowSec();
  const isolated = Boolean(opts.profileHome);
  const workDir = opts.workDir ?? (isolated ? opts.profileHome : probeWorkDir());
  if (isolated) {
    try {
      mkdirSync(join(opts.profileHome, "AppData", "Roaming"), { recursive: true });
      mkdirSync(join(opts.profileHome, "AppData", "Local"), { recursive: true });
    } catch {}
  }
  // Match Rust `fetch_antigravity_cli_quota`: for auto-discovered standalone `antigravity_cli`
  // accounts without explicit test overrides or `ANTIGRAVITY_CLI_PATH`, allow upgrading from a
  // lower-version discovered `acc.exe` to a validated >= 1.5.22 candidate (falling back to `acc.exe`).
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const allowStandaloneDiscoveryUpgrade =
    !isolated &&
    acc.kind === "antigravity_cli" &&
    !opts.prefixArgs &&
    !Array.isArray(opts.candidates) &&
    env.ANTIGRAVITY_CLI_PATH === undefined;
  let resolved = allowStandaloneDiscoveryUpgrade
    ? await resolveValidatedAgyExe({ explicitExe: null, isolated: false, env, home, opts: { ...opts, workDir } })
    : { ok: false, error: "" };
  if (!resolved.ok) {
    resolved = await resolveValidatedAgyExe({
      explicitExe: acc.exe ?? null,
      isolated,
      env,
      home,
      opts: { ...opts, workDir },
    });
  }
  if (!resolved.ok) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", resolved.error),
      networkHit: false,
      retryAfterSecs: null,
    };
  }
  const { exe, fp, ver, prefixArgs, latchFile } = resolved;

  const run = await spawnUsageSubprocess(exe, workDir, { ...opts, ver, prefixArgs });
  if (!run.ok) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", run.error),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  if (outputShowsModelTurn(run.stdout)) {
    latchModelTurn(fp, latchFile);
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  const expiredMsg = isolated
    ? "憑證已過期：請點擊「登入 agy」重新授權此帳號"
    : "憑證已過期：請在終端機執行 agy 重新登入";
  if (run.authHit) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "expired", expiredMsg),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  if (run.timedOut) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", "agy 回應逾時"),
      networkHit: true,
      retryAfterSecs: null,
    };
  }

  const parsed = parseAgyReport(run.stdout, now);
  if (parsed.ok) {
    const basis = parsed.primary.length ? parsed.primary : parsed.extras;
    const effective = basis.length ? Math.min(...basis.map((w) => w.remainingPercent)) : 0;
    return {
      quota: {
        id: acc.id,
        provider: "antigravity",
        name: acc.name,
        plan: null,
        effectiveRemaining: effective,
        primaryWindows: parsed.primary,
        extraWindows: parsed.extras,
        status: "ok",
        error: null,
        updatedAt: now,
      },
      networkHit: true,
      retryAfterSecs: null,
    };
  }

  if (outputLooksSignedOut(parsed.error) || outputLooksSignedOut(run.stdout) || outputLooksSignedOut(run.stderr)) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "expired", expiredMsg),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  const lowerMsg = parsed.error.toLowerCase();
  if (lowerMsg.includes("429") || lowerMsg.includes("rate limit") || lowerMsg.includes("resource_exhausted")) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "cooldown", parsed.error),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  return {
    quota: errorAccount(acc.id, acc.name, now, "error", parsed.error),
    networkHit: true,
    retryAfterSecs: null,
  };
}

/**
 * Opens an interactive terminal running the official `agy -p /usage` inside the account's
 * isolated DeskCat profile home so the user can complete Google sign-in directly in `agy`.
 * Validates CLI version, model-turn latch, and fail-closed isolation canary BEFORE launching.
 * DeskCat never touches, reads, or intercepts any OAuth tokens or authorization codes.
 */
export async function launchAgyProfileLogin(accountId, displayName, env = process.env, home = homedir(), opts = {}) {
  const isNative = accountId === "ag:agy";
  const pHome = isNative ? null : profileHomeForAccount(accountId, env, home);
  if (!isNative && !pHome) {
    throw new Error("不支援的帳號識別碼");
  }
  const nowMs = opts.nowMs ?? Date.now();
  if (!opts.skipCooldown) {
    const prevLaunch = lastLoginLaunchAt.get(accountId) ?? 0;
    if (nowMs - prevLaunch < LOGIN_LAUNCH_COOLDOWN_MS) {
      throw new Error("請稍候再試：此帳號的官方 agy 登入視窗剛開啟過");
    }
  }

  const resolved = await resolveValidatedAgyExe({
    explicitExe: opts.exe ?? null,
    isolated: !isNative,
    env,
    home,
    opts,
  });
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  const { exe } = resolved;

  if (pHome) {
    mkdirSync(join(pHome, "AppData", "Roaming"), { recursive: true });
    mkdirSync(join(pHome, "AppData", "Local"), { recursive: true });
  }
  const childEnv = pHome ? buildIsolatedEnv(pHome, env) : probeEnv(env);
  childEnv.DESKCAT_LOGIN_EXE = exe;
  childEnv.DESKCAT_LOGIN_LABEL = String(displayName || accountId).slice(0, 80);
  childEnv.DESKCAT_LOGIN_HOME = pHome || "(系統預設環境)";

  if (opts.dryRun) {
    if (!opts.skipCooldown) lastLoginLaunchAt.set(accountId, nowMs);
    return { launched: true, profileHome: pHome, exe };
  }

  if (process.platform === "win32") {
    // Use `cmd.exe /c start` (without detached DETACHED_PROCESS) so a foreground visible console
    // always pops up even when Node itself runs under `conhost.exe --headless -WindowStyle Hidden`.
    // Arguments are strictly static (no user input, no -EncodedCommand, no -WindowStyle Hidden);
    // all dynamic values travel exclusively via environment variables.
    const spawnArgs = existsSync(LOGIN_SCRIPT_PATH)
      ? ["/c", "start", "T3 DeskCat agy", "powershell.exe", "-NoProfile", "-File", LOGIN_SCRIPT_PATH]
      : ["/c", "start", "T3 DeskCat agy", exe, "-p", "/usage"];
    const launcher = spawn("cmd.exe", spawnArgs, {
      cwd: pHome || home,
      env: childEnv,
      windowsHide: true,
      stdio: "ignore",
    });
    launcher.unref();
    if (!opts.skipCooldown) lastLoginLaunchAt.set(accountId, nowMs);
    return { launched: true, profileHome: pHome };
  }
  throw new Error("此平台請於終端機手動執行 agy 登入");
}

/** Removes an account's dedicated DeskCat `agy` profile home, returning it to offline local-usage mode. */
export function clearAgyProfileLogin(accountId, env = process.env, home = homedir()) {
  const pHome = profileHomeForAccount(accountId, env, home);
  if (!pHome) throw new Error("不支援清除此帳號的獨立設定目錄");
  try {
    rmSync(pHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch (err) {
    throw new Error(`無法移除獨立設定目錄：${err.message}`);
  }
  const path = observationPath(observationConfigDir(env, home), accountId.trim());
  if (path) {
    try {
      rmSync(path, { force: true });
      rmSync(observationPath(observationConfigDir(env, home), accountId.trim(), true), { force: true });
      rmSync(observationBindingPath(path), { force: true });
    } catch (err) {
      throw new Error(`無法移除此帳號的額度觀測資料：${err.message}`);
    }
  }
  return { cleared: true };
}
