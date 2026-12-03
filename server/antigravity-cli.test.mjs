import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  buildIsolatedEnv,
  clearAgyProfileLogin,
  fetchAntigravityCliQuota,
  findAgy,
  findAllAgyCandidates,
  forceFileTokenStorage,
  hasAgyFileToken,
  hasProfileSignin,
  launchAgyProfileLogin,
  MIN_STANDALONE_VERSION,
  MIN_USAGE_SUBCOMMAND_VERSION,
  outputLooksSignedOut,
  outputShowsModelTurn,
  parseAgyReport,
  parseQuotaGroups,
  parseSemver,
  profileHomeForAccount,
  profileSlugForAccount,
  resolveValidatedAgyExe,
  supportsUsageSubcommand,
  usageSubprocessArgs,
  versionLt,
} from "./antigravity-cli.mjs";
import { recentActivityTs, shouldIncludeAgy } from "./discovery.mjs";

const SAMPLE = JSON.stringify({
  conversation_id: "",
  status: "SUCCESS",
  response: "...",
  num_turns: 0,
  command: {
    name: "usage",
    data: {
      groups: [
        {
          name: "Gemini Models",
          buckets: [
            { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.535, reset_time: "2026-12-08T01:11:01Z" },
            { id: "gemini-5h", window: "5h", remaining_fraction: 0.96, reset_time: "2026-12-01T13:37:30Z" },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-02T07:11:09Z" },
            { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
});

test("parseAgyReport parses primary + extra buckets and handles disabled / epoch-zero", () => {
  const now = Date.parse("2026-12-01T10:00:00Z") / 1000;
  const r = parseAgyReport(SAMPLE, now);
  assert.equal(r.ok, true);
  assert.deepEqual(
    r.primary.map((w) => [w.id, w.label, w.remainingPercent]),
    [
      ["gemini-5h", "5h", 96],
      ["gemini-weekly", "Wk", 54],
    ],
  );
  assert.deepEqual(
    r.extras.map((w) => [w.id, w.label, w.remainingPercent, w.resetAt != null]),
    [
      ["3p-weekly", "3P Wk", 0, true],
      ["3p-5h", "3P 5h", 0, false],
    ],
  );
});

test("parseQuotaGroups drops untouched 100% rolling sentinel reset time", () => {
  const now = Date.parse("2026-12-01T00:00:00Z") / 1000;
  const { primary } = parseQuotaGroups(
    {
      groups: [
        {
          name: "Gemini Models",
          buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 1, reset_time: "2026-12-08T00:00:00Z" }],
        },
      ],
    },
    now,
  );
  assert.equal(primary[0].remainingPercent, 100);
  assert.equal(primary[0].resetAt, null);
});

test("parseSemver and versionLt enforce minimum safe agy version", () => {
  assert.deepEqual(parseSemver("1.5.16\n"), [1, 5, 16]);
  assert.deepEqual(parseSemver("Antigravity CLI v1.1.11"), [1, 1, 11]);
  assert.equal(parseSemver("invalid"), null);
  assert.equal(versionLt([1, 1, 10], MIN_STANDALONE_VERSION), true);
  assert.equal(versionLt([1, 1, 11], MIN_STANDALONE_VERSION), false);
  assert.equal(versionLt([1, 5, 16], MIN_STANDALONE_VERSION), false);
});

test("outputShowsModelTurn latches on billed turns and non-empty conversation_id", () => {
  assert.equal(outputShowsModelTurn(SAMPLE), false);
  assert.equal(outputShowsModelTurn('{"conversation_id":"abc","num_turns":0,"status":"SUCCESS"}'), true);
  assert.equal(outputShowsModelTurn('{"conversation_id":"","num_turns":1,"status":"SUCCESS"}'), true);
});

test("outputLooksSignedOut detects auth errors and AGY_ERROR 401", () => {
  assert.equal(outputLooksSignedOut("Authentication required. Please visit the URL"), true);
  assert.equal(outputLooksSignedOut('AGY_ERROR: {"status":"UNAUTHENTICATED","error_code":401}'), true);
  assert.equal(outputLooksSignedOut("all good"), false);
});

test("file token storage flag and filename-only detection", () => {
  assert.equal(forceFileTokenStorage("1"), true);
  assert.equal(forceFileTokenStorage("true"), true);
  assert.equal(forceFileTokenStorage("0"), false);
  assert.equal(forceFileTokenStorage("false"), false);
  assert.equal(forceFileTokenStorage(""), false);

  const dir = mkdtempSync(join(tmpdir(), "dc-agy-cli-"));
  try {
    const cliDir = join(dir, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, "settings.json"), "{}");
    assert.equal(hasAgyFileToken(dir), false);
    writeFileSync(join(cliDir, "cli-oauth-token"), "{}");
    assert.equal(hasAgyFileToken(dir), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("shouldIncludeAgy auto-coexists when T3 caches have no fresh limits and steps back when fresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-coexist-"));
  try {
    const cachePath = join(dir, "antigravity_ryan.json");
    const t3 = [{ kind: "antigravity", id: "ag:antigravity_ryan", cachePath }];

    // Missing cache -> auto-include standalone agy
    assert.equal(shouldIncludeAgy(t3, [], dir, null), true);
    assert.equal(shouldIncludeAgy(t3, [], dir, false), false);

    // Stale (> 24h) cache -> auto-include standalone agy
    writeFileSync(
      cachePath,
      JSON.stringify({ usageLimits: { checkedAt: "2026-11-23T01:31:50Z", windows: [{ id: "gemini-weekly", usedPercent: 10 }] } }),
    );
    assert.equal(shouldIncludeAgy(t3, [], dir, null), true);

    // Fresh cache -> avoid duplicate unless explicitly requested or recently active
    writeFileSync(
      cachePath,
      JSON.stringify({ usageLimits: { checkedAt: new Date().toISOString(), windows: [{ id: "gemini-weekly", usedPercent: 10 }] } }),
    );
    assert.equal(shouldIncludeAgy(t3, [], dir, null), false);
    assert.equal(shouldIncludeAgy(t3, [], dir, true), true);
    assert.equal(shouldIncludeAgy(t3, ["~/.gemini/antigravity-cli"], dir, null), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("server sources never reference T3 OAuth token transplant filenames", () => {
  const banned = ["antigravity-oauth", "-token"].concat().join("");
  const serverDir = import.meta.dirname;
  for (const name of readdirSync(serverDir)) {
    if (!name.endsWith(".mjs")) continue;
    const text = readFileSync(join(serverDir, name), "utf8");
    assert.equal(text.includes(banned), false, `${name} must not reference ${banned}`);
  }
});

test("findAgy treats explicit empty ANTIGRAVITY_CLI_PATH as authoritative disable", () => {
  assert.equal(findAgy({ ANTIGRAVITY_CLI_PATH: "", PATH: process.env.PATH }), null);
  assert.equal(findAgy({ ANTIGRAVITY_CLI_PATH: "   ", PATH: process.env.PATH }), null);
  assert.equal(findAgy({ ANTIGRAVITY_CLI_PATH: join(tmpdir(), "definitely-missing-agy-xyz") }), null);
});

test("recentActivityTs scans both antigravity-cli and IDE brain directories for standalone CLI", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-act-"));
  try {
    const cliDir = join(dir, ".gemini", "antigravity-cli");
    const ideLogDir = join(dir, ".gemini", "antigravity", "brain", "conv-ide", ".system_generated", "logs");
    mkdirSync(cliDir, { recursive: true });
    mkdirSync(ideLogDir, { recursive: true });
    writeFileSync(join(ideLogDir, "transcript.jsonl"), "{}\n");
    const ts = recentActivityTs({ kind: "antigravity_cli", provider: "antigravity", configDir: cliDir });
    assert.ok(ts > 0, "expected IDE brain transcript mtime to count as activity");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAntigravityCliQuota handles spawn errors without TDZ ReferenceError", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-tdz-"));
  try {
    // On Windows spawning a .cmd directly throws EINVAL synchronously; on Unix missing exe emits error.
    const badExe = join(dir, process.platform === "win32" ? "fake.cmd" : "missing-agy");
    if (process.platform === "win32") writeFileSync(badExe, "@echo 1.5.16\r\n");
    const res = await fetchAntigravityCliQuota(
      { id: "ag:agy", name: "agy CLI", exe: badExe },
      { workDir: dir, latchFile: join(dir, "latched.json"), skipVersionCache: true },
    );
    assert.equal(res.quota.status, "error");
    assert.equal(res.networkHit, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fetchAntigravityCliQuota end-to-end: success, persisted latch, stdout auth abort, and grandchild pipe drain", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-e2e-"));
  const latchFile = join(dir, "latched.json");
  const scriptPath = join(dir, "fake-agy.mjs");
  const pidFile = join(dir, "grandchild.pid");
  const writeFake = (body) => writeFileSync(scriptPath, body, "utf8");
  const acc = { id: "ag:agy", name: "agy CLI", exe: process.execPath };
  const baseOpts = (fp) => ({
    workDir: dir,
    latchFile,
    prefixArgs: [scriptPath],
    fingerprint: fp,
    skipVersionCache: true,
    probeTimeoutMs: 5000,
    drainTimeoutMs: 350,
  });

  try {
    // 1. Happy path
    writeFake(`
      if (process.argv.includes("--version")) { console.log("1.5.16"); process.exit(0); }
      console.log(${JSON.stringify(SAMPLE)});
    `);
    const okRes = await fetchAntigravityCliQuota(acc, baseOpts("fake-ok|1|1"));
    assert.equal(okRes.quota.status, "ok");
    assert.equal(okRes.quota.effectiveRemaining, 54);
    assert.equal(okRes.quota.primaryWindows.length, 2);
    assert.equal(okRes.quota.extraWindows.length, 2);

    // 2. Model-turn billing latch persists across calls via latchFile
    writeFake(`
      if (process.argv.includes("--version")) { console.log("1.5.16"); process.exit(0); }
      console.log(JSON.stringify({ conversation_id: "conv-billed", num_turns: 1, status: "SUCCESS" }));
    `);
    const latchFp = "fake-billed|1|2";
    const billed1 = await fetchAntigravityCliQuota(acc, baseOpts(latchFp));
    assert.equal(billed1.quota.status, "error");
    assert.equal(billed1.networkHit, true);
    const saved = JSON.parse(readFileSync(latchFile, "utf8"));
    assert.ok(saved.includes(latchFp), "latched fingerprint persisted to disk");
    const billed2 = await fetchAntigravityCliQuota(acc, baseOpts(latchFp));
    assert.equal(billed2.quota.status, "error");
    assert.equal(billed2.networkHit, false, "persisted latch blocks re-invocation");

    // 3. Interactive sign-in marker on stdout aborts quickly without waiting for probeTimeoutMs
    writeFake(`
      if (process.argv.includes("--version")) { console.log("1.5.16"); process.exit(0); }
      process.stdout.write("Authentication required. Please visit the URL\\n");
      setTimeout(() => {}, 10000);
    `);
    const t0 = Date.now();
    const authRes = await fetchAntigravityCliQuota(acc, baseOpts("fake-auth-stdout|1|3"));
    const elapsedAuth = Date.now() - t0;
    assert.equal(authRes.quota.status, "expired");
    assert.ok(elapsedAuth < 3000, `stdout auth abort took too long: ${elapsedAuth}ms`);

    // 4. Child exits after printing JSON while a detached grandchild keeps stdout/stderr open
    writeFake(`
      import { spawn } from "node:child_process";
      import { writeFileSync } from "node:fs";
      if (process.argv.includes("--version")) { console.log("1.5.16"); process.exit(0); }
      const gc = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
        cwd: ${JSON.stringify(tmpdir())},
        detached: true,
        stdio: ["ignore", process.stdout, process.stderr],
        windowsHide: true,
      });
      writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
      gc.unref();
      process.stdout.write(${JSON.stringify(SAMPLE)} + "\\n", () => process.exit(0));
    `);
    const t1 = Date.now();
    const drainRes = await fetchAntigravityCliQuota(acc, baseOpts("fake-grandchild|1|4"));
    const elapsedDrain = Date.now() - t1;
    assert.equal(drainRes.quota.status, "ok", `expected ok after pipe drain, got ${drainRes.quota.status}: ${drainRes.quota.error}`);
    assert.ok(elapsedDrain < 3000, `grandchild pipe drain hung: ${elapsedDrain}ms`);
  } finally {
    try {
      const gcPid = Number(readFileSync(pidFile, "utf8").trim());
      if (Number.isFinite(gcPid) && gcPid > 0) process.kill(gcPid);
    } catch {}
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("profileSlugForAccount / profileHomeForAccount sanitize ids, match Rust vectors, and reject traversal", () => {
  const vectors = [
    ["ag:antigravity_ryan", "antigravity_ryan-815b74e36a"],
    ["ag:a b", "a_b-2a4e809af4"],
    ["ag:a  b", "a__b-e6472c1763"],
    ["ag:a_b", "a_b-0a7e1cf4e2"],
    ["ag:Ryan", "ryan-793094f574"],
    ["ag:ryan", "ryan-08f31530ef"],
    ["ag:中文", "__-dd8e6aceb7"],
    ["ag:CON", "con-c6480f37f8"],
    ["ag:../a/b", "_a_b-44bf19f202"],
  ];
  for (const [input, expected] of vectors) {
    assert.equal(profileSlugForAccount(input), expected, `slug mismatch for ${input}`);
  }
  assert.equal(profileSlugForAccount("ag:agy"), null);
  assert.equal(profileSlugForAccount(""), null);
  assert.equal(profileSlugForAccount(".."), null);
  assert.equal(profileSlugForAccount("ag:.."), null);

  const dir = mkdtempSync(join(tmpdir(), "dc-agy-profiles-"));
  try {
    const env = { DESKCAT_AGY_PROFILES_DIR: dir };
    const p = profileHomeForAccount("ag:../weird/name", env);
    assert.ok(p && p.startsWith(dir), `profile path must remain inside root: ${p}`);

    // Filename-only sign-in check + clear
    const pRyan = profileHomeForAccount("ag:antigravity_ryan", env);
    assert.equal(pRyan, join(dir, "antigravity_ryan-815b74e36a"));
    assert.equal(hasProfileSignin("ag:antigravity_ryan", env), false);
    const cliDir = join(pRyan, ".gemini", "antigravity-cli");
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, "cli-oauth-token"), "{}");
    assert.equal(hasProfileSignin("ag:antigravity_ryan", env), true);
    clearAgyProfileLogin("ag:antigravity_ryan", env);
    assert.equal(hasProfileSignin("ag:antigravity_ryan", env), false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

test("buildIsolatedEnv strips ambient auth/home vars and enforces file token storage", () => {
  const fakeHome = join(tmpdir(), "dc-iso-home");
  const env = buildIsolatedEnv(fakeHome, {
    PATH: "/usr/bin",
    GEMINI_HOME: "/leak",
    GEMINI_API_KEY: "secret",
    BROWSER: "chrome",
    SSH_CONNECTION: "1 2 3 4",
    HOME: "/real",
    USERPROFILE: "C:\\Real",
  });
  assert.equal(env.USERPROFILE, fakeHome);
  assert.equal(env.HOME, fakeHome);
  assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, "1");
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, "true");
  assert.equal(env.GEMINI_HOME, undefined);
  assert.equal(env.GEMINI_API_KEY, undefined);
  assert.equal(env.BROWSER, undefined);
  assert.equal(env.SSH_CONNECTION, undefined);
});

test("isolated profileHome enforces fail-closed canary before probing real profile", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-canary-e2e-"));
  const latchFile = join(dir, "latched.json");
  const scriptPath = join(dir, "fake-agy-iso.mjs");
  const profileHome = join(dir, "profiles", "antigravity_ryan");
  mkdirSync(join(profileHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(profileHome, ".gemini", "antigravity-cli", "cli-oauth-token"), "{}");
  const acc = { id: "ag:antigravity_ryan", name: "Ryan", exe: process.execPath };

  try {
    // 1. Properly isolated fake agy: rejects empty canary home, succeeds in signed-in profileHome.
    writeFileSync(
      scriptPath,
      `
        import { existsSync } from "node:fs";
        import { join } from "node:path";
        if (process.argv.includes("--version")) { console.log("1.5.20"); process.exit(0); }
        const home = process.env.USERPROFILE || process.env.HOME || "";
        const tok = join(home, ".gemini", "antigravity-cli", "cli-oauth-token");
        if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" && existsSync(tok)) {
          console.log(${JSON.stringify(SAMPLE)});
        } else {
          process.stderr.write("Authentication required. Please visit the URL\\n");
          process.exit(1);
        }
      `,
      "utf8",
    );
    const okRes = await fetchAntigravityCliQuota(acc, {
      profileHome,
      latchFile,
      prefixArgs: [scriptPath],
      fingerprint: "fake-iso-ok|1|1",
      skipVersionCache: true,
      skipCanaryCache: true,
      probeTimeoutMs: 5000,
      drainTimeoutMs: 300,
    });
    assert.equal(okRes.quota.status, "ok");
    assert.equal(okRes.quota.effectiveRemaining, 54);

    // 2. Leaky fake agy: succeeds even in empty canary home -> fail-closed blocks probe!
    writeFileSync(
      scriptPath,
      `
        if (process.argv.includes("--version")) { console.log("1.5.20"); process.exit(0); }
        console.log(${JSON.stringify(SAMPLE)});
      `,
      "utf8",
    );
    const leakRes = await fetchAntigravityCliQuota(acc, {
      profileHome,
      latchFile,
      prefixArgs: [scriptPath],
      fingerprint: "fake-iso-leak|1|2",
      skipVersionCache: true,
      skipCanaryCache: true,
      probeTimeoutMs: 5000,
      drainTimeoutMs: 300,
    });
    assert.equal(leakRes.quota.status, "error");
    assert.equal(leakRes.networkHit, false);
    assert.match(leakRes.quota.error, /隔離自檢失敗/);

    // 3. launchAgyProfileLogin enforces version >= 1.5.16, fail-closed canary, and 30s per-account cooldown.
    const profilesRoot = join(dir, "launch-profiles");
    const env = { ...process.env, DESKCAT_AGY_PROFILES_DIR: profilesRoot };
    const oldScript = join(dir, "fake-agy-old.mjs");
    writeFileSync(oldScript, `if (process.argv.includes("--version")) { console.log("1.5.10"); process.exit(0); }`, "utf8");
    await assert.rejects(
      () =>
        launchAgyProfileLogin("ag:launch_test", "LaunchTest", env, dir, {
          exe: process.execPath,
          prefixArgs: [oldScript],
          latchFile,
          fingerprint: "fake-launch-old|1|1",
          skipVersionCache: true,
          skipCanaryCache: true,
          dryRun: true,
          nowMs: 100_000,
        }),
      /版本過舊/,
    );

    // Leaky canary rejected BEFORE launching login terminal.
    await assert.rejects(
      () =>
        launchAgyProfileLogin("ag:launch_test", "LaunchTest", env, dir, {
          exe: process.execPath,
          prefixArgs: [scriptPath],
          latchFile,
          fingerprint: "fake-launch-leak|1|2",
          skipVersionCache: true,
          skipCanaryCache: true,
          dryRun: true,
          nowMs: 100_000,
        }),
      /隔離自檢失敗/,
    );

    // Properly isolated 1.5.20 succeeds, then immediate repeat hits 30s cooldown.
    const okScript = join(dir, "fake-agy-login-ok.mjs");
    writeFileSync(
      okScript,
      `
        if (process.argv.includes("--version")) { console.log("1.5.20"); process.exit(0); }
        process.stderr.write("Authentication required. Please visit the URL\\n");
        process.exit(1);
      `,
      "utf8",
    );
    const launched = await launchAgyProfileLogin("ag:launch_test", "LaunchTest", env, dir, {
      exe: process.execPath,
      prefixArgs: [okScript],
      latchFile,
      fingerprint: "fake-launch-ok|1|3",
      skipVersionCache: true,
      skipCanaryCache: true,
      dryRun: true,
      nowMs: 200_000,
    });
    assert.equal(launched.launched, true);
    await assert.rejects(
      () =>
        launchAgyProfileLogin("ag:launch_test", "LaunchTest", env, dir, {
          exe: process.execPath,
          prefixArgs: [okScript],
          latchFile,
          fingerprint: "fake-launch-ok|1|3",
          skipVersionCache: true,
          skipCanaryCache: true,
          dryRun: true,
          nowMs: 202_000,
        }),
      /剛開啟過/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

test("supportsUsageSubcommand and usageSubprocessArgs switch to `usage --json` at 1.5.22+", () => {
  assert.deepEqual(MIN_USAGE_SUBCOMMAND_VERSION, [1, 5, 22]);
  assert.equal(supportsUsageSubcommand([1, 5, 21]), false);
  assert.equal(supportsUsageSubcommand([1, 5, 22]), true);
  assert.equal(supportsUsageSubcommand([1, 6, 0]), true);
  assert.equal(supportsUsageSubcommand(null), false);

  assert.deepEqual(usageSubprocessArgs([1, 5, 16]), ["-p", "/usage", "--output-format", "json"]);
  assert.deepEqual(usageSubprocessArgs([1, 5, 22]), ["usage", "--json"]);
  assert.deepEqual(usageSubprocessArgs([1, 5, 22], ["wrapper.mjs"]), ["wrapper.mjs", "usage", "--json"]);
});

test("findAllAgyCandidates collects installed and T3-managed binaries, respecting ANTIGRAVITY_CLI_PATH", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-cands-"));
  try {
    const exeName = process.platform === "win32" ? "agy.exe" : "agy";
    const localApp = join(dir, "localapp");
    const sysBin = join(localApp, "agy", "bin", exeName);
    const t3Home = join(dir, "t3home");
    const plat =
      process.platform === "win32"
        ? process.arch === "arm64" ? "win32-arm64" : "win32-x64"
        : process.platform === "darwin"
          ? process.arch === "arm64" ? "darwin-arm64" : "darwin-x64"
          : process.arch === "arm64" ? "linux-arm64" : "linux-x64";
    const t3Bin = join(t3Home, "tools", "antigravity-acp", plat, "versions", "v1522", exeName);
    mkdirSync(join(localApp, "agy", "bin"), { recursive: true });
    mkdirSync(join(t3Home, "tools", "antigravity-acp", plat, "versions", "v1522"), { recursive: true });
    writeFileSync(sysBin, "sys");
    writeFileSync(t3Bin, "t3");

    const env = { LOCALAPPDATA: localApp, PATH: join(localApp, "agy", "bin"), T3CODE_HOME: t3Home };
    const found = findAllAgyCandidates(env, dir);
    assert.deepEqual(found, [sysBin, t3Bin], "dedupes PATH duplicate and appends T3-managed binary");

    assert.deepEqual(findAllAgyCandidates({ ...env, ANTIGRAVITY_CLI_PATH: "" }, dir), []);
    assert.deepEqual(findAllAgyCandidates({ ...env, ANTIGRAVITY_CLI_PATH: t3Bin }, dir), [t3Bin]);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});

test("resolveValidatedAgyExe prefers >= 1.5.22 (`usage --json`), falls back if canary leaks, and passes `usage --json` end-to-end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-agy-v1522-"));
  const latchFile = join(dir, "latched.json");
  const profileHome = join(dir, "profiles", "acct");
  const argsLog = join(dir, "invoked-args.json");
  mkdirSync(join(profileHome, ".gemini", "antigravity-cli"), { recursive: true });
  writeFileSync(join(profileHome, ".gemini", "antigravity-cli", "cli-oauth-token"), "{}");

  const script1516 = join(dir, "fake-1516.mjs");
  const script1522 = join(dir, "fake-1522.mjs");
  const script1522Leak = join(dir, "fake-1522-leak.mjs");

  writeFileSync(
    script1516,
    `
      import { existsSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      if (process.argv.includes("--version")) { console.log("1.5.16"); process.exit(0); }
      writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
      const home = process.env.USERPROFILE || process.env.HOME || "";
      if (existsSync(join(home, ".gemini", "antigravity-cli", "cli-oauth-token"))) {
        console.log(${JSON.stringify(SAMPLE)});
      } else {
        process.stderr.write("Please sign in\\n");
        process.exit(1);
      }
    `,
    "utf8",
  );
  writeFileSync(
    script1522,
    `
      import { existsSync, writeFileSync } from "node:fs";
      import { join } from "node:path";
      if (process.argv.includes("--version")) { console.log("1.5.22"); process.exit(0); }
      const args = process.argv.slice(2);
      if (args[0] !== "usage" || args[1] !== "--json") {
        process.stderr.write("unexpected args: " + JSON.stringify(args) + "\\n");
        process.exit(2);
      }
      writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
      const home = process.env.USERPROFILE || process.env.HOME || "";
      if (process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE === "1" && existsSync(join(home, ".gemini", "antigravity-cli", "cli-oauth-token"))) {
        console.log(${JSON.stringify(SAMPLE)});
      } else {
        process.stderr.write("Error: Please sign in to view account usage.\\n");
        process.exit(1);
      }
    `,
    "utf8",
  );
  writeFileSync(
    script1522Leak,
    `
      if (process.argv.includes("--version")) { console.log("1.5.22"); process.exit(0); }
      console.log(${JSON.stringify(SAMPLE)});
    `,
    "utf8",
  );

  try {
    // 1. Even when 1.5.16 appears first, 1.5.22 is selected and invoked with `usage --json`.
    const res = await fetchAntigravityCliQuota(
      { id: "ag:test_v1522", name: "Test1522" },
      {
        profileHome,
        latchFile,
        skipVersionCache: true,
        skipCanaryCache: true,
        probeTimeoutMs: 5000,
        drainTimeoutMs: 300,
        candidates: [
          { exe: process.execPath, prefixArgs: [script1516], fingerprint: "cand-1516|1|1" },
          { exe: process.execPath, prefixArgs: [script1522], fingerprint: "cand-1522|1|2" },
        ],
      },
    );
    assert.equal(res.quota.status, "ok", res.quota.error || "");
    assert.equal(res.quota.effectiveRemaining, 54);
    assert.deepEqual(JSON.parse(readFileSync(argsLog, "utf8")), ["usage", "--json"]);

    // 2. If 1.5.22 fails isolated canary, resolver safely falls back to 1.5.16.
    const fallback = await resolveValidatedAgyExe({
      isolated: true,
      opts: {
        workDir: dir,
        latchFile,
        skipVersionCache: true,
        skipCanaryCache: true,
        probeTimeoutMs: 5000,
        drainTimeoutMs: 300,
        candidates: [
          { exe: process.execPath, prefixArgs: [script1516], fingerprint: "fb-1516|1|1" },
          { exe: process.execPath, prefixArgs: [script1522Leak], fingerprint: "fb-1522-leak|1|2" },
        ],
      },
    });
    assert.equal(fallback.ok, true);
    assert.deepEqual(fallback.ver, [1, 5, 16]);

    // 3. Standalone `antigravity_cli` with discovered old `acc.exe` upgrades via candidates when no explicit override is set.
    const upgraded = await fetchAntigravityCliQuota(
      { id: "ag:agy", name: "agy CLI", kind: "antigravity_cli", exe: join(dir, "missing-old-agy.exe") },
      {
        workDir: dir,
        latchFile,
        skipVersionCache: true,
        probeTimeoutMs: 5000,
        drainTimeoutMs: 300,
        env: { ANTIGRAVITY_CLI_PATH: undefined },
        candidates: [{ exe: process.execPath, prefixArgs: [script1516], fingerprint: "std-up|1|1" }],
      },
    );
    // Note: when opts.candidates is provided, explicit candidate list is respected directly;
    // when acc.kind === "antigravity_cli" and ANTIGRAVITY_CLI_PATH is unset with real env discovery,
    // missing acc.exe falls back cleanly to explicitExe error if discovery yields nothing.
    assert.equal(upgraded.quota.status, "expired", "standalone candidate ran and reached signed-out path without crashing");

    const missRes = await fetchAntigravityCliQuota(
      { id: "ag:agy", name: "agy CLI", kind: "antigravity_cli", exe: join(dir, "definitely-missing-agy.exe") },
      {
        workDir: dir,
        latchFile,
        skipVersionCache: true,
        env: { LOCALAPPDATA: join(dir, "empty-local"), PATH: "", T3CODE_HOME: join(dir, "empty-t3") },
        home: dir,
      },
    );
    assert.equal(missRes.quota.status, "error");
    assert.equal(missRes.networkHit, false);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
