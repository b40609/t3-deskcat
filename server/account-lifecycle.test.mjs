import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { buildCockpitExclusions, filterCockpitAccountsSummary, filterLiveAccounts } from "./account-lifecycle.mjs";
import { credStamp, discoverAccountLifecycle, discoverAccounts } from "./discovery.mjs";
import {
  buildT3CacheQuota,
  classifyT3CacheAuthState,
  inspectClaudeCredentials,
  inspectCodexAuth,
  readLocalClaudeQuota,
  readLocalCodexQuota,
  readT3CacheUpdatedAt,
} from "./providers.mjs";
import { QuotaCache } from "./quota-cache.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const NOW = 1_800_000_000;
const DAY = 86_400;

function makeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function makeTempHome(prefix = "dc-life-") {
  const root = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(root, ".t3", "userdata"), { recursive: true });
  mkdirSync(join(root, ".t3", "caches"), { recursive: true });
  return root;
}

function writeJson(filePath, obj) {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, JSON.stringify(obj), "utf8");
}

function makeFreePort() {
  return new Promise((res, rej) => {
    const srv = createNetServer();
    srv.once("error", rej);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      srv.close(() => res(addr.port));
    });
  });
}

async function waitForSnapshot(origin, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${origin}/api/snapshot`);
      if (r.status === 200) return await r.json();
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`timed out waiting for ${origin}/api/snapshot`);
}

async function invoke(origin, cmd, body = {}) {
  const r = await fetch(`${origin}/api/invoke/${cmd}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-DeskCat-Invoke": "1",
      Origin: origin,
    },
    body: JSON.stringify(body),
  });
  const text = await r.text();
  assert.equal(r.status, 200, `invoke ${cmd} failed (${r.status}): ${text}`);
  return JSON.parse(text);
}

test("停用（enabled: false）：排除所有供應商並阻止 native_cli / extra_dir 撿回；共享資料夾的啟用實例不被誤殺", () => {
  const home = makeTempHome();
  try {
    const validClaude = { claudeAiOauth: { accessToken: "fake-claude-tok", expiresAt: (NOW + 3600) * 1000 } };
    const validCodex = { tokens: { access_token: makeJwt({ exp: NOW + 3600 }) } };
    const extraDir = join(home, "custom-extra");

    writeJson(join(home, ".claude", ".credentials.json"), validClaude);
    writeJson(join(home, ".claude-shared", ".credentials.json"), validClaude);
    writeJson(join(home, ".codex", "auth.json"), validCodex);
    writeJson(join(extraDir, ".credentials.json"), validClaude);
    writeJson(join(home, ".t3", "caches", "antigravity.json"), {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt: new Date(NOW * 1000).toISOString(), windows: [{ id: "gemini-5h", usedPercent: 10 }] },
    });
    writeJson(join(home, ".t3", "userdata", "settings.json"), {
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", displayName: "claudeAgent", enabled: false, config: {} },
        // Disabled entry listed BEFORE enabled entry sharing the same homePath.
        claude_off: { driver: "claudeAgent", displayName: "Off", enabled: false, config: { homePath: "~/.claude-shared" } },
        claude_on: { driver: "claudeAgent", displayName: "On", enabled: true, config: { homePath: "~/.claude-shared" } },
        claude_extra_off: { driver: "claudeAgent", displayName: "ExtraOff", enabled: false, config: { homePath: extraDir } },
        codex: { driver: "codex", displayName: "Kai", enabled: false, config: {} },
        antigravity: { driver: "antigravity", displayName: "Antigravity", enabled: false, config: {} },
      },
    });

    const { accounts, excludedIds } = discoverAccountLifecycle([extraDir], { home, env: {}, now: NOW, includeAgy: false });
    assert.deepEqual(accounts.map((a) => a.id), ["claude:claude_on"]);
    for (const id of ["claude:claudeAgent", "claude:claude_off", "claude:claude_extra_off", "codex:codex", "ag:antigravity"]) {
      assert.ok(excludedIds.has(id), `expected ${id} in excludedIds`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("登出、憑證過期與毀損：在資料源排除且本地快取讀取守門拒絕復活", () => {
  const home = makeTempHome();
  try {
    // 1. Claude logged out (empty object / blank accessToken) & expired 18 days ago & corrupt JSON
    const cLoggedOut = join(home, ".claude-out");
    const cBlank = join(home, ".claude-blank");
    const cExpired = join(home, ".claude-old");
    const cCorrupt = join(home, ".claude-bad");
    const cValid = join(home, ".claude-ok");
    writeJson(join(cLoggedOut, ".credentials.json"), {});
    writeJson(join(cBlank, ".credentials.json"), { claudeAiOauth: { accessToken: "   " } });
    writeJson(join(cExpired, ".credentials.json"), {
      claudeAiOauth: { accessToken: "fake-old", expiresAt: (NOW - 18 * DAY) * 1000, subscriptionType: "pro" },
    });
    // Fresh-looking .claude.json alongside expired credentials must NOT resurrect the account as ok.
    writeJson(join(cExpired, ".claude.json"), {
      cachedUsageUtilization: {
        fetchedAtMs: (NOW - 60) * 1000,
        utilization: { five_hour: { utilization: 0 }, seven_day: { utilization: 0 } },
      },
    });
    mkdirSync(cCorrupt, { recursive: true });
    writeFileSync(join(cCorrupt, ".credentials.json"), "{broken", "utf8");
    writeJson(join(cValid, ".credentials.json"), {
      claudeAiOauth: { accessToken: "fake-ok", expiresAt: (NOW + 3600) * 1000 },
    });

    assert.equal(inspectClaudeCredentials(join(cLoggedOut, ".credentials.json"), NOW), "logged_out");
    assert.equal(inspectClaudeCredentials(join(cBlank, ".credentials.json"), NOW), "logged_out");
    assert.equal(inspectClaudeCredentials(join(cExpired, ".credentials.json"), NOW), "expired");
    assert.equal(inspectClaudeCredentials(join(cCorrupt, ".credentials.json"), NOW), "corrupt");
    assert.equal(inspectClaudeCredentials(join(cValid, ".credentials.json"), NOW), "valid");
    assert.equal(readLocalClaudeQuota("claude:old", "old", join(cExpired, ".credentials.json"), 0, NOW), null);

    // 2. Codex logged out / expired JWT / corrupt / valid
    const xOut = join(home, ".codex-out");
    const xExp = join(home, ".codex-exp");
    const xOk = join(home, ".codex-ok");
    writeJson(join(xOut, "auth.json"), { tokens: { access_token: "" } });
    writeJson(join(xExp, "auth.json"), { tokens: { access_token: makeJwt({ exp: NOW - 10 }) } });
    const d = new Date();
    const sessDir = join(
      xExp,
      "sessions",
      String(d.getFullYear()),
      String(d.getMonth() + 1).padStart(2, "0"),
      String(d.getDate()).padStart(2, "0"),
    );
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      join(sessDir, "rollout.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        timestamp: new Date((NOW - 10) * 1000).toISOString(),
        payload: { type: "token_count", rate_limits: { primary: { used_percent: 5, window_minutes: 300 } } },
      })}\n`,
    );
    writeJson(join(xOk, "auth.json"), { tokens: { access_token: makeJwt({ exp: NOW + 7200 }) } });

    assert.equal(inspectCodexAuth(join(xOut, "auth.json"), NOW), "logged_out");
    assert.equal(inspectCodexAuth(join(xExp, "auth.json"), NOW), "expired");
    assert.equal(inspectCodexAuth(join(xOk, "auth.json"), NOW), "valid");
    assert.equal(readLocalCodexQuota("codex:exp", "exp", xExp, 0, NOW), null);

    // 3. Antigravity T3 cache auth classification (`unsupported` stays valid/idle, never false logged_out)
    assert.equal(classifyT3CacheAuthState({ auth: null }), "logged_out");
    assert.equal(classifyT3CacheAuthState({ auth: { status: "unauthenticated" } }), "logged_out");
    assert.equal(classifyT3CacheAuthState({ auth: { status: "expired" } }), "expired");
    assert.equal(classifyT3CacheAuthState({ auth: { status: "revoked" } }), "expired");
    assert.equal(
      classifyT3CacheAuthState({ usageLimits: { windows: [], unavailable: { reason: "auth_required", message: "Sign in" } } }),
      "logged_out",
    );
    assert.equal(
      classifyT3CacheAuthState({
        usageLimits: { windows: [], unavailable: { reason: "unsupported", message: "Sign in with Google to see limits." } },
      }),
      "valid",
    );

    const agOutPath = join(home, ".t3", "caches", "ag_out.json");
    const agExpPath = join(home, ".t3", "caches", "ag_exp.json");
    const agUnsupPath = join(home, ".t3", "caches", "ag_unsup.json");
    writeJson(agOutPath, {
      auth: { status: "signed_out" },
      usageLimits: { checkedAt: new Date(NOW * 1000).toISOString(), windows: [{ id: "gemini-5h", usedPercent: 0 }] },
    });
    writeJson(agExpPath, {
      auth: { status: "invalid_grant" },
      usageLimits: { checkedAt: new Date(NOW * 1000).toISOString(), windows: [{ id: "gemini-5h", usedPercent: 0 }] },
    });
    writeJson(agUnsupPath, {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt: new Date(NOW * 1000).toISOString(), windows: [], unavailable: { reason: "unsupported", message: "Sign in with Google" } },
    });
    writeJson(join(home, ".t3", "userdata", "settings.json"), {
      providerInstances: {
        ag_out: { driver: "antigravity", enabled: true },
        ag_exp: { driver: "antigravity", enabled: true },
        ag_unsup: { driver: "antigravity", enabled: true },
      },
    });

    assert.equal(readT3CacheUpdatedAt(agOutPath, NOW), 0);
    assert.equal(readT3CacheUpdatedAt(agExpPath, NOW), 0);
    assert.equal(buildT3CacheQuota("ag:ag_out", "Out", JSON.parse(readFileSync(agOutPath, "utf8")), NOW).status, "expired");
    assert.equal(buildT3CacheQuota("ag:ag_exp", "Exp", JSON.parse(readFileSync(agExpPath, "utf8")), NOW).status, "expired");
    assert.equal(buildT3CacheQuota("ag:ag_unsup", "Unsup", JSON.parse(readFileSync(agUnsupPath, "utf8")), NOW).status, "idle");

    const found = discoverAccounts([], { home, env: {}, now: NOW, includeAgy: false });
    assert.deepEqual(
      found.map((a) => a.id).sort(),
      ["ag:ag_unsup", "claude:ok", "codex:ok"],
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("快取失效、暫時離線、401 撤銷不回退 100%、重新登入恢復與正常 0% 額度", () => {
  const home = makeTempHome();
  try {
    const writes = [];
    const cache = new QuotaCache({ path: join(home, "quota_cache.json"), write: (_, doc) => writes.push(structuredClone(doc)) });
    const ok = (id, pct, resetAt = NOW + 3600) => ({
      id,
      provider: "claude",
      name: id,
      plan: "Pro",
      effectiveRemaining: pct,
      primaryWindows: [{ label: "5h", remainingPercent: pct, resetAt }],
      extraWindows: [],
      status: "ok",
      error: null,
      updatedAt: NOW,
    });

    // Live account with 40% + live account with 0% (normal exhausted)
    cache.reconcile(ok("claude:live", 40), null, NOW);
    const zero = cache.reconcile(ok("claude:zero", 0), null, NOW);
    assert.equal(zero.status, "ok");
    assert.equal(zero.effectiveRemaining, 0);

    // 1. Transient offline preserves last_good as `stale` (live account stays visible).
    const offline = cache.reconcile(
      { ...ok("claude:live", 0), primaryWindows: [], status: "error", error: "連線失敗" },
      null,
      NOW + 60,
    );
    assert.equal(offline.status, "stale");
    assert.equal(offline.effectiveRemaining, 40);

    // 2. First-ever offline (no last_good) stays `error` (not silently treated as logged out).
    const firstOffline = cache.reconcile(
      { ...ok("claude:fresh_net", 0), primaryWindows: [], status: "error", error: "連線失敗" },
      null,
      NOW + 60,
    );
    assert.equal(firstOffline.status, "error");

    // 3. 401/403 revocation drops last_good and NEVER rolls over past reset to 100%.
    cache.reconcile(ok("claude:revoked", 25, NOW + 100), null, NOW);
    const revoked = cache.reconcile(
      { ...ok("claude:revoked", 0), primaryWindows: [], status: "expired", error: "授權過期，請重登" },
      null,
      NOW + 7 * DAY,
    );
    assert.equal(revoked.status, "expired");
    assert.deepEqual(revoked.primaryWindows, []);
    assert.equal(revoked.effectiveRemaining, 0);
    assert.equal(cache.lastGoodUpdatedAt("claude:revoked"), 0);
    assert.equal(cache.skipped("claude:revoked", ok("claude:revoked", 99), NOW + 8 * DAY).primaryWindows.length, 0);

    // 4. Known-revoked account encountering offline outage after restart stays `expired` (never resurrects).
    const revokedOffline = cache.reconcile(
      { ...ok("claude:revoked", 0), primaryWindows: [], status: "error", error: "連線失敗" },
      null,
      NOW + 8 * DAY + 10,
    );
    assert.equal(revokedOffline.status, "expired");
    assert.deepEqual(revokedOffline.primaryWindows, []);

    // 5. filterLiveAccounts excludes expired and t3Disabled, keeps ok/0%/stale/error.
    const results = new Map([
      ["claude:live", offline],
      ["claude:zero", zero],
      ["claude:fresh_net", firstOffline],
      ["claude:revoked", revokedOffline],
      ["ag:disabled", { ...ok("ag:disabled", 80), provider: "antigravity", t3Disabled: true }],
    ]);
    const discovered = [...results.keys()].map((id) => ({ id }));
    assert.deepEqual(
      filterLiveAccounts(results, discovered).map((a) => a.id),
      ["claude:live", "claude:zero", "claude:fresh_net"],
    );

    // 6. Re-login recovery (millisecond credStamp change + clearExpired + fresh 200 OK).
    const credPath = join(home, "cred.json");
    writeFileSync(credPath, '{"a":1}');
    utimesSync(credPath, new Date(1_800_000_000_100), new Date(1_800_000_000_100));
    const s1 = credStamp({ filePath: credPath });
    writeFileSync(credPath, '{"a":2}');
    utimesSync(credPath, new Date(1_800_000_000_500), new Date(1_800_000_000_500));
    const s2 = credStamp({ filePath: credPath });
    assert.notEqual(s1, s2, "same-second rewrite with different ms should bump credStamp");
    cache.clearExpired("claude:revoked");
    const recovered = cache.reconcile(ok("claude:revoked", 88), null, NOW + 9 * DAY);
    assert.equal(recovered.status, "ok");
    assert.equal(recovered.effectiveRemaining, 88);

    // 7. Prune removes stale/removed entries completely.
    assert.equal(cache.prune(new Set(["claude:zero"])), true);
    assert.deepEqual(Object.keys(cache.last_good), ["claude:zero"]);
    assert.deepEqual(Object.keys(cache.last_error), []);
    assert.deepEqual(Object.keys(cache.backoff), []);
    assert.equal(cache.prune(new Set(["claude:zero"])), false);
    cache.save();
    assert.equal(writes.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("指揮台 accounts_summary 過濾停用／登出／過期／ignore 帳號且保留其他供應商", () => {
  const exclusions = buildCockpitExclusions({
    t3Disabled: new Set(["claudeAgent", "antigravity"]),
    inactiveIds: new Set(["claude:kai", "ag:antigravity_out", "codex:codex_exp"]),
    ignoredIds: new Set(["ag:antigravity_ignored"]),
  });
  const doc = {
    b2: {
      accounts_summary: {
        accounts: [
          { provider: "claude", instance: "claudeAgent", used_pct: 0 },
          { provider: "claude", instance: "kai", used_pct: 10 },
          { provider: "agy", instance: "antigravity", used_pct: null },
          { provider: "agy", instance: "antigravity_out", used_pct: 20 },
          { provider: "agy", instance: "antigravity_ignored", used_pct: 30 },
          { provider: "agy", instance: "antigravity_live", used_pct: 50 },
          { provider: "codex", instance: "codex_exp", used_pct: 15 },
          { provider: "codex", instance: "codex", used_pct: 30 },
          { provider: "cursor", instance: "claudeAgent", used_pct: 40 },
        ],
      },
    },
  };
  const filtered = filterCockpitAccountsSummary(doc, exclusions);
  assert.deepEqual(
    filtered.b2.accounts_summary.accounts.map((a) => `${a.provider}:${a.instance}`),
    ["agy:antigravity_live", "codex:codex", "cursor:claudeAgent"],
  );
  // Original object must not be mutated.
  assert.equal(doc.b2.accounts_summary.accounts.length, 9);
});

test("端對端隔離伺服器：移除、停用、登出、過期不顯示假 100%，重啟無殘留，重新登入與 0% 正常運作", async () => {
  const root = mkdtempSync(join(tmpdir(), "dc-life-e2e-"));
  const home = join(root, "home");
  const appdata = join(root, "appdata", "Roaming");
  const localAppdata = join(root, "appdata", "Local");
  const stateDir = join(appdata, "t3-deskcat");
  const t3Userdata = join(home, ".t3", "userdata");
  const t3Caches = join(home, ".t3", "caches");
  const cockpitDir = join(home, ".omnikit", "cockpit");
  for (const d of [home, stateDir, localAppdata, t3Userdata, t3Caches, cockpitDir]) {
    mkdirSync(d, { recursive: true });
  }

  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 4 * 3600 * 1000).toISOString();
  const nowSec = Math.floor(Date.now() / 1000);

  // T3 instances: live (60%), zero-quota (0% - MUST stay), disabled, logged-out
  writeJson(join(t3Userdata, "settings.json"), {
    providerInstances: {
      claudeAgent: { driver: "claudeAgent", displayName: "claudeAgent", enabled: false, config: {} },
      ag_disabled: { driver: "antigravity", displayName: "DisabledAG", enabled: false, config: {} },
      ag_loggedout: { driver: "antigravity", displayName: "LoggedOutAG", enabled: true, config: {} },
      ag_live: { driver: "antigravity", displayName: "LiveAG", enabled: true, config: {} },
      ag_zero: { driver: "antigravity", displayName: "ZeroAG", enabled: true, config: {} },
    },
  });
  // Disabled Claude still has a valid-looking token file on disk (must NOT be picked up or probed).
  writeJson(join(home, ".claude", ".credentials.json"), {
    claudeAiOauth: { accessToken: "fake-disabled-claude", expiresAt: (nowSec + 7200) * 1000 },
  });
  // Orphan Claude expired 18 days ago with cachedUsageUtilization.
  writeJson(join(home, ".claude-kai", ".credentials.json"), {
    claudeAiOauth: { accessToken: "fake-expired-kai", expiresAt: (nowSec - 18 * DAY) * 1000 },
  });
  writeJson(join(home, ".claude-kai", ".claude.json"), {
    cachedUsageUtilization: { fetchedAtMs: (nowSec - 30) * 1000, utilization: { five_hour: { utilization: 0 } } },
  });
  // Logged-out Codex with blank token.
  writeJson(join(home, ".codex-empty", "auth.json"), { tokens: { access_token: "" } });

  writeJson(join(t3Caches, "ag_disabled.json"), {
    auth: { status: "authenticated" },
    usageLimits: { checkedAt: nowIso, windows: [{ id: "gemini-5h", usedPercent: 10, resetsAt: futureIso }] },
  });
  writeJson(join(t3Caches, "ag_loggedout.json"), {
    auth: { status: "unauthenticated" },
    usageLimits: { checkedAt: nowIso, windows: [{ id: "gemini-5h", usedPercent: 0, resetsAt: futureIso }] },
  });
  writeJson(join(t3Caches, "ag_live.json"), {
    auth: { status: "authenticated" },
    usageLimits: { checkedAt: nowIso, windows: [{ id: "gemini-5h", usedPercent: 40, resetsAt: futureIso }] },
  });
  writeJson(join(t3Caches, "ag_zero.json"), {
    auth: { status: "authenticated" },
    usageLimits: { checkedAt: nowIso, windows: [{ id: "gemini-5h", usedPercent: 100, resetsAt: futureIso }] },
  });

  // Pre-seed stale cache/history/notify files with ghost accounts (simulating pre-fix residual state).
  writeJson(join(stateDir, "quota_cache.json"), {
    last_good: {
      "claude:kai": {
        id: "claude:kai",
        provider: "claude",
        name: "kai",
        effectiveRemaining: 50,
        primaryWindows: [{ label: "5h", remainingPercent: 50, resetAt: nowSec - 10 * DAY }],
        extraWindows: [],
        status: "ok",
        updatedAt: nowSec - 18 * DAY,
      },
      "ag:ag_removed": {
        id: "ag:ag_removed",
        provider: "antigravity",
        name: "RemovedAG",
        effectiveRemaining: 90,
        primaryWindows: [{ label: "5h", remainingPercent: 90, resetAt: nowSec + 3600 }],
        extraWindows: [],
        status: "ok",
        updatedAt: nowSec - 60,
      },
      "ag:ag_loggedout": {
        id: "ag:ag_loggedout",
        provider: "antigravity",
        name: "LoggedOutAG",
        effectiveRemaining: 80,
        primaryWindows: [{ label: "5h", remainingPercent: 80, resetAt: nowSec + 3600 }],
        extraWindows: [],
        status: "ok",
        updatedAt: nowSec - 60,
      },
    },
    last_expired: { "claude:kai": "憑證過期（用一次即更新）" },
    last_attempt: { "claude:kai": nowSec - 18 * DAY },
    last_error: {},
    backoff: {},
    last_idle: [],
  });
  writeJson(join(stateDir, "history.json"), {
    samples: { "claude:kai": [[nowSec - 100, 50]], "claude:kai|5h": [[nowSec - 100, 50]], "ag:ag_live": [[nowSec - 100, 60]] },
  });
  writeJson(join(stateDir, "notify_state.json"), {
    low_notified: { "claude:kai": true },
    zero_notified: {},
    prev_effective: { "claude:kai": 50 },
    pending_resets: { "claude:kai|5h": [nowSec + 60, "claude:kai", "5h"] },
    quiet_backlog: [],
  });
  writeJson(join(stateDir, "settings.json"), { mobileEnabled: false, launchAtStartup: false, notifyEnabled: false });
  writeJson(join(stateDir, "auto-relay.json"), { enabled: false });
  writeJson(join(cockpitDir, "snapshot.json"), {
    schema_version: 2,
    contract_version: "2.1",
    generated_at: nowIso,
    b2: {
      accounts_summary: {
        accounts: [
          { provider: "claude", instance: "claudeAgent", used_pct: 0 },
          { provider: "claude", instance: "kai", used_pct: 0 },
          { provider: "agy", instance: "ag_disabled", used_pct: 10 },
          { provider: "agy", instance: "ag_loggedout", used_pct: 0 },
          { provider: "agy", instance: "ag_live", used_pct: 40 },
        ],
      },
    },
  });

  const startServer = async () => {
    const port = await makeFreePort();
    const env = { ...process.env };
    for (const k of [
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "T3CODE_HOME",
      "T3CODE_CLI_PATH",
      "OMNIKIT_REPO_ROOT",
      "OMNIKIT_COCKPIT_PORT",
      "DESKCAT_AGY_LATCH_FILE",
      "DESKCAT_AGY_PROFILES_DIR",
      "XDG_CONFIG_HOME",
      "T3_DESKCAT_INCLUDE_AGY",
    ]) delete env[k];
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appdata,
      LOCALAPPDATA: localAppdata,
      ...(/^[A-Za-z]:/.test(home) ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
      OMNIKIT_STATE_DIR: join(home, ".omnikit"),
      DESKCAT_PORT: String(port),
      DESKCAT_INCLUDE_AGY: "0",
    });
    const child = spawn(process.execPath, ["server/index.mjs"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const origin = `http://127.0.0.1:${port}`;
    await waitForSnapshot(origin);
    return {
      origin,
      stop: async () => {
        if (child.exitCode == null) {
          child.kill();
          await new Promise((r) => child.once("exit", r)).catch(() => {});
        }
      },
    };
  };

  let srv = null;
  try {
    // Boot #1: ghost accounts purged across API, contract, cockpit, and persisted caches.
    srv = await startServer();
    const snap1 = await invoke(srv.origin, "get_snapshot");
    assert.deepEqual(
      snap1.accounts.map((a) => [a.id, a.status, a.effectiveRemaining]).sort((a, b) => a[0].localeCompare(b[0])),
      [
        ["ag:ag_live", "ok", 60],
        ["ag:ag_zero", "ok", 0],
      ],
    );
    const legacy1 = await (await fetch(`${srv.origin}/api/snapshot`)).json();
    assert.deepEqual(legacy1.accounts.map((a) => a.id).sort(), ["ag:ag_live", "ag:ag_zero"]);

    const contract1 = JSON.parse(readFileSync(join(stateDir, "quota_v1.json"), "utf8"));
    assert.deepEqual(contract1.accounts.map((a) => a.accountId).sort(), ["ag:ag_live", "ag:ag_zero"]);

    const cockpit1 = await invoke(srv.origin, "get_omnikit_cockpit");
    assert.deepEqual(
      cockpit1.b2.accounts_summary.accounts.map((a) => `${a.provider}:${a.instance}`),
      ["agy:ag_live"],
    );

    if (existsSync(join(stateDir, "quota_cache.json"))) {
      const diskCache = JSON.parse(readFileSync(join(stateDir, "quota_cache.json"), "utf8"));
      assert.deepEqual(Object.keys(diskCache.last_good).sort(), ["ag:ag_live", "ag:ag_zero"]);
      assert.deepEqual(Object.keys(diskCache.last_expired), []);
    }
    const diskHistory = JSON.parse(readFileSync(join(stateDir, "history.json"), "utf8"));
    assert.equal("claude:kai" in diskHistory.samples, false);
    assert.equal("claude:kai|5h" in diskHistory.samples, false);
    assert.deepEqual(diskHistory.quarantined?.["claude:kai"]?.samples?.["claude:kai"], [[nowSec - 100, 50]]);
    assert.deepEqual(diskHistory.quarantined?.["claude:kai"]?.samples?.["claude:kai|5h"], [[nowSec - 100, 50]]);
    const diskNotify = JSON.parse(readFileSync(join(stateDir, "notify_state.json"), "utf8"));
    assert.equal("claude:kai" in diskNotify.low_notified, false);
    assert.equal("claude:kai|5h" in diskNotify.pending_resets, false);

    // Boot #2 (restart): still clean, no residual ghost accounts.
    await srv.stop();
    srv = await startServer();
    const snap2 = await invoke(srv.origin, "get_snapshot");
    assert.deepEqual(snap2.accounts.map((a) => a.id).sort(), ["ag:ag_live", "ag:ag_zero"]);

    // Re-login & re-enable recovery + removal of ag_live.
    writeJson(join(t3Caches, "ag_loggedout.json"), {
      auth: { status: "authenticated" },
      usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: "gemini-5h", usedPercent: 20, resetsAt: futureIso }] },
    });
    writeJson(join(t3Userdata, "settings.json"), {
      providerInstances: {
        claudeAgent: { driver: "claudeAgent", displayName: "claudeAgent", enabled: false, config: {} },
        ag_disabled: { driver: "antigravity", displayName: "DisabledAG", enabled: true, config: {} },
        ag_loggedout: { driver: "antigravity", displayName: "LoggedOutAG", enabled: true, config: {} },
        // ag_live intentionally removed
        ag_zero: { driver: "antigravity", displayName: "ZeroAG", enabled: true, config: {} },
      },
    });
    const snap3 = await invoke(srv.origin, "rescan_accounts");
    assert.deepEqual(
      snap3.accounts.map((a) => [a.id, a.effectiveRemaining]).sort((a, b) => a[0].localeCompare(b[0])),
      [
        ["ag:ag_disabled", 90],
        ["ag:ag_loggedout", 80],
        ["ag:ag_zero", 0],
      ],
    );
    const diskCache3 = JSON.parse(readFileSync(join(stateDir, "quota_cache.json"), "utf8"));
    assert.equal("ag:ag_live" in diskCache3.last_good, false, "removed account must be pruned from quota_cache.json");
  } finally {
    if (srv) await srv.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("端對端隔離伺服器：設定短暫失讀、ignore 與登出隔離歷史於 quarantined，重啟保留不復活，同身分復原且 24h 後過期", async () => {
  const root = mkdtempSync(join(tmpdir(), "dc-hist-e2e-"));
  const home = join(root, "home");
  const appdata = join(root, "appdata", "Roaming");
  const localAppdata = join(root, "appdata", "Local");
  const stateDir = join(appdata, "t3-deskcat");
  const t3Userdata = join(home, ".t3", "userdata");
  const t3Caches = join(home, ".t3", "caches");
  for (const d of [home, stateDir, localAppdata, t3Userdata, t3Caches]) {
    mkdirSync(d, { recursive: true });
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const oldTs = nowSec - 1200;
  const futureIso = new Date((nowSec + 4 * 3600) * 1000).toISOString();
  const validSettings = {
    providerInstances: {
      ag_live: { driver: "antigravity", displayName: "LiveAG", enabled: true, config: {} },
    },
  };
  const setCache = (status, usedPercent) =>
    writeJson(join(t3Caches, "ag_live.json"), {
      auth: { status },
      usageLimits: {
        checkedAt: new Date().toISOString(),
        windows: [{ id: "gemini-5h", usedPercent, resetsAt: futureIso }],
      },
    });

  writeJson(join(t3Userdata, "settings.json"), validSettings);
  setCache("authenticated", 30); // 70% remaining
  writeJson(join(stateDir, "history.json"), {
    samples: { "ag:ag_live": [[oldTs, 70]], "ag:ag_live|5h": [[oldTs, 70]] },
  });
  writeJson(join(stateDir, "settings.json"), { mobileEnabled: false, launchAtStartup: false, notifyEnabled: false });
  writeJson(join(stateDir, "auto-relay.json"), { enabled: false });

  const startServer = async () => {
    const port = await makeFreePort();
    const env = { ...process.env };
    for (const k of [
      "CLAUDE_CONFIG_DIR",
      "CODEX_HOME",
      "T3CODE_HOME",
      "T3CODE_CLI_PATH",
      "OMNIKIT_REPO_ROOT",
      "OMNIKIT_COCKPIT_PORT",
      "DESKCAT_AGY_LATCH_FILE",
      "DESKCAT_AGY_PROFILES_DIR",
      "XDG_CONFIG_HOME",
      "T3_DESKCAT_INCLUDE_AGY",
    ]) delete env[k];
    Object.assign(env, {
      HOME: home,
      USERPROFILE: home,
      APPDATA: appdata,
      LOCALAPPDATA: localAppdata,
      ...(/^[A-Za-z]:/.test(home) ? { HOMEDRIVE: home.slice(0, 2), HOMEPATH: home.slice(2) } : {}),
      OMNIKIT_STATE_DIR: join(home, ".omnikit"),
      DESKCAT_PORT: String(port),
      DESKCAT_INCLUDE_AGY: "0",
    });
    const child = spawn(process.execPath, ["server/index.mjs"], {
      cwd: REPO_ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const origin = `http://127.0.0.1:${port}`;
    await waitForSnapshot(origin);
    return {
      origin,
      stop: async () => {
        if (child.exitCode == null) {
          child.kill();
          await new Promise((r) => child.once("exit", r)).catch(() => {});
        }
      },
    };
  };

  const readHistory = () => JSON.parse(readFileSync(join(stateDir, "history.json"), "utf8"));
  let srv = null;
  try {
    // Boot #1: healthy account records history + identity.
    srv = await startServer();
    const snap1 = await invoke(srv.origin, "get_snapshot");
    assert.deepEqual(snap1.accounts.map((a) => [a.id, a.effectiveRemaining]), [["ag:ag_live", 70]]);
    const h1 = readHistory();
    assert.equal(h1.samples["ag:ag_live"][0][0], oldTs);
    assert.equal(h1.samples["ag:ag_live"][0][1], 70);
    assert.ok(h1.identities?.["ag:ag_live"]);
    const cid = h1.identities["ag:ag_live"];

    // 1. Transient settings corruption -> moved to quarantined, NOT permanently deleted, NOT in snapshot.
    writeFileSync(join(t3Userdata, "settings.json"), "{broken-json", "utf8");
    const snapCorrupt = await invoke(srv.origin, "rescan_accounts");
    assert.deepEqual(snapCorrupt.accounts, []);
    const hCorrupt = readHistory();
    assert.equal("ag:ag_live" in hCorrupt.samples, false);
    assert.equal(hCorrupt.quarantined?.["ag:ag_live"]?.canonicalId, cid);
    assert.equal(hCorrupt.quarantined["ag:ag_live"].samples["ag:ag_live"][0][0], oldTs);
    const qAt = hCorrupt.quarantined["ag:ag_live"].quarantinedAt;

    // 2. Restart while still unreadable -> stays quarantined, does NOT revive account.
    await srv.stop();
    srv = await startServer();
    const snapRestart = await invoke(srv.origin, "get_snapshot");
    assert.deepEqual(snapRestart.accounts, []);
    const hRestart = readHistory();
    assert.equal("ag:ag_live" in hRestart.samples, false);
    assert.equal(hRestart.quarantined?.["ag:ag_live"]?.quarantinedAt, qAt);

    // 3. Settings restored while account is logged out -> stays quarantined, never revives invalid account.
    writeJson(join(t3Userdata, "settings.json"), validSettings);
    setCache("unauthenticated", 10);
    const snapOut = await invoke(srv.origin, "rescan_accounts");
    assert.deepEqual(snapOut.accounts, []);
    const hOut = readHistory();
    assert.equal("ag:ag_live" in hOut.samples, false);
    assert.equal(hOut.quarantined?.["ag:ag_live"]?.quarantinedAt, qAt);

    // 4. Same identity returns with fresh 55% quota -> live quota is 55% (not old 70%), history restored + merged.
    setCache("authenticated", 45);
    const snapBack = await invoke(srv.origin, "rescan_accounts");
    assert.deepEqual(snapBack.accounts.map((a) => [a.id, a.effectiveRemaining]), [["ag:ag_live", 55]]);
    const hBack = readHistory();
    assert.equal(hBack.quarantined, undefined);
    assert.equal(hBack.samples["ag:ag_live"][0][0], oldTs);
    assert.equal(hBack.samples["ag:ag_live"][0][1], 70);
    assert.equal(hBack.samples["ag:ag_live"][hBack.samples["ag:ag_live"].length - 1][1], 55);

    // 5. Ignoring & un-ignoring via update_settings quarantines then restores history.
    await invoke(srv.origin, "update_settings", { patch: { ignoredAccounts: ["ag:ag_live"] } });
    const hIgn = readHistory();
    assert.equal("ag:ag_live" in hIgn.samples, false);
    assert.equal(hIgn.quarantined?.["ag:ag_live"]?.canonicalId, cid);
    await invoke(srv.origin, "update_settings", { patch: { ignoredAccounts: [] } });
    const hUnign = readHistory();
    assert.equal(hUnign.quarantined, undefined);
    assert.equal(hUnign.samples["ag:ag_live"][0][0], oldTs);

    // 6. Quarantine past 24h TTL is purged on restart and is NOT restored even after re-login.
    setCache("unauthenticated", 0);
    await invoke(srv.origin, "rescan_accounts");
    await srv.stop();
    const expiredDoc = readHistory();
    expiredDoc.quarantined["ag:ag_live"].quarantinedAt = nowSec - DAY - 10;
    writeJson(join(stateDir, "history.json"), expiredDoc);

    srv = await startServer();
    const hExpired = readHistory();
    assert.equal(hExpired.quarantined, undefined);
    setCache("authenticated", 20); // 80% remaining
    const snapAfterTtl = await invoke(srv.origin, "rescan_accounts");
    assert.deepEqual(snapAfterTtl.accounts.map((a) => [a.id, a.effectiveRemaining]), [["ag:ag_live", 80]]);
    const hAfterTtl = readHistory();
    assert.equal(hAfterTtl.samples["ag:ag_live"].some(([t]) => t === oldTs), false);
    assert.equal(hAfterTtl.samples["ag:ag_live"][hAfterTtl.samples["ag:ag_live"].length - 1][1], 80);
  } finally {
    if (srv) await srv.stop();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
