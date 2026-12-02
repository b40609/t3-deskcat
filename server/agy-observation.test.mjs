import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { historicalAntigravityQuota, observationPath, readAntigravityObservation, statusLineObservation } from "./agy-observation.mjs";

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
  assert.equal(quota.primaryWindows[0].remainingPercent, 28);
  assert.equal(quota.extraWindows[0].remainingPercent, 0);
  assert.equal(quota.status, "stale");
  assert.equal(historicalAntigravityQuota(quota, "Renamed").updatedAt, now.valueOf() / 1000);
});

test("the official hook binds the profile and retains its quota across incomplete and mismatched payloads", async () => {
  const root = await mkdtemp(join(tmpdir(), "deskcat-observation-hook-"));
  const id = "ag:test_profile";
  const path = observationPath(root, id);
  const script = fileURLToPath(new URL("../scripts/agy-quota-statusline.mjs", import.meta.url));
  function run(email, quota) {
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      env: { ...process.env, DESKCAT_AGY_OBSERVATION_ID: id, DESKCAT_AGY_OBSERVATION_EMAIL: "", DESKCAT_AGY_OBSERVATION_DIR: root },
      input: JSON.stringify({ product: "antigravity", email, quota }),
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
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
