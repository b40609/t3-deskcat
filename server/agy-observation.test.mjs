import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { antigravityCachedView, historicalAntigravityQuota, observationPath, readAntigravityObservation, saveOfficialAntigravityObservation, statusLineObservation } from "./agy-observation.mjs";
import { clearAgyProfileLogin, profileHomeForAccount } from "./antigravity-cli.mjs";

function runHook(root, id, email, quota) {
  const script = fileURLToPath(new URL("../scripts/agy-quota-statusline.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script], {
    encoding: "utf8",
    env: { ...process.env, DESKCAT_AGY_OBSERVATION_ID: id, DESKCAT_AGY_OBSERVATION_EMAIL: "", DESKCAT_AGY_OBSERVATION_DIR: root },
    input: JSON.stringify({ product: "antigravity", email, quota }),
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("status line only exports official numeric quota for the bound account", async () => {
  const now = new Date("2026-11-30T00:00:00Z");
  const payload = {
    product: "antigravity", email: "account@example.test", cwd: "/some/private/workspace",
    quota: {
      "gemini-5h": { remaining_fraction: 0.28, reset_time: "2026-11-30T02:00:00Z" },
      "3p-weekly": { remaining_fraction: 0 },
      "gemini-weekly": { remaining_amount: 12 },
      "gemini-argon-weekly": { remaining_fraction: 0.1, disabled: true },
    },
  };
  assert.equal(statusLineObservation(payload, "another@example.test", now), null);
  const observation = statusLineObservation(payload, "ACCOUNT@example.test", now);
  assert.deepEqual(Object.keys(observation), ["usageLimits"]);
  assert.equal(observation.usageLimits.windows.length, 2);
  assert.equal(observation.usageLimits.incomplete, true);
  assert.doesNotMatch(JSON.stringify(observation), /example\.test|workspace/);
  const root = await mkdtemp(join(tmpdir(), "deskcat-observation-test-"));
  const file = observationPath(root, "ag:antigravity_sample");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(observation));
  assert.equal(observationPath(root, "ag:../other"), null);
  const afterReset = Math.floor(Date.parse("2026-11-30T03:00:00Z") / 1000);
  assert.equal(readAntigravityObservation(root, "ag:antigravity_sample", "Sample", now.valueOf() / 1000).status, "stale");
  const quota = readAntigravityObservation(root, "ag:antigravity_sample", "Sample", afterReset);
  assert.equal(quota.primaryWindows[0].remainingPercent, 100);
  assert.equal(quota.primaryWindows[0].resetAt, null);
  assert.equal(quota.extraWindows[0].remainingPercent, 0);
  assert.equal(quota.status, "stale");
  assert.equal(historicalAntigravityQuota(quota, "Renamed", afterReset).updatedAt, now.valueOf() / 1000);
});

test("the official hook binds the profile and retains its quota across incomplete and mismatched payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "deskcat-observation-hook-"));
  const id = "ag:test_profile";
  const path = observationPath(root, id);
  function run(email, quota) {
    return runHook(root, id, email, quota);
  }
  run("first@example.test", { "gemini-5h": { remaining_fraction: 0 } });
  const first = JSON.parse(await readFile(path, "utf8"));
  assert.equal(first.usageLimits.windows[0].usedPercent, 100);
  assert.match(run("other@example.test", { "gemini-5h": { remaining_fraction: 1 } }), /帳號不符/);
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), first);
  for (let attempt = 0; attempt < 2; attempt++) {
    run("FIRST@example.test", { "gemini-5h": { reset_time: "2099-01-01T00:00:00Z" } });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { usageLimits: { ...first.usageLimits, incomplete: true } });
  }
  run("first@example.test", { "gemini-5h": { remaining_fraction: 0 } });
  const current = JSON.parse(await readFile(path, "utf8"));
  assert.equal(current.usageLimits.incomplete, undefined);
  assert.doesNotMatch(JSON.stringify(current), /example\.test/);
  const binding = JSON.parse(await readFile(path.replace(/\.json$/, ".binding.json"), "utf8"));
  assert.match(binding.sha256, /^[a-f0-9]{64}$/);
});

test("clearing a profile removes its observation and allows a different Google account to bind", async () => {
  const home = await mkdtemp(join(tmpdir(), "deskcat-observation-clear-"));
  const env = { APPDATA: home, XDG_CONFIG_HOME: home };
  const root = join(home, "t3-deskcat");
  const id = "ag:test_profile";
  const profile = profileHomeForAccount(id, env, home);
  const path = observationPath(root, id);
  const binding = path.replace(/\.json$/, ".binding.json");
  await mkdir(profile, { recursive: true });
  runHook(root, id, "first@example.test", { "gemini-5h": { remaining_fraction: 0.5 } });
  const originalBinding = await readFile(binding, "utf8");
  const otherId = "ag:other_profile";
  runHook(root, otherId, "other@example.test", { "gemini-5h": { remaining_fraction: 1 } });
  const read = (account) => readAntigravityObservation(root, account, "Sample", Date.now() / 1000);
  assert.equal(read(id).effectiveRemaining, 50);

  assert.deepEqual(clearAgyProfileLogin(id, env, home), { cleared: true });
  await assert.rejects(readFile(path), { code: "ENOENT" });
  await assert.rejects(readFile(binding), { code: "ENOENT" });
  await assert.rejects(stat(profile), { code: "ENOENT" });
  assert.equal(read(id), null);
  assert.equal(read(otherId).effectiveRemaining, 100);
  await mkdir(profile, { recursive: true });

  assert.equal(runHook(root, id, "second@example.test", { "gemini-5h": { remaining_fraction: 0.2 } }), "");
  assert.notEqual(await readFile(binding, "utf8"), originalBinding);
  assert.equal(read(id).effectiveRemaining, 20);
  assert.equal(read(id).status, "ok");
});

test("a manually queried quota supersedes older readings and is removed when unlinking the account", async () => {
  const home = await mkdtemp(join(tmpdir(), "deskcat-official-quota-"));
  const env = { APPDATA: home, XDG_CONFIG_HOME: home };
  const config = join(home, "t3-deskcat");
  const id = "ag:test_profile";
  const old = observationPath(config, id);
  const now = Math.floor(Date.now() / 1000);
  await mkdir(dirname(old), { recursive: true });
  await writeFile(old, JSON.stringify({ usageLimits: {
    checkedAt: new Date((now - 600) * 1000).toISOString(),
    windows: [{ id: "gemini-5h", usedPercent: 0 }, { id: "gemini-weekly", usedPercent: 46 }],
  } }));
  saveOfficialAntigravityObservation(config, {
    id, updatedAt: now, status: "ok",
    primaryWindows: [{ id: "gemini-5h", remainingPercent: 0, resetAt: now + 1200 }, { id: "gemini-weekly", remainingPercent: 72 }],
    extraWindows: [{ id: "3p-weekly", remainingPercent: 0 }],
  });
  const result = readAntigravityObservation(config, id, "Sample", now);
  assert.equal(result.quotaSource, "agy_usage");
  assert.equal(result.updatedAt, now);
  assert.deepEqual(result.primaryWindows.map((window) => window.remainingPercent), [0, 72]);
  assert.equal(result.extraWindows[0].remainingPercent, 0);
  clearAgyProfileLogin(id, env, home);
  await assert.rejects(readFile(observationPath(config, id, true)), { code: "ENOENT" });
});

test("successive partial payloads update numeric windows and retain only missing windows", async () => {
  const root = await mkdtemp(join(tmpdir(), "deskcat-observation-partial-"));
  const id = "ag:test_profile";
  const file = observationPath(root, id);
  const read = async () => JSON.parse(await readFile(file, "utf8")).usageLimits;
  const run = (quota) => runHook(root, id, "first@example.test", quota);
  run({
    "gemini-5h": { remaining_fraction: 0.5 },
    "gemini-weekly": { remaining_fraction: 0.8, reset_time: "2099-01-01T00:00:00Z" },
    "3p-5h": { remaining_fraction: 0.5 },
    "3p-weekly": { remaining_fraction: 0.5 },
  });
  let previous = await read();
  const weekly = previous.windows.find(({ id }) => id === "gemini-weekly");
  for (const [remaining, used] of [[0.2, 80], [0, 100]]) {
    // Backdate the previous observation to make checkedAt advancement deterministic.
    const old = "2026-01-01T00:00:00.000Z";
    await writeFile(file, JSON.stringify({ usageLimits: { ...previous, checkedAt: old } }));
    run({
      "gemini-5h": { remaining_fraction: remaining },
      "gemini-weekly": { remaining_amount: 12, reset_time: "2099-02-01T00:00:00Z" },
      "3p-5h": { disabled: true },
    });
    const current = await read();
    assert.deepEqual(current.windows, [{ id: "gemini-5h", usedPercent: used }, weekly]);
    assert.ok(Date.parse(current.checkedAt) > Date.parse(old));
    assert.equal(current.incomplete, true);
    assert.equal(readAntigravityObservation(root, id, "Sample", Date.now() / 1000).status, "stale");
    previous = current;
  }
});

test("cached Antigravity view rolls over passed reset to 100% and marks >24h observations stale", () => {
  const observedAt = Date.parse("2026-12-01T00:00:00Z") / 1000;
  const reset5h = observedAt + 3600;
  const cached = {
    id: "ag:x", provider: "antigravity", name: "X", plan: null, effectiveRemaining: 20,
    primaryWindows: [{ id: "gemini-5h", label: "5h", remainingPercent: 20, resetAt: reset5h }, { id: "gemini-weekly", label: "Wk", remainingPercent: 70, resetAt: observedAt + 5 * 86400 }],
    extraWindows: [], status: "ok", error: null, updatedAt: observedAt, quotaSource: "agy_statusline",
  };
  assert.equal(antigravityCachedView(cached, observedAt + 60), cached, "fresh view untouched");
  const after = antigravityCachedView(cached, reset5h + 60);
  assert.equal(after.status, "ok");
  assert.equal(after.error, null);
  assert.equal(after.updatedAt, observedAt);
  assert.equal(after.quotaSource, "agy_statusline");
  assert.deepEqual(after.primaryWindows.map((w) => [w.remainingPercent, w.resetAt]), [[100, null], [70, observedAt + 5 * 86400]]);
  assert.equal(after.effectiveRemaining, 70);
  const aged = antigravityCachedView({ ...cached, primaryWindows: [cached.primaryWindows[1]] }, observedAt + 2 * 86400);
  assert.equal(aged.status, "stale", "older than a day = history");
  const idle = antigravityCachedView({ ...cached, status: "idle", error: "x" }, reset5h + 60);
  assert.equal(idle.status, "idle", "non-ok statuses are kept");
});
