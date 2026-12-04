// Isolated-instance journey for settings writes and the auto-relay gate (P2-1 / P2-3 / P2-4).
// Runs the real `server/index.mjs` from a temp copy with its own APPDATA / USERPROFILE / LOCALAPPDATA
// and port (default 28765, VERIFY_PORT to override); it never talks to the production :8765 server
// and fails if the real %APPDATA%	3-deskcat files change. Needs Tailscale for the phone side and
// a built `dist/` (npm run build).
//   npm run journey:settings
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!existsSync(join(repo, "dist", "panel.html"))) throw new Error("dist/ missing: run npm run build first");

const REAL_DIR = join(process.env.APPDATA, "t3-deskcat");
const REAL = ["settings.json", "mobile_action_pairing.json", "auto-relay-switch.json", "auto-relay.json", "web-server.pid", "omnikit_dispositions.json"].map(
  (f) => join(REAL_DIR, f),
);
const fp = (p) => (existsSync(p) ? `${createHash("sha256").update(readFileSync(p)).digest("hex")}:${statSync(p).mtimeMs}` : "absent");

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  — ${detail}` : ""}`);
}

function tailscaleIp() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const e of entries ?? []) {
      if (e.family !== "IPv4" || e.internal) continue;
      const [a, b] = e.address.split(".").map(Number);
      if (a === 100 && b >= 64 && b < 128) return e.address;
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function invoke(base, cmd, args = {}, headers = {}) {
  const r = await fetch(`${base}/api/invoke/${cmd}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-DeskCat-Invoke": "1", ...headers },
    body: JSON.stringify(args),
  });
  const text = await r.text();
  let body = text;
  try {
    body = JSON.parse(text);
  } catch {}
  return { status: r.status, body };
}

async function waitHttp(url, ms = 30_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch {}
    await sleep(250);
  }
  return false;
}

/** Holds settings.json open with FileShare.None (what an AV scanner / editor lock looks like). */
function lockFile(path, seconds, newContent = null) {
  // Optional: rewrite the file through the exclusive handle, so "changed on disk but locked" is a
  // deterministic state (no window where the server could read the new bytes before the lock).
  const write = newContent == null
    ? ""
    : `$b=[Convert]::FromBase64String('${Buffer.from(newContent, "utf8").toString("base64")}'); $f.SetLength(0); $f.Write($b,0,$b.Length); $f.Flush($true); `;
  const ps = spawn(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$ErrorActionPreference='Stop'; $f=[IO.File]::Open('${path.replace(/'/g, "''")}','Open','ReadWrite','None'); try { ${write}[Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush(); Start-Sleep -Milliseconds ${Math.round(seconds * 1000)} } finally { $f.Close() }; [Console]::Out.WriteLine('UNLOCKED')`,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  let out = "";
  let errOut = "";
  ps.stderr.on("data", (d) => {
    errOut += d;
  });
  const locked = new Promise((res, rej) => {
    ps.stdout.on("data", (d) => {
      out += d;
      if (out.includes("LOCKED")) res();
    });
    ps.on("exit", (c) => (out.includes("LOCKED") ? null : rej(new Error(`lock helper exited ${c}: ${errOut.trim()}`))));
  });
  const done = new Promise((res) => ps.on("exit", res));
  return { locked, done };
}

const tsIp = tailscaleIp();
const realBefore = REAL.map(fp);
const root = mkdtempSync(join(tmpdir(), "deskcat-p2-verify-"));
const APP = join(root, "app");
const HOME = join(root, "home");
const APPDATA = join(root, "appdata");
const LOCALAPPDATA = join(root, "local");
const STATE = join(APPDATA, "t3-deskcat");
const SETTINGS = join(STATE, "settings.json");
const PORT = Number(process.env.VERIFY_PORT || 28765);
let server;

try {
  for (const d of [APP, HOME, STATE, LOCALAPPDATA]) mkdirSync(d, { recursive: true });
  cpSync(join(repo, "server"), join(APP, "server"), { recursive: true, filter: (s) => !s.endsWith(".test.mjs") });
  cpSync(join(repo, "shared"), join(APP, "shared"), { recursive: true });
  cpSync(join(repo, "dist"), join(APP, "dist"), { recursive: true });
  cpSync(join(repo, "package.json"), join(APP, "package.json"));
  symlinkSync(join(repo, "node_modules"), join(APP, "node_modules"), "junction");
  writeFileSync(
    SETTINGS,
    JSON.stringify({ language: "zh-TW", accountSort: "smart", appearance: "dark", hotkey: "Ctrl+Alt+Q", mobileEnabled: true }, null, 2),
  );
  writeFileSync(join(STATE, "auto-relay.json"), JSON.stringify({ enabled: false }));
  const relaySwitch = join(STATE, "auto-relay-switch.json");

  const env = { ...process.env };
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME", "T3CODE_HOME", "T3CODE_CLI_PATH", "OMNIKIT_REPO_ROOT", "OMNIKIT_COCKPIT_PORT", "DESKCAT_AGY_LATCH_FILE", "T3_DESKCAT_INCLUDE_AGY"]) delete env[k];
  Object.assign(env, { USERPROFILE: HOME, HOME, APPDATA, LOCALAPPDATA, DESKCAT_PORT: String(PORT), DESKCAT_INCLUDE_AGY: "0" });
  const log = join(root, "server.log");
  const logStream = createWriteStream(log);
  server = spawn(process.execPath, ["server/index.mjs"], { cwd: APP, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  server.stdout.pipe(logStream);
  server.stderr.pipe(logStream);
  const LOCAL = `http://127.0.0.1:${PORT}`;
  const TS = tsIp ? `http://${tsIp}:${PORT}` : null;
  check(`隔離 server 在 loopback :${PORT} 起來（正式 :8765 不動）`, await waitHttp(`${LOCAL}/panel.html`));
  check("隔離 server 在 Tailscale 位址起來", TS && (await waitHttp(`${TS}/panel.html`)), TS ?? "no tailscale");
  check("PID 檔寫在隔離 APPDATA", existsSync(join(STATE, "web-server.pid")));

  // ---------------------------------------------------------------- P2-1
  const st = await invoke(TS, "get_auto_relay_status");
  check("P2-1 Tailscale 未配對：canToggle=false", st.status === 200 && st.body.canToggle === false, `canToggle=${st.body?.canToggle}`);
  const off = await invoke(TS, "set_auto_relay_enabled", { enabled: true });
  check("P2-1 Tailscale 未配對：切自動接力 403、開關檔沒建立", off.status === 403 && !existsSync(relaySwitch), `status=${off.status} body=${off.body}`);
  const loc = await invoke(LOCAL, "set_auto_relay_enabled", { enabled: false });
  check("P2-1 loopback 桌機可切", loc.status === 200 && loc.body.canToggle === true, `status=${loc.status}`);
  const pair = await invoke(LOCAL, "create_mobile_action_pairing");
  const tok = { "x-deskcat-action-token": pair.body.token };
  const pairFile = join(STATE, "mobile_action_pairing.json");
  const pf = JSON.parse(readFileSync(pairFile, "utf8"));
  pf.scope = ["set_omnikit_disposition", "refresh_official_agy_quota"];
  writeFileSync(pairFile, JSON.stringify(pf));
  const legacy = await invoke(TS, "set_auto_relay_enabled", { enabled: true }, tok);
  const legacySt = await invoke(TS, "get_auto_relay_status", {}, tok);
  check(
    "P2-1 舊版配對（沒有 set_auto_relay_enabled scope）切換仍 403",
    legacy.status === 403 && legacySt.body.canToggle === false,
    `status=${legacy.status} canToggle=${legacySt.body?.canToggle}`,
  );
  const pair2 = await invoke(LOCAL, "create_mobile_action_pairing");
  const tok2 = { "x-deskcat-action-token": pair2.body.token };
  const on2 = await invoke(TS, "set_auto_relay_enabled", { enabled: true }, tok2);
  const off2 = await invoke(TS, "set_auto_relay_enabled", { enabled: false }, tok2);
  check("P2-1 新配對 token 可切（開→關 200）", on2.status === 200 && off2.status === 200 && off2.body.enabled === false, `${on2.status}/${off2.status}`);
  await invoke(LOCAL, "revoke_mobile_action_pairing");
  const revoked = await invoke(TS, "set_auto_relay_enabled", { enabled: true }, tok2);
  check("P2-1 撤銷後舊 token 403", revoked.status === 403, `status=${revoked.status}`);

  // ---------------------------------------------------------------- P2-3
  const s0 = await invoke(LOCAL, "get_snapshot");
  const p0 = await invoke(TS, "get_snapshot");
  const rev0 = s0.body.settingsRev;
  check("P2-3 快照帶 settingsRev（以開機時間起算）", typeof rev0 === "number" && rev0 > 1e12 && p0.body.settingsRev === rev0, `rev0=${rev0}`);
  const d1 = await invoke(LOCAL, "update_settings", { patch: { accountSort: "name" } });
  const r1 = d1.body.settingsRev;
  check("P2-3 桌機 patch accountSort 200、rev 遞增", d1.status === 200 && r1 > rev0 && d1.body.settings.accountSort === "name", `rev=${r1}`);
  // The phone still holds the rev0 view and only changes the language.
  const ph = await invoke(TS, "update_settings", { patch: { language: "en" } });
  const r2 = ph.body.settingsRev;
  check(
    "P2-3 舊畫面的手機只送 language：桌機剛改的 accountSort 沒被回滾",
    ph.status === 200 && r2 > r1 && ph.body.settings.accountSort === "name" && ph.body.settings.language === "en",
    `rev=${r2} accountSort=${ph.body.settings?.accountSort} language=${ph.body.settings?.language}`,
  );
  const disk1 = JSON.parse(readFileSync(SETTINGS, "utf8"));
  check("P2-3 讀回磁碟：兩邊的改動都在", disk1.accountSort === "name" && disk1.language === "en", `accountSort=${disk1.accountSort} language=${disk1.language}`);
  const evil = await invoke(TS, "update_settings", { patch: { hotkey: "Ctrl+X", ignoredAccounts: ["c:x"], mobilePort: 9999 } });
  const disk2 = JSON.parse(readFileSync(SETTINGS, "utf8"));
  check(
    "P2-3 手機 patch 桌機專屬欄位被忽略",
    evil.status === 200 && disk2.hotkey === "Ctrl+Alt+Q" && (disk2.ignoredAccounts ?? []).length === 0 && disk2.mobilePort !== 9999,
    `hotkey=${disk2.hotkey}`,
  );
  const bad = await invoke(LOCAL, "update_settings", { patch: [1, 2] });
  check("P2-3 非物件 patch 回 400", bad.status === 400, `status=${bad.status}`);
  // 12 concurrent single-account edits from two clients: the settings lock must keep every one.
  const ids = Array.from({ length: 12 }, (_, i) => `c:p${i}`);
  const answers = await Promise.all(
    ids.map((id, i) => invoke(i % 2 ? TS : LOCAL, "update_settings", { patch: { accountPrefs: { [id]: { alias: `A${i}` } } } })),
  );
  const disk3 = JSON.parse(readFileSync(SETTINGS, "utf8"));
  const kept = ids.filter((id, i) => disk3.accountPrefs?.[id]?.alias === `A${i}`);
  check("P2-3 兩端 12 筆並發 patch 全部 200 且全部落盤（無遺失更新）", answers.every((a) => a.status === 200) && kept.length === 12, `kept=${kept.length}/12`);
  const full = { ...disk3, appearance: "light" };
  const leg = await invoke(LOCAL, "update_settings", { newSettings: full });
  check("P2-3 舊版完整 newSettings 仍可用（相容）", leg.status === 200 && leg.body.settings.appearance === "light");
  await invoke(LOCAL, "update_settings", { patch: { appearance: "dark" } });

  // ---------------------------------------------------------------- P2-4
  const before = readFileSync(SETTINGS, "utf8");
  const snapBefore = (await invoke(LOCAL, "get_snapshot")).body;
  const lock = lockFile(SETTINGS, 5);
  await lock.locked;
  const t0 = Date.now();
  const lockedWrite = await invoke(LOCAL, "update_settings", { patch: { language: "ja" } });
  const took = Date.now() - t0;
  check(
    "P2-4 settings.json 被鎖：update_settings 回 503（不是假 200）",
    lockedWrite.status === 503 && /鎖定/.test(String(lockedWrite.body)),
    `status=${lockedWrite.status} ${took}ms body=${String(lockedWrite.body).slice(0, 60)}`,
  );
  const phoneLocked = await invoke(TS, "update_settings", { patch: { language: "ko" } });
  check("P2-4 手機寫入同樣 503", phoneLocked.status === 503, `status=${phoneLocked.status}`);
  const snapLocked = (await invoke(LOCAL, "get_snapshot")).body;
  check(
    "P2-4 寫失敗後記憶體設定沒變（language、rev 都同前）",
    snapLocked.settings.language === snapBefore.settings.language && snapLocked.settingsRev === snapBefore.settingsRev,
    `language=${snapLocked.settings.language} rev ${snapBefore.settingsRev}->${snapLocked.settingsRev}`,
  );
  const strays = readdirSync(STATE).filter((f) => f.endsWith(".tmp"));
  check("P2-4 沒留下 .tmp 殘檔", strays.length === 0, strays.join(","));
  await lock.done;
  check("P2-4 解鎖後磁碟內容與鎖前完全相同", readFileSync(SETTINGS, "utf8") === before);
  const retry = await invoke(LOCAL, "update_settings", { patch: { language: "ja" } });
  check("P2-4 解鎖後重試 200 並落盤", retry.status === 200 && JSON.parse(readFileSync(SETTINGS, "utf8")).language === "ja");

  // External edit + lock during a refresh: memory must never fall back to defaults, and the edit is
  // picked up after the unlock (the stamp is not consumed by the failed read).
  const ext = { ...JSON.parse(readFileSync(SETTINGS, "utf8")), language: "ko" };
  const lock2 = lockFile(SETTINGS, 3, JSON.stringify(ext, null, 2));
  await lock2.locked;
  const during = (await invoke(LOCAL, "refresh_now")).body;
  check(
    "P2-4 刷新時檔案被鎖：保留記憶體設定、不退回預設值",
    during.settings.accountSort === "name" && during.settings.hotkey === "Ctrl+Alt+Q" && during.settings.language === "ja",
    `accountSort=${during.settings.accountSort} hotkey=${during.settings.hotkey} language=${during.settings.language}`,
  );
  await lock2.done;
  const after = (await invoke(LOCAL, "refresh_now")).body;
  check("P2-4 解鎖後下一次刷新讀到外部改動（language=ko，rev 遞增）", after.settings.language === "ko" && after.settingsRev > during.settingsRev, `language=${after.settings.language}`);

  // External edit while temporarily locked (~450ms < retry budget): a concurrent patch on another
  // key must retry with a fresh disk read and preserve the external edit (P2-3 / P2-4).
  const curOnDisk = JSON.parse(readFileSync(SETTINGS, "utf8"));
  const ext2 = { ...curOnDisk, accountSort: "remaining_desc" };
  const lock3 = lockFile(SETTINGS, 0.45, JSON.stringify(ext2, null, 2));
  await lock3.locked;
  const retryMerged = await invoke(LOCAL, "update_settings", { patch: { language: "en" } });
  await lock3.done;
  const diskAfterTransient = JSON.parse(readFileSync(SETTINGS, "utf8"));
  check(
    "P2-3/P2-4 暫時鎖檔並外部修改 accountSort 後重試成功：兩邊改動都保留",
    retryMerged.status === 200 && diskAfterTransient.language === "en" && diskAfterTransient.accountSort === "remaining_desc",
    `status=${retryMerged.status} language=${diskAfterTransient.language} accountSort=${diskAfterTransient.accountSort}`,
  );

  // External edit without any lock before the next refresh: update_settings must still re-read disk first.
  writeFileSync(SETTINGS, JSON.stringify({ ...diskAfterTransient, accountSort: "smart" }, null, 2));
  const afterDirectExt = await invoke(LOCAL, "update_settings", { patch: { language: "zh-TW" } });
  const diskAfterDirect = JSON.parse(readFileSync(SETTINGS, "utf8"));
  check(
    "P2-3 未刷新前的外部寫入不被 update_settings 蓋回舊值",
    afterDirectExt.status === 200 && diskAfterDirect.accountSort === "smart" && diskAfterDirect.language === "zh-TW",
    `status=${afterDirectExt.status} accountSort=${diskAfterDirect.accountSort} language=${diskAfterDirect.language}`,
  );

  // Cross-process advisory lockfile (`settings.json.lock`, shared with Tauri): while another
  // writer holds the lock and saves `accountSort: "soonest_reset"`, Node must wait for unlock,
  // re-read disk, and preserve both changes without leaving a `.lock` file behind.
  const LOCK = `${SETTINGS}.lock`;
  writeFileSync(LOCK, JSON.stringify({ pid: process.pid, ts: Date.now() }));
  setTimeout(() => {
    const latest = JSON.parse(readFileSync(SETTINGS, "utf8"));
    writeFileSync(SETTINGS, JSON.stringify({ ...latest, accountSort: "soonest_reset" }, null, 2));
    unlinkSync(LOCK);
  }, 250);
  const afterCrossLock = await invoke(LOCAL, "update_settings", { patch: { language: "ja" } });
  const diskAfterCrossLock = JSON.parse(readFileSync(SETTINGS, "utf8"));
  check(
    "P2-3 跨程序鎖檔 settings.json.lock 釋放後讀寫合併，保留雙方變更且不殘留鎖檔",
    afterCrossLock.status === 200 &&
      diskAfterCrossLock.accountSort === "soonest_reset" &&
      diskAfterCrossLock.language === "ja" &&
      !existsSync(LOCK),
    `status=${afterCrossLock.status} accountSort=${diskAfterCrossLock.accountSort} language=${diskAfterCrossLock.language} lockExists=${existsSync(LOCK)}`,
  );

  const serverLog = readFileSync(log, "utf8");
  check("P2-4 server log 記錄重試後放棄（含嘗試次數）", /settings write failed after 7 attempt\(s\): (EPERM|EBUSY|EACCES)/.test(serverLog));
  check("P2-4 server log 記錄鎖檔讀取保留記憶體設定", /settings\.json unreadable \((EBUSY|EPERM|EACCES)\); keeping in-memory settings/.test(serverLog));
} finally {
  if (server) {
    server.kill();
    await new Promise((r) => (server.exitCode != null ? r() : server.on("exit", r)));
  }
  await sleep(300);
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (e) {
    console.log(`cleanup warning: ${e.message}`);
  }
}

const realAfter = REAL.map(fp);
check("真實 %APPDATA%\\t3-deskcat 設定／配對／開關／PID 檔前後不變", realAfter.every((v, i) => v === realBefore[i]));
check("隔離根已清除", !existsSync(root));
const failed = results.filter((r) => !r.ok);
console.log(`\n結果：${results.length - failed.length}/${results.length} 通過`);
process.exit(failed.length ? 1 : 0);
