import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AG_NO_CACHE_MSG, buildT3CacheQuota, fetchAntigravityQuota, pickT3UsageLimits, readT3CacheUpdatedAt } from "./providers.mjs";

const NOW = Date.parse("2026-12-01T00:00:00Z") / 1000;
const SECRET = "ya29.SECRET-ACCESS-TOKEN-should-never-leak";
const REFRESH = "1//REFRESH-TOKEN-should-never-leak";

const FULL = {
  displayName: "Antigravity Ryan",
  auth: { status: "authenticated", token: { access_token: SECRET, refresh_token: REFRESH }, email: "someone@example.com" },
  usageLimits: {
    checkedAt: "2026-11-30T23:50:00.000Z",
    windows: [
      { id: "3p-5h", label: "Claude & GPT (shared) · 5-hour", kind: "session", usedPercent: 10, windowDurationMins: 300 },
      { id: "gemini-5h", label: "Gemini · 5-hour", kind: "session", usedPercent: 25.4, resetsAt: "2026-12-01T03:00:00.000Z" },
      { id: "3p-weekly", label: "Claude & GPT (shared) · Weekly", usedPercent: 58.95184, resetsAt: "2026-12-03T08:43:31.000Z" },
      { id: "gemini-argon-wtu-weekly", label: "Gemini 4 Argon · Weekly", usedPercent: 0 },
      { id: "gemini-weekly", label: "Gemini · Weekly", usedPercent: 11.468875, resetsAt: "2026-12-05T16:17:21.000Z" },
    ],
    credentialFingerprint: "c3ed4e301e9efb3c",
  },
};

test("parses multi-bucket usageLimits into primary and extra windows", () => {
  const q = buildT3CacheQuota("ag:x", "X", FULL, NOW);
  assert.equal(q.status, "ok");
  assert.equal(q.error, null);
  assert.deepEqual(
    q.primaryWindows.map((w) => [w.id, w.label, w.remainingPercent]),
    [
      ["gemini-5h", "5h", 75],
      ["gemini-weekly", "Wk", 89],
    ],
  );
  assert.deepEqual(
    q.extraWindows.map((w) => [w.label, w.remainingPercent]),
    [
      ["3P 5h", 90],
      ["3P Wk", 41],
      ["Argon Wk", 100],
    ],
  );
  assert.equal(q.effectiveRemaining, 75);
  assert.equal(q.primaryWindows[0].resetAt, Date.parse("2026-12-01T03:00:00Z") / 1000);
  assert.equal(q.updatedAt, Date.parse("2026-11-30T23:50:00Z") / 1000, "updatedAt = checkedAt");
  assert.equal(q.networkHit, undefined);
});

test("auth and other fields are never extracted or leaked", () => {
  const lim = pickT3UsageLimits(FULL);
  assert.deepEqual(Object.keys(lim).sort(), ["checkedAt", "unavailableMsg", "windows"]);
  const out = JSON.stringify(buildT3CacheQuota("ag:x", "X", FULL, NOW));
  for (const needle of [SECRET, REFRESH, "someone@example.com", "credentialFingerprint", "c3ed4e301e9efb3c", "auth"]) {
    assert.equal(out.includes(needle), false, needle);
  }
});

test("missing fields are skipped, not guessed", () => {
  const q = buildT3CacheQuota(
    "ag:x",
    "X",
    {
      usageLimits: {
        checkedAt: "2026-11-30T23:00:00Z",
        windows: [
          { id: "gemini-weekly" }, // no usedPercent
          { usedPercent: 10 }, // no id
          { id: "reported-quota", usedPercent: 50 }, // no window span
          { id: "gemini-5h", usedPercent: 120, resetsAt: "1970-01-01T00:00:00Z" }, // clamp + epoch sentinel
        ],
      },
    },
    NOW,
  );
  assert.equal(q.status, "ok");
  assert.deepEqual(q.primaryWindows.map((w) => [w.label, w.remainingPercent, w.resetAt]), [["5h", 0, null]]);
  assert.equal(q.updatedAt, Date.parse("2026-11-30T23:00:00Z") / 1000, "updatedAt = checkedAt");
});

test("windows without an observation time are not shown as a quota", () => {
  const doc = { usageLimits: { windows: [{ id: "gemini-5h", usedPercent: 40, resetsAt: "2026-12-01T03:00:00Z" }] } };
  for (const lim of [doc.usageLimits, { ...doc.usageLimits, checkedAt: "2026-12-02T00:00:00Z" }]) {
    const q = buildT3CacheQuota("ag:x", "X", { usageLimits: lim }, NOW);
    assert.equal(q.status, "idle");
    assert.deepEqual(q.primaryWindows, []);
  }
});

test("passed reset window rolls over to 100% and clears resetAt without marking account stale", () => {
  const q = buildT3CacheQuota(
    "ag:x",
    "X",
    { usageLimits: { checkedAt: "2026-11-30T20:00:00Z", windows: [
      { id: "gemini-5h", usedPercent: 60, resetsAt: "2026-11-30T22:00:00Z" },
      { id: "gemini-weekly", usedPercent: 90, resetsAt: "2026-12-05T00:00:00Z" },
    ] } },
    NOW,
  );
  assert.equal(q.status, "ok");
  assert.equal(q.error, null);
  assert.equal(q.quotaSource, "t3_cache");
  assert.equal(q.updatedAt, Date.parse("2026-11-30T20:00:00Z") / 1000, "observation time kept");
  assert.deepEqual(
    q.primaryWindows.map((w) => [w.label, w.remainingPercent, w.resetAt]),
    [["5h", 100, null], ["Wk", 10, Date.parse("2026-12-05T00:00:00Z") / 1000]],
  );
  assert.equal(q.effectiveRemaining, 10);
});

test("empty / unavailable / missing cache is idle, never 0% or 100%", () => {
  const cases = [
    [null, AG_NO_CACHE_MSG],
    [{ displayName: "x" }, AG_NO_CACHE_MSG],
    [{ usageLimits: { windows: [] } }, AG_NO_CACHE_MSG],
    [
      { usageLimits: { windows: [], unavailable: { reason: "unsupported", message: "Sign in with Google to see Antigravity limits." } } },
      `${AG_NO_CACHE_MSG}：Sign in with Google to see Antigravity limits.`,
    ],
  ];
  for (const [doc, msg] of cases) {
    const q = buildT3CacheQuota("ag:x", "X", doc, NOW);
    assert.equal(q.status, "idle");
    assert.equal(q.error, msg);
    assert.deepEqual(q.primaryWindows, []);
    assert.deepEqual(q.extraWindows, []);
  }
});

test("fetchAntigravityQuota reads the cache file only, with no network", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-t3cache-"));
  try {
    const cachePath = join(dir, "antigravity_x.json");
    const later = new Date(Date.now() + 3 * 3600 * 1000).toISOString(); // fixture resets must lie ahead of the real clock
    const freshDoc = { ...FULL, usageLimits: { ...FULL.usageLimits, checkedAt: new Date().toISOString(),
      windows: FULL.usageLimits.windows.map((w) => (w.resetsAt ? { ...w, resetsAt: later } : w)) } };
    writeFileSync(cachePath, JSON.stringify(freshDoc));
    const out = await fetchAntigravityQuota({ id: "ag:x", name: "X", cachePath });
    assert.equal(out.networkHit, false);
    assert.equal(out.quota.status, "ok");
    assert.equal(JSON.stringify(out).includes(SECRET), false);

    const missing = await fetchAntigravityQuota({ id: "ag:y", name: "Y", cachePath: join(dir, "nope.json") });
    assert.equal(missing.quota.status, "idle");
    assert.equal(missing.networkHit, false);

    writeFileSync(cachePath, '{"usageLimits":{"windows":[{"id":"gem');
    const truncated = await fetchAntigravityQuota({ id: "ag:x", name: "X", cachePath });
    assert.equal(truncated.quota.status, "idle");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cached limits older than a day stay history (stale) with their source time", () => {
  const doc = { usageLimits: { checkedAt: "2026-11-23T01:31:50Z", windows: [{ id: "gemini-weekly", usedPercent: 11.5, resetsAt: "2026-12-05T16:17:21Z" }] } };
  const q = buildT3CacheQuota("ag:old", "Old", doc, Date.parse("2026-12-01T00:00:00Z") / 1000);
  assert.equal(q.status, "stale");
  assert.equal(q.updatedAt, Date.parse("2026-11-23T01:31:50Z") / 1000);
  assert.deepEqual(q.primaryWindows.map((w) => [w.remainingPercent, w.resetAt]), [[89, Date.parse("2026-12-05T16:17:21Z") / 1000]]);
});

test("readT3CacheUpdatedAt reads live checkedAt for valid T3 cache and returns 0 when missing/empty/future", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-t3-ts-"));
  try {
    const validPath = join(dir, "valid.json");
    writeFileSync(validPath, JSON.stringify(FULL));
    assert.equal(readT3CacheUpdatedAt(validPath, NOW), Date.parse("2026-11-30T23:50:00.000Z") / 1000);

    const emptyPath = join(dir, "empty.json");
    writeFileSync(emptyPath, JSON.stringify({ usageLimits: { checkedAt: "2026-11-30T23:50:00Z", windows: [] } }));
    assert.equal(readT3CacheUpdatedAt(emptyPath, NOW), 0);

    const futurePath = join(dir, "future.json");
    writeFileSync(futurePath, JSON.stringify({ usageLimits: { checkedAt: "2026-12-01T01:00:00Z", windows: [{ id: "gemini-5h", usedPercent: 10 }] } }));
    assert.equal(readT3CacheUpdatedAt(futurePath, NOW), 0);

    assert.equal(readT3CacheUpdatedAt(join(dir, "missing.json"), NOW), 0);
    assert.equal(readT3CacheUpdatedAt(null, NOW), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
