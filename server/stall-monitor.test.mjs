import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discordReceiver, sanitizeNoticeText } from "./discord-full.mjs";
import { createFullNotices } from "./full-notices.mjs";
import {
  classifyThreadStall,
  createStallMonitor,
  DEFAULT_SILENT_THRESHOLD_MS,
  formatStallDuration,
  formatStallNotice,
  isQuotaStallError,
  resolveSilentThresholdMs,
} from "./stall-monitor.mjs";

const T0 = Date.parse("2027-01-02T10:00:00Z");
const FAKE_ENV = {
  DESKCAT_PHONE_ENABLED: "1",
  DESKCAT_DISCORD_CHANNEL: "123456789012345678",
  DESKCAT_DISCORD_TOKEN: "fixture-token-not-real",
};

function mkThread(overrides = {}) {
  return {
    threadId: "th-1",
    projectId: "catos",
    title: "修正結帳頁閃退",
    status: "running",
    latestRunId: "run:th-1:1",
    providerInstanceId: "ag_main",
    model: "gemini-4-neon",
    parentThreadId: null,
    archived: false,
    settled: false,
    snoozed: false,
    pendingRequestCount: 0,
    pendingBackgroundTasks: [],
    blockedOnThreadWait: false,
    updatedAt: new Date(T0 - 60_000).toISOString(),
    ...overrides,
  };
}

function makeFakeOutlet({ env = FAKE_ENV, reply, apiBase, request, alertEnabled = () => true, quiet = () => false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-stall-"));
  const noticePath = join(dir, "full-notices.json");
  const discordCalls = [];
  const desktopCalls = [];
  const logs = [];
  let nowMs = T0;
  let timer = null;

  const phone = discordReceiver(
    env,
    request || (async (url, init) => {
      const payload = JSON.parse(init.body);
      discordCalls.push({ url, method: init.method, payload, headers: init.headers });
      return reply ? reply(discordCalls.length, payload) : Response.json({ id: "987654321098765432" });
    }),
    apiBase ? { apiBase } : undefined,
  );

  const notices = createFullNotices({
    path: noticePath,
    phone,
    desktop: async (title, body, opts) => {
      desktopCalls.push({ title, body, opts });
    },
    enabled: () => false, // Even if reset-full notices are off, stall notices obey alertEnabled.
    alertEnabled,
    quiet,
    log: (m) => logs.push(m),
    now: () => nowMs,
    schedule(fn, delay) {
      timer = { fn, at: nowMs + delay, unref() {} };
      return timer;
    },
    cancel() {
      timer = null;
    },
  });

  async function flushAll(advanceMs = 0) {
    const end = nowMs + advanceMs;
    await notices.flush();
    let guard = 0;
    while (timer && timer.at <= end) {
      assert.ok(++guard < 100);
      nowMs = timer.at;
      const fn = timer.fn;
      timer = null;
      fn();
      await notices.flush();
      await new Promise((r) => setImmediate(r));
      await notices.flush();
      await new Promise((r) => setImmediate(r));
    }
    nowMs = end;
  }

  return {
    dir,
    noticePath,
    notices,
    discordCalls,
    desktopCalls,
    logs,
    getNow: () => nowMs,
    setNow: (v) => { nowMs = v; },
    flushAll,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test("四種停住情況分類正確，正常跑完與封存／延後不觸發", () => {
  assert.equal(DEFAULT_SILENT_THRESHOLD_MS, 12 * 60 * 1000);
  assert.equal(resolveSilentThresholdMs({}), 12 * 60 * 1000);
  assert.equal(resolveSilentThresholdMs({ DESKCAT_STALL_SILENT_MINS: "15" }), 15 * 60 * 1000);
  assert.equal(resolveSilentThresholdMs({ DESKCAT_STALL_SILENT_MINS: "bad" }), 12 * 60 * 1000);

  // 1. 額度用完停住（涵蓋三家常見錯誤）
  for (const err of [
    "Individual quota reached. Resets in 2h.",
    "HTTP 429 rate_limit_error: 5-hour limit reached",
    "insufficient_quota: workspace_owner_credits_depleted",
  ]) {
    assert.equal(isQuotaStallError(err), true, err);
    const s = classifyThreadStall(mkThread({ status: "failed", updatedAt: new Date(T0 - 42 * 60_000).toISOString() }), {
      nowMs: T0,
      errorText: err,
    });
    assert.equal(s?.reason, "quota_exhausted");
    assert.equal(s?.reasonText, "額度用完停住");
    assert.equal(formatStallDuration(s.durationMs), "42 分鐘");
  }

  // 2. 一般失敗
  const fail = classifyThreadStall(mkThread({ status: "failed", updatedAt: new Date(T0 - 3 * 60_000).toISOString() }), {
    nowMs: T0,
    errorText: "TypeError: cannot read property of undefined",
  });
  assert.equal(fail?.reason, "failed");
  assert.equal(fail?.reasonText, "執行失敗");

  // 3. 等 Kai 允許或回答
  const waitApproval = classifyThreadStall(
    mkThread({ status: "waiting", pendingRequestCount: 1, updatedAt: new Date(T0 - 8 * 60_000).toISOString() }),
    { nowMs: T0, pendingRequests: [{ type: "tool_approval" }] },
  );
  assert.equal(waitApproval?.reason, "waiting_approval");
  assert.equal(waitApproval?.reasonText, "等你允許");

  const waitAnswer = classifyThreadStall(
    mkThread({ status: "waiting", pendingRequestCount: 1, updatedAt: new Date(T0 - 8 * 60_000).toISOString() }),
    { nowMs: T0, pendingRequests: [{ type: "user_question" }] },
  );
  assert.equal(waitAnswer?.reason, "waiting_answer");
  assert.equal(waitAnswer?.reasonText, "等你回答");

  const waitGeneric = classifyThreadStall(
    mkThread({ status: "waiting", updatedAt: new Date(T0 - 20_000).toISOString() }),
    { nowMs: T0 },
  );
  assert.equal(waitGeneric?.reason, "waiting_user");
  assert.equal(formatStallDuration(waitGeneric.durationMs), "不到 1 分鐘");

  // 4. 應該在跑卻長時間沒動靜（超過門檻才算，未超過不算）
  assert.equal(
    classifyThreadStall(mkThread({ status: "running", updatedAt: new Date(T0 - 11 * 60_000).toISOString() }), { nowMs: T0 }),
    null,
  );
  const silent = classifyThreadStall(
    mkThread({ status: "running", updatedAt: new Date(T0 - 13 * 60_000).toISOString() }),
    { nowMs: T0 },
  );
  assert.equal(silent?.reason, "silent_timeout");
  assert.equal(silent?.reasonText, "執行中長時間沒動靜");

  // 父對話正在等活躍中的子對話：不誤判
  assert.equal(
    classifyThreadStall(
      mkThread({ status: "running", blockedOnThreadWait: true, updatedAt: new Date(T0 - 20 * 60_000).toISOString() }),
      { nowMs: T0, hasActiveChild: true },
    ),
    null,
  );

  // 正常跑完、閒置、封存、結案、延後：都不通知
  for (const benign of [
    mkThread({ status: "completed" }),
    mkThread({ status: "idle" }),
    mkThread({ status: "failed", archived: true }),
    mkThread({ status: "waiting", settled: true }),
    mkThread({ status: "waiting", snoozed: true }),
  ]) {
    assert.equal(classifyThreadStall(benign, { nowMs: T0 }), null);
  }
});

test("通知文字嚴格去除路徑、URL、Email 與金鑰，絕不放入對話內文", () => {
  const fakeKey = "sk-" + "ant-api03-" + "abcdefghijklmnop1234567890";
  const dirtyTitle = `修正 C:\\Users\\kai\\secret\\.env 與 /Users/kai/proj/app.ts 金鑰 ${fakeKey} 和 https://secret.example/hook/tok`;
  const dirtyAccount = "kai.private@example.com /home/kai/key Bearer abcdefghijklmnopqrstuvwxyz123456";
  const formatted = formatStallNotice({
    threadTitle: dirtyTitle,
    reasonText: "執行失敗",
    durationMs: 42 * 60_000,
    accountLabel: dirtyAccount,
    nonce: "a".repeat(24),
  });

  const combined = `${formatted.title}\n${formatted.body}\n${formatted.phoneText}`;
  assert.doesNotMatch(combined, /C:\\Users|\/Users\/|\/home\/|\.env|sk-ant-|https:\/\/|@example\.com|Bearer\s/i);
  assert.match(formatted.phoneText, /執行失敗/);
  assert.match(formatted.phoneText, /42 分鐘/);

  // Discord token / JWT 型態也會被清除
  const jwtLike = "abcde1234567890ABCDE.fghijK.1234567890abcdefghijKL";
  assert.equal(sanitizeNoticeText(`標題 ${jwtLike} 測試`), "標題 測試");
  assert.equal(formatStallDuration(90 * 60_000), "1 小時 30 分");
  assert.equal(formatStallDuration(120 * 60_000), "2 小時");
});

test("啟動時不噴舊停住；四類新停住各只通知一次，恢復後再停才再通知，正常跑完不通知", async () => {
  const out = makeFakeOutlet();
  try {
    let threads = [
      // 啟動前已經停住的舊對話：不應發通知
      mkThread({ threadId: "th-old-fail", title: "舊的失敗任務", status: "failed", latestRunId: "run:old:1", updatedAt: new Date(T0 - 60 * 60_000).toISOString() }),
      mkThread({ threadId: "th-old-wait", title: "舊的等待任務", status: "waiting", latestRunId: "run:old:2", updatedAt: new Date(T0 - 30 * 60_000).toISOString() }),
      mkThread({ threadId: "th-old-silent", title: "舊的沉默任務", status: "running", latestRunId: "run:old:3", updatedAt: new Date(T0 - 25 * 60_000).toISOString() }),
      // 啟動前還在正常跑的任務
      mkThread({ threadId: "th-quota", title: "CatOS 結帳頁重構", status: "running", latestRunId: "run:q:1", providerInstanceId: "ag_kai", updatedAt: new Date(T0 - 30_000).toISOString() }),
      mkThread({ threadId: "th-fail", title: "同步腳本測試", status: "running", latestRunId: "run:f:1", providerInstanceId: "codex_a", updatedAt: new Date(T0 - 30_000).toISOString() }),
      mkThread({ threadId: "th-wait", title: "資料庫遷移檢查", status: "running", latestRunId: "run:w:1", providerInstanceId: "claude_main", updatedAt: new Date(T0 - 30_000).toISOString() }),
      mkThread({ threadId: "th-silent", title: "背景整合驗證", status: "running", latestRunId: "run:s:1", providerInstanceId: "codex_b", updatedAt: new Date(T0 - 60_000).toISOString() }),
      mkThread({ threadId: "th-ok", title: "正常完成任務", status: "running", latestRunId: "run:ok:1", providerInstanceId: "ag_kai", updatedAt: new Date(T0 - 30_000).toISOString() }),
    ];

    const showCalls = [];
    const errorsByThread = {
      "th-quota": "Individual quota reached. Resets in 2h.",
      "th-fail": "Command exited with status 1 at C:\\Users\\kai\\secret\\repo\\a.js",
    };
    const pendingByThread = {
      "th-wait": [{ type: "permission_approval" }],
    };

    const t3Runner = async (args) => {
      if (args[0] === "thread" && args[1] === "list") return threads;
      if (args[0] === "thread" && args[1] === "show") {
        // 等待只查 request，終止狀態最多取末則判斷額度。
        assert.equal(args.includes("--messages"), true);
        assert.equal(args[args.indexOf("--messages") + 1], args.at(-1).endsWith("-wait") ? "0" : "1");
        const tid = args.at(-1);
        showCalls.push(tid);
        return {
          thread: threads.find((t) => t.threadId === tid),
          error: errorsByThread[tid] ?? null,
          pendingRequests: pendingByThread[tid] ?? [],
        };
      }
      throw new Error(`unexpected t3 args: ${args.join(" ")}`);
    };

    const aliases = { ag_kai: "AGY 主帳", codex_a: "Codex A", codex_b: "Codex B", claude_main: "Claude 主帳" };
    const makeMonitor = () => createStallMonitor({
      configDir: out.dir,
      home: out.dir,
      projects: ["C:\\dev\\CatOS"],
      silentThresholdMs: 12 * 60_000,
      getAccountLabel: (iid) => aliases[iid] || iid,
      onStall: (notice) => out.notices.notify(notice),
      t3Runner,
      nowFn: out.getNow,
    });

    let monitor = makeMonitor();

    // 第 1 次掃描（啟動基線）：3 個舊停住都不應發通知，只查等待中的 request ID
    const r0 = await monitor.scanOnce();
    await out.flushAll();
    assert.equal(r0.notified.length, 0);
    assert.equal(out.discordCalls.length, 0);
    assert.equal(out.desktopCalls.length, 0);
    assert.deepEqual(showCalls, ["th-old-wait"]);

    // 2 分鐘後：4 個進入各自停住狀態，th-ok 正常跑完
    out.setNow(T0 + 2 * 60_000);
    threads = [
      ...threads.slice(0, 3), // 舊的依然停住
      mkThread({ threadId: "th-quota", title: "CatOS 結帳頁重構", status: "failed", latestRunId: "run:q:1", providerInstanceId: "ag_kai", updatedAt: new Date(T0 + 60_000).toISOString() }),
      mkThread({ threadId: "th-fail", title: "同步腳本測試", status: "failed", latestRunId: "run:f:1", providerInstanceId: "codex_a", updatedAt: new Date(T0 + 60_000).toISOString() }),
      mkThread({ threadId: "th-wait", title: "資料庫遷移檢查", status: "waiting", pendingRequestCount: 1, latestRunId: "run:w:1", providerInstanceId: "claude_main", updatedAt: new Date(T0 + 60_000).toISOString() }),
      mkThread({ threadId: "th-silent", title: "背景整合驗證", status: "running", latestRunId: "run:s:1", providerInstanceId: "codex_b", updatedAt: new Date(T0 - 60_000).toISOString() }),
      mkThread({ threadId: "th-ok", title: "正常完成任務", status: "completed", latestRunId: "run:ok:1", providerInstanceId: "ag_kai", updatedAt: new Date(T0 + 90_000).toISOString() }),
    ];

    const r1 = await monitor.scanOnce();
    await out.flushAll();
    assert.equal(r1.notified.length, 3);
    assert.equal(out.discordCalls.length, 3);
    assert.equal(out.desktopCalls.length, 3);

    const texts = out.discordCalls.map((c) => c.payload.content);
    assert.ok(texts.some((t) => t.includes("CatOS 結帳頁重構") && t.includes("額度用完停住") && t.includes("AGY 主帳")));
    assert.ok(texts.some((t) => t.includes("同步腳本測試") && t.includes("執行失敗") && t.includes("Codex A")));
    assert.ok(texts.some((t) => t.includes("資料庫遷移檢查") && t.includes("等你允許") && t.includes("Claude 主帳")));
    assert.equal(texts.some((t) => t.includes("正常完成任務")), false);
    assert.equal(texts.some((t) => /C:\\Users|secret/.test(t)), false);

    // 狀態檔不得存明文對話標題、路徑或 token
    const stateDisk = readFileSync(join(out.dir, "stall-notices.json"), "utf8");
    assert.doesNotMatch(stateDisk, /CatOS 結帳頁重構|C:\\Users|fixture-token-not-real/);

    // 再推進 10 分鐘（共 12 分鐘）：原本 3 個還在停住不重複發；th-silent 剛過 12 分鐘門檻發 1 次
    out.setNow(T0 + 12 * 60_000);
    const r2 = await monitor.scanOnce();
    await out.flushAll();
    assert.equal(r2.notified.length, 1);
    assert.equal(out.discordCalls.length, 4);
    assert.equal(out.desktopCalls.length, 4);
    assert.match(out.discordCalls[3].payload.content, /背景整合驗證.*執行中長時間沒動靜.*13 分鐘.*Codex B/s);

    // 繼續停住再掃 2 次：同一次停住絕不再重複通知
    out.setNow(T0 + 14 * 60_000);
    assert.equal((await monitor.scanOnce()).notified.length, 0);
    out.setNow(T0 + 16 * 60_000);
    assert.equal((await monitor.scanOnce()).notified.length, 0);
    await out.flushAll();
    assert.equal(out.discordCalls.length, 4);

    // 模擬桌寵重開：重開後首次掃描仍不應把舊的 4 個停住重新噴出來
    monitor = makeMonitor();
    out.setNow(T0 + 18 * 60_000);
    assert.equal((await monitor.scanOnce()).notified.length, 0);
    await out.flushAll();
    assert.equal(out.discordCalls.length, 4);

    // th-wait 恢復正常執行中（19 分），接著於 21 分再次進入等待回答：應再次通知 1 次
    out.setNow(T0 + 19 * 60_000);
    threads = threads.map((t) => (
      t.threadId === "th-wait"
        ? mkThread({ threadId: "th-wait", title: "資料庫遷移檢查", status: "running", latestRunId: "run:w:2", providerInstanceId: "claude_main", updatedAt: new Date(T0 + 19 * 60_000).toISOString() })
        : t
    ));
    assert.equal((await monitor.scanOnce()).notified.length, 0);

    out.setNow(T0 + 21 * 60_000);
    pendingByThread["th-wait"] = [{ type: "user_question" }];
    threads = threads.map((t) => (
      t.threadId === "th-wait"
        ? mkThread({ threadId: "th-wait", title: "資料庫遷移檢查", status: "waiting", pendingRequestCount: 1, latestRunId: "run:w:2", providerInstanceId: "claude_main", updatedAt: new Date(T0 + 20 * 60_000).toISOString() })
        : t
    ));
    const rRecover = await monitor.scanOnce();
    await out.flushAll();
    assert.equal(rRecover.notified.length, 1);
    assert.equal(out.discordCalls.length, 5);
    assert.equal(out.desktopCalls.length, 5);
    assert.match(out.discordCalls[4].payload.content, /資料庫遷移檢查.*等你回答.*1 分鐘.*Claude 主帳/s);
    // 確保兩次通知的 nonce 不同，且都是 enforce_nonce=true 與無 mentions
    assert.notEqual(out.discordCalls[2].payload.nonce, out.discordCalls[4].payload.nonce);
    for (const call of out.discordCalls) {
      assert.equal(call.payload.enforce_nonce, true);
      assert.deepEqual(call.payload.allowed_mentions, { parse: [] });
    }
  } finally {
    out.cleanup();
  }
});

test("Discord 未設定或設定不完整時不報錯，Windows 通知照常送出", async () => {
  for (const env of [
    {}, // 完全未設定：不應讀取 DESKCAT_DISCORD_TOKEN
    { DESKCAT_PHONE_ENABLED: "0" },
    { DESKCAT_PHONE_ENABLED: "1", DESKCAT_DISCORD_CHANNEL: "123456789012345678" }, // 缺 token
  ]) {
    const guardedEnv = env.DESKCAT_PHONE_ENABLED === "1"
      ? env
      : { ...env, get DESKCAT_DISCORD_TOKEN() { assert.fail("停用時不可讀取 Discord token"); } };
    const out = makeFakeOutlet({ env: guardedEnv });
    try {
      let status = "running";
      const monitor = createStallMonitor({
        configDir: out.dir,
        home: out.dir,
        projects: ["C:\\dev\\CatOS"],
        onStall: (notice) => out.notices.notify(notice),
        t3Runner: async (args) => {
          if (args[1] === "list") {
            return [mkThread({ status, updatedAt: new Date(out.getNow() - 60_000).toISOString() })];
          }
          return { thread: mkThread({ status }), error: "rate_limit_error", pendingRequests: [] };
        },
        nowFn: out.getNow,
      });

      await monitor.scanOnce();
      status = "failed";
      out.setNow(T0 + 60_000);
      const res = await monitor.scanOnce();
      await out.flushAll();

      assert.equal(res.notified.length, 1);
      assert.equal(out.discordCalls.length, 0);
      assert.equal(out.desktopCalls.length, 1);
      assert.match(out.desktopCalls[0].title, /額度用完停住/);
      assert.match(out.desktopCalls[0].body, /修正結帳頁閃退/);
    } finally {
      out.cleanup();
    }
  }
});

test("端對端走真實 HTTP 連線到本地假 Discord 端點（不發真訊息）", async () => {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({
        method: req.method,
        url: req.url,
        auth: req.headers.authorization,
        body: JSON.parse(Buffer.concat(chunks).toString("utf8")),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "123456789012345679" }));
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const out = makeFakeOutlet({
    env: FAKE_ENV,
    apiBase: `http://127.0.0.1:${port}`,
    request: fetch,
  });

  try {
    let status = "running";
    const monitor = createStallMonitor({
      configDir: out.dir,
      home: out.dir,
      projects: ["C:\\dev\\CatOS"],
      getAccountLabel: () => "AGY-A",
      onStall: (notice) => out.notices.notify(notice),
      t3Runner: async (args) => {
        if (args[1] === "list") {
          return [mkThread({ status, title: "假端點整合測試", updatedAt: new Date(out.getNow() - 5 * 60_000).toISOString() })];
        }
        return { thread: mkThread({ status }), error: "Individual quota reached", pendingRequests: [] };
      },
      nowFn: out.getNow,
    });

    await monitor.scanOnce();
    status = "failed";
    out.setNow(T0 + 60_000);
    await monitor.scanOnce();
    await out.flushAll();

    assert.equal(received.length, 1);
    assert.equal(received[0].method, "POST");
    assert.equal(received[0].url, "/api/v10/channels/123456789012345678/messages");
    assert.equal(received[0].auth, "Bot fixture-token-not-real");
    assert.equal(received[0].body.enforce_nonce, true);
    assert.match(received[0].body.content, /假端點整合測試/);
    assert.match(received[0].body.content, /額度用完停住/);
    assert.match(received[0].body.content, /AGY-A/);
    assert.equal(out.desktopCalls.length, 1);
  } finally {
    out.cleanup();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("跨輪詢換 run 再停會再次通知；同一次停住從沉默變失敗不重複通知", async () => {
  const out = makeFakeOutlet();
  try {
    let threads = [
      mkThread({ threadId: "th-a", title: "任務 A", status: "running", latestRunId: "run:a:1", updatedAt: new Date(T0 - 60_000).toISOString() }),
      mkThread({ threadId: "th-b", title: "任務 B", status: "running", latestRunId: "run:b:1", updatedAt: new Date(T0 - 60_000).toISOString() }),
    ];
    const monitor = createStallMonitor({
      configDir: out.dir,
      home: out.dir,
      projects: ["C:\\dev\\CatOS"],
      silentThresholdMs: 12 * 60_000,
      getAccountLabel: () => "AGY-A",
      onStall: (n) => out.notices.notify(n),
      t3Runner: async (args) => {
        if (args[1] === "list") return threads;
        return { thread: threads[0], error: "Individual quota reached", pendingRequests: [] };
      },
      nowFn: out.getNow,
    });

    await monitor.scanOnce();

    // 13 分後：th-a 沉默超時通知 1 次；th-b 跑 run:b:1 撞額度通知 1 次
    out.setNow(T0 + 13 * 60_000);
    threads = [
      mkThread({ threadId: "th-a", title: "任務 A", status: "running", latestRunId: "run:a:1", updatedAt: new Date(T0 - 60_000).toISOString() }),
      mkThread({ threadId: "th-b", title: "任務 B", status: "failed", latestRunId: "run:b:1", updatedAt: new Date(T0 + 12 * 60_000).toISOString() }),
    ];
    await monitor.scanOnce();
    await out.flushAll();
    assert.equal(out.discordCalls.length, 2);

    // 14 分後：
    // - th-a 同一個 run:a:1 沒恢復直接變 failed → 同一次停住，不重複通知
    // - th-b 在輪詢間隔內啟動了新 run:b:2 又撞額度 → 算恢復後再停，再通知 1 次
    out.setNow(T0 + 14 * 60_000);
    threads = [
      mkThread({ threadId: "th-a", title: "任務 A", status: "failed", latestRunId: "run:a:1", updatedAt: new Date(T0 + 14 * 60_000).toISOString() }),
      mkThread({ threadId: "th-b", title: "任務 B", status: "failed", latestRunId: "run:b:2", updatedAt: new Date(T0 + 14 * 60_000).toISOString() }),
    ];
    await monitor.scanOnce();
    await out.flushAll();
    assert.equal(out.discordCalls.length, 3);
    assert.match(out.discordCalls[2].payload.content, /任務 B.*額度用完停住/s);
  } finally {
    out.cleanup();
  }
});

test("共用出口繼承 503 重試、勿擾暫緩補送與 notifyEnabled 開關控制", async () => {
  let quiet = true;
  let attempts = 0;
  const out = makeFakeOutlet({
    quiet: () => quiet,
    reply: () => (++attempts === 1 ? new Response("", { status: 503 }) : Response.json({ id: "123456789012345680" })),
  });
  try {
    let status = "running";
    const monitor = createStallMonitor({
      configDir: out.dir,
      home: out.dir,
      projects: ["C:\\dev\\CatOS"],
      getAccountLabel: () => "Codex A",
      onStall: (n) => out.notices.notify(n),
      t3Runner: async (args) => {
        if (args[1] === "list") return [mkThread({ status, title: "重試與勿擾測試" })];
        return { thread: mkThread({ status }), error: "boom", pendingRequests: [] };
      },
      nowFn: out.getNow,
    });

    await monitor.scanOnce();
    status = "failed";
    out.setNow(T0 + 60_000);
    await monitor.scanOnce();
    await out.flushAll(60_000);
    // 勿擾期間不送出
    assert.equal(out.discordCalls.length, 0);
    assert.equal(out.desktopCalls.length, 0);

    // 離開勿擾：第 1 次 503，2 秒後沿用同一 nonce 重試成功
    quiet = false;
    await out.flushAll(65_000);
    assert.equal(out.desktopCalls.length, 1);
    assert.equal(out.discordCalls.length, 2);
    assert.equal(out.discordCalls[0].payload.nonce, out.discordCalls[1].payload.nonce);
  } finally {
    out.cleanup();
  }
});

test("父對話等活躍子對話不誤報；子對話沉默超時才通知子對話", async () => {
  const out = makeFakeOutlet();
  try {
    let threads = [
      mkThread({ threadId: "parent-1", title: "主線任務", status: "running", blockedOnThreadWait: true, updatedAt: new Date(T0 - 5 * 60_000).toISOString() }),
      mkThread({ threadId: "child-1", parentThreadId: "parent-1", title: "子代理跑測試", status: "running", updatedAt: new Date(T0 - 60_000).toISOString() }),
    ];
    const monitor = createStallMonitor({
      configDir: out.dir,
      home: out.dir,
      projects: ["C:\\dev\\CatOS"],
      silentThresholdMs: 12 * 60_000,
      getAccountLabel: () => "Claude 主帳",
      onStall: (n) => out.notices.notify(n),
      t3Runner: async () => threads,
      nowFn: out.getNow,
    });

    await monitor.scanOnce();

    // 10 分鐘後：父對話已 15 分沒動，但子對話 1 分前剛動過 → 兩邊都不該報
    out.setNow(T0 + 10 * 60_000);
    threads = [
      mkThread({ threadId: "parent-1", title: "主線任務", status: "running", blockedOnThreadWait: true, updatedAt: new Date(T0 - 5 * 60_000).toISOString() }),
      mkThread({ threadId: "child-1", parentThreadId: "parent-1", title: "子代理跑測試", status: "running", updatedAt: new Date(T0 + 9 * 60_000).toISOString() }),
    ];
    await monitor.scanOnce();
    await out.flushAll();
    assert.equal(out.discordCalls.length, 0);

    // 再過 13 分鐘（總 23 分）：子對話已沉默 14 分 → 通知子對話（父對話 updatedAt 參考最新子活動也同步過門檻或子對話先報）
    out.setNow(T0 + 23 * 60_000);
    await monitor.scanOnce();
    await out.flushAll();
    assert.equal(out.discordCalls.length, 1);
    assert.ok(out.discordCalls[0].payload.content.includes("子代理跑測試"));
  } finally {
    out.cleanup();
  }
});

function fixture(t) {
  const out = makeFakeOutlet();
  t.after(() => out.cleanup());
  const f = {
    threads: [mkThread()], detail: {}, now: T0, sent: [],
    monitor: (send = async job => { f.sent.push(job); return true; }) => createStallMonitor({
      configDir: out.dir, projects: ["C:\\dev\\CatOS"], nowFn: () => f.now,
      onStall: send, t3Runner: async args => {
        if (!f.threads) throw Error("offline");
        return args[1] === "list" ? f.threads : f.detail;
      },
    }),
    disk: () => JSON.parse(readFileSync(join(out.dir, "stall-notices.json"), "utf8")),
  };
  return f;
}

for (const status of ["failed", "completed"]) {
  for (const source of ["list", "show"]) {
    test(status + " quota in " + source + " final message, never copied", async t => {
      const f = fixture(t), m = f.monitor();
      await m.scanOnce();
      const messages = [{ role: "assistant", text: "Individual quota reached… Resets in 2h26m40s PRIVATE" }];
      f.threads = [mkThread({ status, ...(source === "list" ? { lastMessage: messages[0] } : {}) })];
      if (source === "show") f.detail = { messages };
      await m.scanOnce();
      await m.scanOnce();
      assert.deepEqual(f.sent.map(n => n.reason), ["quota_exhausted"]);
      assert.doesNotMatch(JSON.stringify([f.sent, f.disk()]), /PRIVATE/);
      const view = m.decorate({ attention: [], running: [{ thread_id: "th-1", open_url: "t3://old" }] });
      assert.equal(view.attention[0].stall_reason, "quota_exhausted");
      assert.equal(view.attention[0].open_url, "t3://old");
      assert.equal(view.running.length, 0);
      f.threads = [mkThread({ status: "completed", latestRunId: "new" })];
      f.detail = { messages: [...messages, { role: "assistant", text: "已修正 quota reached 的測試" }] };
      await m.scanOnce();
      assert.equal(f.sent.length, 1);
    });
  }
}

test("private channel preserves names, strips spaced paths and credentials before length limits", () => {
  for (const dirty of ['token=FAKE_ONLY_123', 'password="FAKE VALUE"', 'api_key:FAKE', 'Bearer FAKE',
    '密碼：FAKE', 'C:\\Team Files\\FAKE.txt', '/home/Team Files/FAKE', '\\\\server\\File Share\\FAKE']) {
    const n = formatStallNotice({ projectName: "CatOS " + dirty, threadTitle: "結帳 " + dirty,
      accountLabel: "帳號 " + dirty, reasonText: "執行失敗" });
    assert.match(n.phoneText, /CatOS · 結帳/);
    assert.doesNotMatch(JSON.stringify(n), /FAKE|Files|Share|VALUE/);
  }
  assert.equal([...sanitizeNoticeText("長".repeat(100), { maxLen: 48 })].length, 48);
});

test("pending survives rejection, exception and restart even offline", async t => {
  const f = fixture(t);
  const m = f.monitor(job => {
    assert.ok(f.disk().pending[job.nonce]);
    return false;
  });
  await m.scanOnce();
  f.threads = [mkThread({ status: "failed", error: "boom" })];
  await m.scanOnce();
  const [nonce] = Object.keys(f.disk().pending);
  assert.ok(nonce);
  assert.equal(Object.values(f.disk().threads)[0].notifiedAt, undefined);
  f.threads = null;
  await f.monitor(() => { throw Error("unavailable"); }).scanOnce();
  await f.monitor().scanOnce();
  await f.monitor().scanOnce();
  assert.deepEqual(f.sent.map(n => n.nonce), [nonce]);
  assert.deepEqual(f.disk().pending, {});
  assert.equal(Object.values(f.disk().threads)[0].notifiedAt, T0);
});

test("offline startup separates old stalls from new failures and newly crossed silence threshold", async t => {
  const f = fixture(t), m = f.monitor();
  f.threads = null;
  await m.scanOnce();
  f.now += 15 * 60000;
  f.threads = [mkThread({ status: "failed", error: "boom" }),
    mkThread({ threadId: "fresh", status: "completed", updatedAt: new Date(T0 + 60000).toISOString() }),
    mkThread({ threadId: "quiet" })];
  f.detail = { error: "Individual quota reached" };
  await m.scanOnce();
  assert.deepEqual(f.sent.map(n => n.reason), ["quota_exhausted", "silent_timeout"]);
});

test("same run across missing list, provider change and distinct questions", async t => {
  const f = fixture(t), m = f.monitor();
  await m.scanOnce();
  for (const [account, id] of [["a","1"], [], ["a","1"], ["b","1"], ["b","2"], ["b","2"]]) {
    f.threads = account ? [mkThread({ status: "waiting", providerInstanceId: account })] : [];
    f.detail = { pendingRequests: [{ requestId: id, type: "question" }] };
    await m.scanOnce();
  }
  assert.deepEqual(f.sent.map(n => n.reason), Array(3).fill("waiting_answer"));
  assert.equal(new Set(f.sent.map(n => n.nonce)).size, 3);
});

test("queue acknowledges durable writes only and deduplicates retries", async t => {
  const f = fixture(t);
  let fail = true, disk;
  const queue = createFullNotices({ path: join(tmpdir(), "fake-" + Date.now()), enabled: () => true,
    quiet: () => false, log() {}, desktop() {}, schedule: () => ({ unref() {} }), cancel() {},
    write: async (_, json) => { if (fail) throw Error("disk full"); disk = JSON.parse(json); } });
  const m = f.monitor(queue.notify);
  await m.scanOnce();
  f.threads = [mkThread({ status: "failed", error: "boom" })];
  await m.scanOnce();
  const [job] = Object.values(f.disk().pending);
  assert.ok(job);
  fail = false;
  await m.scanOnce();
  assert.deepEqual(f.disk().pending, {});
  assert.equal(await queue.notify(job), true);
  assert.equal(disk.jobs.length, 1);
});

test("a durable queue receipt suppresses replay after both outlets drain", async t => {
  const out = makeFakeOutlet();
  t.after(() => out.cleanup());
  const job = { title: "失敗", body: "CatOS", phoneText: "CatOS", nonce: "b".repeat(24) };
  assert.equal(await out.notices.notify(job), true);
  await out.flushAll();
  assert.equal(JSON.parse(readFileSync(out.noticePath)).jobs.length, 0);
  const reloaded = createFullNotices({ path: out.noticePath, desktop() {}, enabled: () => true,
    quiet: () => false, log() {}, now: out.getNow, schedule: () => ({ unref() {} }), cancel() {} });
  assert.equal(await reloaded.notify(job), true);
  assert.equal(JSON.parse(readFileSync(out.noticePath)).jobs.length, 0);
});

test("startup records the old request id even when only show exposes it", async t => {
  const f = fixture(t), m = f.monitor();
  f.threads = [mkThread({ status: "waiting", pendingRequestCount: 1 })];
  for (const requestId of ["old", "next", "next"]) {
    f.detail = { pendingRequests: [{ requestId, type: "question" }] };
    await m.scanOnce();
  }
  assert.deepEqual(f.sent.map(n => n.reason), ["waiting_answer"]);
});
