// 非同步對話紀錄掃描必須和兩個同步版本（usage.mjs filesOf、discovery.mjs recentActivityTs）結果相同。
// 回歸對象：2026-12-09 實測 server 每 30 秒被同步目錄走訪卡住 2–8 秒；改成非同步後規則不能跑掉。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { recentActivityTs } from "./discovery.mjs";
import { scanTranscripts, usageSourceOf } from "./transcript-scan.mjs";
import { filesOf, UsageLedger } from "./usage.mjs";

const NOW = 1_800_000_000; // 固定時間，和執行當下無關

function writeAt(path, ageSecs, body = "") {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body, "utf8");
  const t = NOW - ageSecs;
  utimesSync(path, t, t);
}

/** 任意一棵目錄樹：每個檔案給「幾層子目錄、檔名、幾秒前改過」。 */
const fileArb = fc.record({
  // 深度均勻分布在 0–8 層：深度上限（3、4、6 層）前後都要常被抽到
  dirs: fc.integer({ min: 0, max: 8 }).chain((n) => fc.array(fc.constantFrom("a", "b", "c", "subagents"), { minLength: n, maxLength: n })),
  name: fc.constantFrom("s1.jsonl", "s2.jsonl", "notes.txt", "x.jsonl.bak", "t.jsonl"),
  ageSecs: fc.integer({ min: 0, max: 20 * 86_400 }),
});
const treeArb = fc.array(fileArb, { maxLength: 14 });
const sinceArb = fc.integer({ min: 0, max: 20 * 86_400 });

async function withTree(kind, files, run) {
  const root = mkdtempSync(join(tmpdir(), "deskcat-scan-"));
  try {
    const sub = kind === "claude" ? "projects" : "sessions";
    for (const f of files) writeAt(join(root, sub, ...f.dirs, f.name), f.ageSecs);
    // 一定要 await：不等就會在掃描前把樹刪掉，兩邊都掃到空目錄而「相等」（假綠燈）。
    return await run({ id: `${kind}:prop`, provider: kind, kind, configDir: root });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

for (const kind of ["claude", "codex"]) {
  test(`屬性：${kind} 非同步掃描 = 同步 filesOf／recentActivityTs（任意目錄樹與時間窗）`, async () => {
    await fc.assert(
      fc.asyncProperty(treeArb, sinceArb, async (files, sinceAge) => {
        await withTree(kind, files, async (acc) => {
          const src = usageSourceOf(acc);
          const sinceMs = (NOW - sinceAge) * 1000;
          const scan = await scanTranscripts([src]);
          assert.deepEqual(scan.usageFiles(src, sinceMs).sort(), filesOf(src, sinceMs).sort());
          // Codex 沒有同步版可對照（原本漏了分支、永遠回 0）：規格是「sessions 下算用量的紀錄檔裡最新的那個」。
          // 以同步版 filesOf 列出的實際檔案為準（同一路徑可能被產生器寫兩次，後寫的才算數）。
          const newest = Math.max(0, ...filesOf(src, 0).map((p) => Math.floor(statSync(p).mtimeMs / 1000)));
          assert.equal(scan.activityTs(acc.id), kind === "codex" ? newest : recentActivityTs(acc));
        });
      }),
      {
        numRuns: 40,
        // CI 找到的反例：同一路徑寫兩次，後寫的（較舊的時間）才是檔案實際的修改時間。
        examples: [[[{ dirs: ["b"], name: "s2.jsonl", ageSecs: 0 }, { dirs: ["b"], name: "s2.jsonl", ageSecs: 1 }], 0]],
      },
    );
  });
}

test("屬性：Antigravity 掃描兩個 brain 目錄的 transcript，和同步版本相同", async () => {
  const sessionArb = fc.record({
    brain: fc.constantFrom("antigravity-cli", "antigravity"),
    session: fc.constantFrom("s1", "s2", "s3"),
    hasTranscript: fc.boolean(),
    ageSecs: fc.integer({ min: 0, max: 20 * 86_400 }),
  });
  await fc.assert(
    fc.asyncProperty(fc.array(sessionArb, { maxLength: 6 }), sinceArb, fc.boolean(), async (sessions, sinceAge, cli) => {
      const home = mkdtempSync(join(tmpdir(), "deskcat-scan-ag-"));
      try {
        for (const s of sessions) {
          const dir = join(home, ".gemini", s.brain, "brain", s.session);
          mkdirSync(dir, { recursive: true });
          if (s.hasTranscript) writeAt(join(dir, ".system_generated", "logs", "transcript.jsonl"), s.ageSecs);
        }
        const acc = cli
          ? { id: "ag:agy", provider: "antigravity", kind: "antigravity_cli", configDir: join(home, ".gemini", "antigravity-cli") }
          : { id: "ag:t3", provider: "antigravity", kind: "antigravity", configDir: join(home, ".gemini", "antigravity") };
        const src = usageSourceOf(acc);
        const sinceMs = (NOW - sinceAge) * 1000;
        const scan = await scanTranscripts([src]);
        assert.deepEqual(scan.usageFiles(src, sinceMs).sort(), filesOf(src, sinceMs).sort());
        assert.equal(scan.activityTs(acc.id), recentActivityTs(acc));
      } finally {
        rmSync(home, { recursive: true, force: true });
      }
    }),
    { numRuns: 30 },
  );
});

test("深度上限的邊界：Claude 用量 6 層、活躍 3 層；Codex 用量 4 層", async () => {
  const deep = (n) => Array.from({ length: n }, (_, i) => `d${i}`);
  await withTree(
    "claude",
    [
      { dirs: deep(2), name: "l3.jsonl", ageSecs: 500 }, // 第 3 層：算活躍
      { dirs: deep(3), name: "l4.jsonl", ageSecs: 100 }, // 第 4 層比較新，但不算活躍
      { dirs: deep(5), name: "l6.jsonl", ageSecs: 50 }, // 第 6 層：算用量
      { dirs: deep(6), name: "l7.jsonl", ageSecs: 10 }, // 第 7 層：不算用量
    ],
    async (acc) => {
      const src = usageSourceOf(acc);
      const scan = await scanTranscripts([src]);
      const names = scan.usageFiles(src, 0).map((p) => basename(p)).sort();
      assert.deepEqual(names, ["l3.jsonl", "l4.jsonl", "l6.jsonl"]);
      assert.equal(scan.activityTs(acc.id), NOW - 500);
      assert.equal(recentActivityTs(acc), NOW - 500);
      assert.deepEqual(filesOf(src, 0).map((p) => basename(p)).sort(), names);
    },
  );
  await withTree(
    "codex",
    [
      { dirs: deep(3), name: "l4.jsonl", ageSecs: 100 },
      { dirs: deep(4), name: "l5.jsonl", ageSecs: 10 },
    ],
    async (acc) => {
      const src = usageSourceOf(acc);
      const scan = await scanTranscripts([src]);
      assert.deepEqual(scan.usageFiles(src, 0).map((p) => basename(p)), ["l4.jsonl"]);
      assert.deepEqual(filesOf(src, 0).map((p) => basename(p)), ["l4.jsonl"]);
      assert.equal(scan.activityTs(acc.id), NOW - 100, "Codex 的活躍時間 = 4 層內最新的紀錄檔（第 5 層不算）");
    },
  );
});

test("沒掃到的帳號 has() 為 false；不存在的目錄回空集合而不是丟例外", async () => {
  const scan = await scanTranscripts([{ kind: "claude", accountId: "claude:none", configDir: join(tmpdir(), "deskcat-no-such-dir") }]);
  assert.equal(scan.has("claude:none"), true);
  assert.equal(scan.has("claude:other"), false);
  assert.deepEqual(scan.usageFiles({ accountId: "claude:none" }, 0), []);
  assert.equal(scan.activityTs("claude:none"), 0);
  assert.equal(scan.activityTs("claude:other"), 0);
});

test("用量帳本吃掃描結果與自己同步走訪，算出同一份快照", async () => {
  const root = mkdtempSync(join(tmpdir(), "deskcat-scan-ledger-"));
  try {
    const now = Math.floor(Date.now() / 1000);
    const line = (id, tokens) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date((now - 600) * 1000).toISOString(),
        requestId: id,
        message: { id, model: "claude-fable-5-2", usage: { input_tokens: tokens, output_tokens: 7, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
      });
    mkdirSync(join(root, "projects", "p1", "sess", "subagents"), { recursive: true });
    writeFileSync(join(root, "projects", "p1", "a.jsonl"), `${line("r1", 100)}\n${line("r2", 50)}\n`, "utf8");
    writeFileSync(join(root, "projects", "p1", "sess", "subagents", "b.jsonl"), `${line("r3", 25)}\n`, "utf8");
    const acc = { id: "claude:ledger", provider: "claude", kind: "claude", configDir: root };
    const src = usageSourceOf(acc);
    const sync = new UsageLedger(join(root, "ledger-sync.json")).computeSnapshot([src], now);
    const scan = await scanTranscripts([src]);
    const viaScan = new UsageLedger(join(root, "ledger-scan.json")).computeSnapshot([src], now, (s, since) => scan.usageFiles(s, since));
    assert.deepEqual(viaScan, sync);
    assert.equal(sync.today["claude:ledger"].requests, 3, "三筆假請求都要算到（含 subagents 子目錄）");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// PR #18 審查 R1：同一個 accountId 有兩個來源時，原本是「走訪比較慢的那個蓋掉另一個」，結果跟 I/O 快慢有關。
test("同一個帳號有多個來源：各算各的，帳本經掃描結果與同步走訪相同，活躍時間取全部裡最新的", async () => {
  const root = mkdtempSync(join(tmpdir(), "deskcat-scan-dup-"));
  try {
    const big = join(root, "big");
    const small = join(root, "small");
    const now = Math.floor(Date.now() / 1000);
    const line = (id) =>
      `${JSON.stringify({ type: "assistant", timestamp: new Date((now - 60) * 1000).toISOString(), requestId: id, message: { id, model: "claude-fable-5-2", usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } })}\n`;
    for (let i = 0; i < 40; i++) {
      mkdirSync(join(big, "projects", `p${i}`, "sub"), { recursive: true });
      writeFileSync(join(big, "projects", `p${i}`, "sub", "a.jsonl"), line(`big-${i}`), "utf8");
    }
    mkdirSync(join(small, "projects"), { recursive: true });
    writeFileSync(join(small, "projects", "only.jsonl"), line("small-1"), "utf8");
    const t = now - 5;
    utimesSync(join(small, "projects", "only.jsonl"), t, t);
    const a = { kind: "claude", accountId: "claude:dup", configDir: big };
    const b = { kind: "claude", accountId: "claude:dup", configDir: small };
    for (const sources of [[a, b], [b, a]]) {
      const scan = await scanTranscripts(sources);
      assert.equal(scan.usageFiles(a, 0).length, 40);
      assert.deepEqual(scan.usageFiles(b, 0).map((p) => basename(p)), ["only.jsonl"]);
      const viaSync = new UsageLedger(join(root, "sync.json")).computeSnapshot(sources, now);
      const viaScan = new UsageLedger(join(root, "scan.json")).computeSnapshot(sources, now, (s, since) => scan.usageFiles(s, since));
      assert.equal(viaSync.today["claude:dup"].requests, 41);
      assert.deepEqual(viaScan, viaSync);
      assert.ok(scan.activityTs("claude:dup") >= t, "活躍時間要看得到兩個來源");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
