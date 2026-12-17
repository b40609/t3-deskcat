// Account discovery — pure Node.js parity with src-tauri/src/discovery.rs.
// Strictly read-only: discovers T3 Code, Claude Code, Codex, and extra folders.
// Antigravity accounts come only from T3 instances and are read from T3's usage cache.

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import { findAgy, hasAgySignin } from "./antigravity-cli.mjs";
import { t3DisabledInstanceIdsFrom } from "./probe-policy.mjs";
import { cacheHasFreshLimits, inspectClaudeCredentials, inspectCodexAuth, inspectT3AntigravityCache } from "./providers.mjs";

const AGY_COEXIST_ACTIVITY_SECS = 7 * 24 * 3600;

export function sha256Hex(input) {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

export function expandTilde(home, raw) {
  const trimmed = String(raw ?? "").trim();
  if (trimmed === "~") return home;
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

function canonicalReal(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

export function canonicalPathId(provider, filePath) {
  return canonicalDirId(provider, dirname(filePath));
}

/** Same hash as `canonicalPathId` for a file inside `dir` (keeps ids stable across sources). */
export function canonicalDirId(provider, dir) {
  const norm = canonicalReal(dir).replace(/^\\\\\?\\/, "").replace(/\\/g, "/");
  const key = process.platform === "win32" ? norm.toLowerCase() : norm;
  return `${provider}:path:${sha256Hex(key).slice(0, 12)}`;
}

function isFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function dirLabel(dir) {
  const b = basename(dir).replace(/^\.+/, "");
  return b || dir;
}

function idAndName(home, dir, kind, base, defaultName) {
  const normDir = resolve(dir);
  const normBase = resolve(join(home, base));
  const normCodexCfg = resolve(join(home, ".config", "codex"));
  if (normDir === normBase || (kind === "codex" && normDir === normCodexCfg)) {
    return [`${kind}:default`, defaultName];
  }
  const fileName = basename(normDir);
  if (resolve(dirname(normDir)) === resolve(home) && fileName.startsWith(base)) {
    const tail = fileName.slice(base.length);
    if (tail.length > 1 && ["-", "_", "."].includes(tail[0])) {
      const rest = tail.slice(1);
      return [`${kind}:${rest.toLowerCase()}`, rest];
    }
  }
  const label = dirLabel(normDir);
  return [`${kind}:dir:${label.toLowerCase()}`, label];
}

function siblingDirs(home, base) {
  let entries;
  try {
    entries = readdirSync(home, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && e.name.startsWith(base))
    .filter((e) => {
      const tail = e.name.slice(base.length);
      return tail.length > 1 && ["-", "_", "."].includes(tail[0]);
    })
    .map((e) => join(home, e.name))
    .sort();
}

function defaultCodexAuth(home, env = process.env) {
  const candidates = [];
  const envHome = env.CODEX_HOME?.trim();
  if (envHome) candidates.push(join(envHome, "auth.json"));
  candidates.push(join(home, ".config", "codex", "auth.json"));
  candidates.push(join(home, ".codex", "auth.json"));
  return candidates.find((p) => existsSync(p)) ?? null;
}

class Seen {
  constructor() {
    this.paths = new Set();
    this.ids = new Set();
  }
  _norm(filePath) {
    const key = canonicalReal(filePath);
    return process.platform === "win32" ? key.toLowerCase() : key;
  }
  first(filePath, id) {
    if (this.ids.has(id)) return false;
    const normKey = this._norm(filePath);
    if (this.paths.has(normKey)) return false;
    this.paths.add(normKey);
    this.ids.add(id);
    return true;
  }
  block(filePath, id = null) {
    if (filePath) this.paths.add(this._norm(filePath));
    if (id) this.ids.add(id);
  }
}

function t3UserdataDir(home, env = process.env) {
  const t3Env = env.T3CODE_HOME?.trim();
  return t3Env ? join(expandTilde(home, t3Env), "userdata") : join(home, ".t3", "userdata");
}

/** T3 Code's per-instance provider cache folder (`~/.t3/caches`). */
export function t3CachesDir(home = homedir(), env = process.env) {
  return join(dirname(t3UserdataDir(home, env)), "caches");
}

// Disabled T3 provider instance ids (`enabled === false`). Read/parse failure = none disabled.
export function t3DisabledInstanceIds(home = homedir(), env = process.env) {
  try {
    return t3DisabledInstanceIdsFrom(JSON.parse(readFileSync(join(t3UserdataDir(home, env), "settings.json"), "utf8")));
  } catch {
    return new Set();
  }
}

function discoverT3(home, seen, accounts, excludedIds, { now, env }) {
  const t3Userdata = t3UserdataDir(home, env);
  const settingsPath = join(t3Userdata, "settings.json");
  if (!existsSync(settingsPath)) return;
  let json;
  try {
    json = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return;
  }
  const instances = json?.providerInstances;
  if (!instances || typeof instances !== "object") return;

  const disabledIds = t3DisabledInstanceIdsFrom(json);
  const entries = Object.entries(instances).filter(([, cfg]) => cfg && typeof cfg === "object");
  // Process enabled instances before disabled ones so a disabled instance sharing the same
  // home folder cannot shadow an enabled instance, while still blocking native_cli fallback
  // when no enabled instance owns that folder.
  const enabledEntries = entries.filter(([instanceId]) => !disabledIds.has(instanceId));
  const disabledEntries = entries.filter(([instanceId]) => disabledIds.has(instanceId));

  for (const [instanceId, cfg] of enabledEntries) {
    const driver = typeof cfg.driver === "string" ? cfg.driver : "";
    const displayName =
      typeof cfg.displayName === "string" && cfg.displayName.trim() ? cfg.displayName.trim() : instanceId;
    const rawHome = cfg?.config?.homePath;
    const homePath = typeof rawHome === "string" && rawHome.trim() ? expandTilde(home, rawHome) : null;

    if (driver === "claudeAgent") {
      const dir = homePath ?? join(home, ".claude");
      const cred = join(dir, ".credentials.json");
      const id = `claude:${instanceId}`;
      if (!existsSync(cred)) {
        excludedIds.add(id);
        continue;
      }
      if (inspectClaudeCredentials(cred, now) !== "valid") {
        seen.block(cred, id);
        excludedIds.add(id);
        continue;
      }
      if (seen.first(cred, id)) {
        accounts.push({
          kind: "claude",
          provider: "claude",
          id,
          name: displayName,
          filePath: cred,
          configDir: dir,
          sourceKind: "t3",
          t3InstanceId: instanceId,
          credentialKind: "claude_credentials_json",
          canonicalId: canonicalPathId("claude", cred),
        });
      }
    } else if (driver === "antigravity") {
      // Quota comes from T3's own cache `~/.t3/caches/<instance id>.json` (usageLimits + non-secret auth status).
      // No credential file is checked, read or copied.
      const acpDir = join(t3Userdata, "providers", "antigravity", sha256Hex(instanceId), "antigravity-acp");
      const cachePath = join(t3CachesDir(home, env), `${instanceId}.json`);
      const id = `ag:${instanceId}`;
      if (!isDir(acpDir) && !isFile(cachePath)) {
        excludedIds.add(id);
        continue;
      }
      const cacheAuth = isFile(cachePath) ? inspectT3AntigravityCache(cachePath) : "missing";
      if (cacheAuth === "logged_out" || cacheAuth === "expired") {
        seen.block(cachePath, id);
        excludedIds.add(id);
        continue;
      }
      if (seen.first(cachePath, id)) {
        accounts.push({
          kind: "antigravity",
          provider: "antigravity",
          id,
          name: displayName,
          filePath: cachePath,
          cachePath,
          configDir: acpDir,
          sourceKind: "t3",
          t3InstanceId: instanceId,
          credentialKind: "t3_usage_cache",
          canonicalId: canonicalDirId("antigravity", acpDir),
        });
      }
    } else if (driver === "codex") {
      // If this T3 Codex instance declares its own `homePath` (e.g. `~/.codex-anne`),
      // never fall back to the default `~/.codex/auth.json` — otherwise an unauthenticated
      // secondary instance collides with the primary account.
      const auth = homePath ? join(homePath, "auth.json") : defaultCodexAuth(home, env);
      const id = `codex:${instanceId}`;
      const name = displayName === "codex" ? "Codex" : displayName;
      if (!auth || !existsSync(auth)) {
        if (auth) seen.block(auth, id);
        else seen.ids.add(id);
        excludedIds.add(id);
        continue;
      }
      if (inspectCodexAuth(auth, now) !== "valid") {
        seen.block(auth, id);
        excludedIds.add(id);
        continue;
      }
      if (seen.first(auth, id)) {
        accounts.push({
          kind: "codex",
          provider: "codex",
          id,
          name,
          filePath: auth,
          configDir: dirname(auth),
          sourceKind: "t3",
          t3InstanceId: instanceId,
          credentialKind: "codex_auth_json",
          canonicalId: canonicalPathId("codex", auth),
        });
      }
    }
  }

  for (const [instanceId, cfg] of disabledEntries) {
    const driver = typeof cfg.driver === "string" ? cfg.driver : "";
    const rawHome = cfg?.config?.homePath;
    const homePath = typeof rawHome === "string" && rawHome.trim() ? expandTilde(home, rawHome) : null;
    if (driver === "claudeAgent") {
      const id = `claude:${instanceId}`;
      const cred = join(homePath ?? join(home, ".claude"), ".credentials.json");
      seen.block(cred, id);
      excludedIds.add(id);
    } else if (driver === "antigravity") {
      const id = `ag:${instanceId}`;
      seen.block(join(t3CachesDir(home, env), `${instanceId}.json`), id);
      excludedIds.add(id);
    } else if (driver === "codex") {
      const id = `codex:${instanceId}`;
      const auth = homePath ? join(homePath, "auth.json") : defaultCodexAuth(home, env);
      seen.block(auth, id);
      excludedIds.add(id);
    }
  }
}

function addClaude(home, dir, sourceKind, seen, accounts, excludedIds, now) {
  const cred = join(dir, ".credentials.json");
  if (!existsSync(cred)) return;
  const [id, name] = idAndName(home, dir, "claude", ".claude", "Claude");
  if (inspectClaudeCredentials(cred, now) !== "valid") {
    seen.block(cred, id);
    excludedIds.add(id);
    return;
  }
  if (seen.first(cred, id)) {
    accounts.push({
      kind: "claude",
      provider: "claude",
      id,
      name,
      filePath: cred,
      configDir: dir,
      sourceKind,
      t3InstanceId: null,
      credentialKind: "claude_credentials_json",
      canonicalId: canonicalPathId("claude", cred),
    });
  }
}

function addCodex(home, dir, sourceKind, seen, accounts, excludedIds, now) {
  const auth = join(dir, "auth.json");
  if (!existsSync(auth)) return;
  const [id, name] = idAndName(home, dir, "codex", ".codex", "Codex");
  if (inspectCodexAuth(auth, now) !== "valid") {
    seen.block(auth, id);
    excludedIds.add(id);
    return;
  }
  if (seen.first(auth, id)) {
    accounts.push({
      kind: "codex",
      provider: "codex",
      id,
      name,
      filePath: auth,
      configDir: dir,
      sourceKind,
      t3InstanceId: null,
      credentialKind: "codex_auth_json",
      canonicalId: canonicalPathId("codex", auth),
    });
  }
}

function envIncludeAgy(env = process.env) {
  for (const key of ["DESKCAT_INCLUDE_AGY", "T3_DESKCAT_INCLUDE_AGY"]) {
    const raw = env[key];
    if (typeof raw !== "string") continue;
    const v = raw.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(v)) return true;
    if (["0", "false", "no", "off"].includes(v)) return false;
  }
  return null;
}

function hasRecentAgyCliActivity(home) {
  const cliBrain = join(home, ".gemini", "antigravity-cli", "brain");
  if (!isDir(cliBrain)) return false;
  const cutoffMs = Date.now() - AGY_COEXIST_ACTIVITY_SECS * 1000;
  try {
    for (const ent of readdirSync(cliBrain, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const p = join(cliBrain, ent.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        if (statSync(p).mtimeMs >= cutoffMs) return true;
      } catch {}
    }
  } catch {}
  return false;
}

export function shouldIncludeAgy(accounts, extraDirs = [], home = homedir(), envOverride = envIncludeAgy(), now = Math.floor(Date.now() / 1000)) {
  if (envOverride != null) return envOverride;
  const hasFreshT3Ag = accounts.some(
    (a) => a.kind === "antigravity" && cacheHasFreshLimits(a.cachePath ?? a.filePath, now),
  );
  if (!hasFreshT3Ag) return true;
  if (
    (extraDirs ?? []).some((raw) => {
      const p = expandTilde(home, raw).replace(/\\/g, "/").toLowerCase();
      return p.includes(".gemini/antigravity");
    })
  ) {
    return true;
  }
  return hasRecentAgyCliActivity(home);
}

/**
 * Discovers currently live accounts alongside ids excluded at the source (disabled in T3,
 * logged out, expired, missing/corrupt credentials). Strictly read-only.
 */
export function discoverAccountLifecycle(extraDirs = [], opts = {}) {
  const home = opts.home ?? homedir();
  const env = opts.env ?? process.env;
  const now = typeof opts.now === "number" ? opts.now : Math.floor(Date.now() / 1000);
  const seen = new Seen();
  const accounts = [];
  const excludedIds = new Set();

  // 1. T3 Code instances first, so their display names win (and disabled instances block fallback).
  discoverT3(home, seen, accounts, excludedIds, { now, env });

  // 2. Claude Code profile dirs.
  const claudeDirs = [];
  if (env.CLAUDE_CONFIG_DIR?.trim()) claudeDirs.push(env.CLAUDE_CONFIG_DIR.trim());
  claudeDirs.push(join(home, ".claude"));
  claudeDirs.push(...siblingDirs(home, ".claude"));
  for (const dir of claudeDirs) addClaude(home, dir, "native_cli", seen, accounts, excludedIds, now);

  // 3. Codex homes.
  const codexDirs = [];
  if (env.CODEX_HOME?.trim()) codexDirs.push(env.CODEX_HOME.trim());
  codexDirs.push(join(home, ".config", "codex"));
  codexDirs.push(join(home, ".codex"));
  codexDirs.push(...siblingDirs(home, ".codex"));
  for (const dir of codexDirs) addCodex(home, dir, "native_cli", seen, accounts, excludedIds, now);

  // 4. User extra dirs.
  for (const raw of extraDirs ?? []) {
    if (!raw) continue;
    const dir = expandTilde(home, raw);
    if (!isDir(dir)) continue;
    addClaude(home, dir, "extra_dir", seen, accounts, excludedIds, now);
    addCodex(home, dir, "extra_dir", seen, accounts, excludedIds, now);
  }

  // 5. Standalone official `agy` CLI (native env only, zero token copying).
  const hasT3Ag = accounts.some((a) => a.kind === "antigravity");
  const agyOverride = typeof opts.includeAgy === "boolean" ? opts.includeAgy : envIncludeAgy(env);
  if (shouldIncludeAgy(accounts, extraDirs, home, agyOverride, now)) {
    const exe = findAgy(env, home);
    if (exe && hasAgySignin(home, env)) {
      accounts.push({
        kind: "antigravity_cli",
        provider: "antigravity",
        id: "ag:agy",
        name: hasT3Ag ? "agy CLI" : "Antigravity",
        filePath: `${exe} -p /usage`,
        exe,
        configDir: join(home, ".gemini", "antigravity-cli"),
        sourceKind: "native_cli",
        t3InstanceId: null,
        credentialKind: "agy_cli_probe",
        canonicalId: "antigravity:cli:agy",
      });
    }
  }

  const order = { claude: 0, antigravity: 1, codex: 2 };
  accounts.sort((a, b) => {
    const p = (order[a.provider] ?? 9) - (order[b.provider] ?? 9);
    return p !== 0 ? p : a.name.toLowerCase().localeCompare(b.name.toLowerCase());
  });
  return { accounts, excludedIds };
}

export function discoverAccounts(extraDirs = [], opts = {}) {
  return discoverAccountLifecycle(extraDirs, opts).accounts;
}

export function credStamp(acc) {
  try {
    const st = statSync(acc.filePath);
    return `${Math.floor(st.mtimeMs)}:${st.size}`;
  } catch {
    return null;
  }
}

export function recentActivityTs(acc) {
  // Fast heuristic: check newest log mtime for active vs idle polling interval.
  try {
    if (acc.provider === "antigravity") {
      const brainDirs =
        acc.kind === "antigravity_cli"
          ? [join(acc.configDir, "brain"), join(dirname(acc.configDir), "antigravity", "brain")]
          : [join(acc.configDir, "brain")];
      let latest = 0;
      for (const brainDir of brainDirs) {
        if (!isDir(brainDir)) continue;
        for (const ent of readdirSync(brainDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          const p = join(brainDir, ent.name, ".system_generated", "logs", "transcript.jsonl");
          try {
            const t = Math.floor(statSync(p).mtimeMs / 1000);
            if (t > latest) latest = t;
          } catch {}
        }
      }
      return latest;
    }
    if (acc.provider === "claude") {
      const proj = join(acc.configDir, "projects");
      if (!isDir(proj)) return 0;
      let latest = 0;
      const walk = (dir, depth) => {
        if (depth <= 0) return;
        let ents;
        try {
          ents = readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of ents) {
          const full = join(dir, e.name);
          if (e.isDirectory()) walk(full, depth - 1);
          else if (e.name.endsWith(".jsonl")) {
            try {
              const t = Math.floor(statSync(full).mtimeMs / 1000);
              if (t > latest) latest = t;
            } catch {}
          }
        }
      };
      walk(proj, 3);
      return latest;
    }
  } catch {}
  return 0;
}

export { AGY_COEXIST_ACTIVITY_SECS };
