import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  forceFileTokenStorage,
  hasAgyFileToken,
  MIN_STANDALONE_VERSION,
  outputLooksSignedOut,
  outputShowsModelTurn,
  parseAgyReport,
  parseQuotaGroups,
  parseSemver,
  versionLt,
} from "./antigravity-cli.mjs";
import { shouldIncludeAgy } from "./discovery.mjs";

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
