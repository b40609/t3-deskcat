// Antigravity quota via the official standalone `agy` CLI (`agy -p /usage --output-format json`).
//
// Strictly parity with src-tauri/src/providers/antigravity_cli.rs:
// - Runs ONLY in the user's normal environment / OS keyring (single native `agy` sign-in).
// - NEVER opens, reads, copies or rewrites any OAuth token file.
// - Checks `agy --version >= 1.1.11` before running `/usage` (older versions ran `/usage` as a billed turn).
// - Permanently latches off an executable if stdout ever shows `num_turns > 0` or a non-empty `conversation_id`.
// - Aborts and kills the process tree immediately if stderr prints interactive sign-in prompts.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";

const PROBE_TIMEOUT_MS = 30_000;
const VERSION_TIMEOUT_MS = 5_000;
const MAX_OUTPUT_BYTES = 512 * 1024;
const MIN_VALID_RESET_TS = 946_684_800; // 2000-01-01T00:00:00Z
export const MIN_STANDALONE_VERSION = [1, 1, 11];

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
const latchedModelTurnExes = new Set();
let keyringCache = { checkedAt: 0, ok: false };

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

/** `ANTIGRAVITY_CLI_PATH`, the default install folder, or `agy` on PATH. */
export function findAgy(env = process.env) {
  const explicit = env.ANTIGRAVITY_CLI_PATH?.trim();
  if (explicit !== undefined && explicit !== "") {
    return isFile(explicit) ? explicit : null;
  }
  const exe = agyExeName();
  if (process.platform === "win32" && env.LOCALAPPDATA) {
    const installed = join(env.LOCALAPPDATA, "agy", "bin", exe);
    if (isFile(installed)) return installed;
  }
  const pathEnv = env.PATH ?? env.Path ?? "";
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, exe);
    if (isFile(candidate)) return candidate;
  }
  return null;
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

function probeEnv() {
  const env = { ...process.env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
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
      if (!disabled) {
        const frac = Number(bucket.remainingFraction ?? bucket.remaining_fraction);
        if (Number.isFinite(frac)) {
          remaining = Math.max(0, Math.min(100, Math.round(frac * 100)));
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
          resetAt,
        });
      } else if (groupName.includes("claude") || groupName.includes("gpt") || bucketId.startsWith("3p")) {
        extras.push({
          id: rawId || `3p-${spanSlug}`,
          label: `3P ${winTag}`,
          remainingPercent: remaining,
          resetAt,
        });
      } else if (groupName.includes("gemini") || bucketId.startsWith("gemini")) {
        const item = {
          id: rawId || `gemini-${spanSlug}`,
          label: winTag,
          remainingPercent: remaining,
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

function checkAgyVersion(exe, fp, workDir) {
  if (versionCache.has(fp)) return Promise.resolve({ ok: true, ver: versionCache.get(fp) });
  return new Promise((resolve) => {
    let done = false;
    let combined = "";
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    let child;
    try {
      child = spawn(exe, ["--version"], {
        cwd: workDir,
        env: probeEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: `無法執行 agy：${err.message}` });
      return;
    }
    const timer = setTimeout(() => {
      killChildTree(child);
      finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
    }, VERSION_TIMEOUT_MS);
    const onData = (d) => {
      if (combined.length < 4096) combined += String(d);
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("error", (err) => finish({ ok: false, error: `無法執行 agy：${err.message}` }));
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
        return;
      }
      const ver = parseSemver(combined);
      if (!ver) {
        finish({ ok: false, error: "無法確認 agy CLI 版本，請稍後重試" });
        return;
      }
      versionCache.set(fp, ver);
      finish({ ok: true, ver });
    });
  });
}

function spawnUsageSubprocess(exe, workDir) {
  return new Promise((resolve) => {
    let done = false;
    let stdout = "";
    let stderr = "";
    let authHit = false;
    let timedOut = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(res);
    };
    let child;
    try {
      child = spawn(exe, ["-p", "/usage", "--output-format", "json"], {
        cwd: workDir,
        env: probeEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (err) {
      finish({ ok: false, error: `無法執行 agy：${err.message}` });
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      killChildTree(child);
    }, PROBE_TIMEOUT_MS);
    child.stdout?.on("data", (d) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += String(d).slice(0, MAX_OUTPUT_BYTES - stdout.length);
    });
    child.stderr?.on("data", (d) => {
      if (stderr.length < MAX_OUTPUT_BYTES) stderr += String(d).slice(0, MAX_OUTPUT_BYTES - stderr.length);
      if (!authHit && containsInteractiveSignin(stderr)) {
        authHit = true;
        killChildTree(child);
      }
    });
    child.on("error", (err) => finish({ ok: false, error: `無法執行 agy：${err.message}` }));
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

/** Runs `agy -p /usage --output-format json` in the user's native environment (no token copy). */
export async function fetchAntigravityCliQuota(acc) {
  const now = nowSec();
  const exe = acc.exe ?? findAgy();
  if (!exe) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", "找不到 agy CLI"),
      networkHit: false,
      retryAfterSecs: null,
    };
  }
  const fp = exeFingerprint(exe);
  if (latchedModelTurnExes.has(fp)) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"),
      networkHit: false,
      retryAfterSecs: null,
    };
  }
  const workDir = probeWorkDir();
  const vRes = await checkAgyVersion(exe, fp, workDir);
  if (!vRes.ok) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", vRes.error),
      networkHit: false,
      retryAfterSecs: null,
    };
  }
  if (versionLt(vRes.ver, MIN_STANDALONE_VERSION)) {
    return {
      quota: errorAccount(
        acc.id,
        acc.name,
        now,
        "error",
        `agy CLI 版本過舊（需要 ${MIN_STANDALONE_VERSION.join(".")} 以上），無法安全讀取額度`,
      ),
      networkHit: false,
      retryAfterSecs: null,
    };
  }

  const run = await spawnUsageSubprocess(exe, workDir);
  if (!run.ok) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", run.error),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  if (outputShowsModelTurn(run.stdout)) {
    latchedModelTurnExes.add(fp);
    return {
      quota: errorAccount(acc.id, acc.name, now, "error", "agy CLI 未將 /usage 視為額度查詢，已停用背景輪詢以避免扣費"),
      networkHit: true,
      retryAfterSecs: null,
    };
  }
  if (run.authHit) {
    return {
      quota: errorAccount(acc.id, acc.name, now, "expired", "憑證已過期：請在終端機執行 agy 重新登入"),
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
      quota: errorAccount(acc.id, acc.name, now, "expired", "憑證已過期：請在終端機執行 agy 重新登入"),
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
