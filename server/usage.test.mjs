import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { UsageLedger } from "./usage.mjs";

test("computeSnapshot tracks 5h, today, and 7d rolling local usage for Antigravity transcripts", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-usage-"));
  try {
    const brainDir = join(dir, "brain");
    const logDir = join(brainDir, "conv-1", ".system_generated", "logs");
    mkdirSync(logDir, { recursive: true });

    const nowSec = Math.floor(Date.now() / 1000);
    const ts1h = new Date((nowSec - 3600) * 1000).toISOString();
    const ts3d = new Date((nowSec - 3 * 86400) * 1000).toISOString();
    const lines = [
      JSON.stringify({ created_at: ts1h, model: "gemini-4-neon-xhigh", input_tokens: 1000, output_tokens: 200, cache_read_tokens: 4000 }),
      JSON.stringify({ created_at: ts3d, model: "gemini-4-neon-xhigh", input_tokens: 10000, output_tokens: 500, cache_read_tokens: 0 }),
    ];
    writeFileSync(join(logDir, "transcript.jsonl"), `${lines.join("\n")}\n`);

    const ledger = new UsageLedger(join(dir, "usage-ledger.json"));
    const { today, summary } = ledger.computeSnapshot(
      [{ kind: "antigravity", accountId: "ag:ryan", brainDirs: [brainDir] }],
      nowSec,
    );

    const s = summary["ag:ryan"];
    assert.ok(s, "summary present");
    assert.equal(s.tokens5h, 5200);
    assert.equal(s.requests5h, 1);
    assert.equal(s.tokensWeek, 15700);
    assert.equal(s.requestsWeek, 2);
    assert.ok(s.costWeekUsd > 0);
    assert.ok(s.lastActiveAt >= nowSec - 60);

    // Second scan skips already-read bytes without double-counting.
    const second = ledger.computeSnapshot(
      [{ kind: "antigravity", accountId: "ag:ryan", brainDirs: [brainDir] }],
      nowSec,
    );
    assert.equal(second.summary["ag:ryan"].tokensWeek, 15700);
    assert.equal(second.summary["ag:ryan"].requestsWeek, 2);
    // The 1h-ago line may cross local midnight if the test runs between 00:00 and 00:59;
    // verify today and summary stay strictly consistent and match the expected bucket count.
    const ts1hHour = Math.floor((nowSec - 3600) / 3600) * 3600;
    const d = new Date(nowSec * 1000);
    d.setHours(0, 0, 0, 0);
    const midnightSec = Math.floor(d.getTime() / 1000);
    const expectTodayReqs = ts1hHour + 3600 > midnightSec ? 1 : 0;
    const expectTodayTokens = expectTodayReqs ? 5200 : 0;
    assert.equal(s.requestsToday, expectTodayReqs);
    assert.equal(s.tokensToday, expectTodayTokens);
    assert.equal(today["ag:ryan"]?.requests ?? 0, expectTodayReqs);
    assert.equal(today["ag:ryan"]?.totalTokens ?? 0, expectTodayTokens);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
