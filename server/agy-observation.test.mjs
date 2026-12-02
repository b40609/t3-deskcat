import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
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
  assert.doesNotMatch(JSON.stringify(observation), /example\.test|workspace/);
  const root = await mkdtemp(join(tmpdir(), "deskcat-observation-test-"));
  const file = observationPath(root, "ag:antigravity_sample");
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify(observation));
  assert.equal(observationPath(root, "ag:../other"), null);
  const afterReset = Math.floor(Date.parse("2026-11-30T03:00:00Z") / 1000);
  const quota = readAntigravityObservation(root, "ag:antigravity_sample", "Sample", afterReset);
  assert.equal(quota.primaryWindows[0].remainingPercent, 28);
  assert.equal(quota.extraWindows[0].remainingPercent, 0);
  assert.equal(quota.status, "stale");
  assert.equal(historicalAntigravityQuota(quota, "Renamed").updatedAt, now.valueOf() / 1000);
});
