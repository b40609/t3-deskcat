import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { discordReceiver } from "./discord-full.mjs";
import { createFullNotices } from "./full-notices.mjs";
import { createStallMonitor, DEFAULT_SILENT_THRESHOLD_MS, resolveSilentThresholdMs, formatStallDuration } from "./stall-monitor.mjs";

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

function makeFakeOutlet({ directory, env = FAKE_ENV, reply, apiBase, request, alertEnabled = () => true, quiet = () => false } = {}) {
  const dir = directory ?? mkdtempSync(join(tmpdir(), "deskcat-stall-"));
  const noticePath = join(dir, "full-notices.json");
  const discordCalls = [];
  const desktopCalls = [];
  const logs = [];
  let nowMs = directory ? T0 + 2500 : T0;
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


const credits = "Your workspace is out of credits. Add credits to continue.";
const gemini = "Individual quota reached. Resets in 2h.";
const iso = ms => new Date(T0 + ms).toISOString();
function harness(t, options = {}) {
  const out = makeFakeOutlet(options);
  t.after(out.cleanup);
  const data = { list: [mkThread({ status: "failed", updatedAt: iso(0) })], show: {},
    zero: false, calls: [], readError: "", enabled: true };
  const monitor = createStallMonitor({
    configDir: out.dir, projects: [options.project ?? "C:\\dev\\CatOS"], nowFn: out.getNow,
    getAccountLabel: () => options.alias ?? "AGY-A", since: out.notices.since,
    isAccountExhausted: id => id === "ag_main" && data.zero, enabled: () => data.enabled,
    onStalls: out.notices.notify,
    t3Runner: async args => {
      data.calls.push(args);
      if (args[1] === data.readError) throw Error("offline");
      return args[1] === "list" ? data.list : data.show;
    },
  });
  async function scan(time = 1_000) {
    out.setNow(T0 + time);
    await monitor.scanOnce();
    await out.flushAll();
    return out.discordCalls.map(x => x.payload.content);
  }
  return { ...out, monitor, data, scan };
}

for (const status of ["failed", "completed"]) {
  for (const source of ["list", "show"]) {
    test(status + " GPT credits via " + source + " structured fields only", async t => {
      const { data, scan } = harness(t);
      const fields = { lastErrorClass: "usage_limit", lastErrorCode: "usageLimitExceeded", usageLimitResetAt: iso(600_000) };
      const th = { ...data.list[0], status, error: credits };
      data.list = [source === "list" ? { ...th, ...fields } : th];
      data.show = { thread: { ...th, ...fields }, error: credits };
      assert.deepEqual(await scan(), ["AI 對話停住 · CatOS\n額度用完停住 · 不到 1 分鐘 · AGY-A"]);
      assert.deepEqual(data.calls.slice(1), source === "list" ? [] : [["thread", "show", "--messages", "0", "--json", "th-1"]]);
    });
  }
}

for (const field of [{lastErrorClass: "usage_limit"}, {lastErrorCode: "usageLimitExceeded"}, {usageLimitResetAt: iso(1000)}]) {
  test("single structured quota indicator " + Object.keys(field)[0], async t => {
    const { data, scan } = harness(t);
    data.show = { thread: field };
    assert.match((await scan())[0], /額度用完/);
  });
}

test("Gemini completed correlates with a recent zero only for its own account, even after delayed refresh", async t => {
  const { data, scan } = harness(t);
  data.list[0].status = "completed";
  data.show = { thread: {}, messages: [{ text: gemini }] };
  assert.deepEqual(await scan(), []);
  data.zero = true;
  data.list.push({...data.list[0], threadId: "other", providerInstanceId: "other"});
  assert.deepEqual(await scan(60_000), ["AI 對話停住 · CatOS\n額度用完停住 · 1 分鐘 · AGY-A"]);
  data.list = [{...data.list[0], threadId: "older"}];
  assert.equal((await scan(300_001)).length, 1);
});

test("normal completion silent, error text alone never establishes quota", async t => {
  const { data, scan } = harness(t);
  data.list[0].status = "completed";
  data.show = { thread: {}, error: credits };
  assert.deepEqual(await scan(), []);
  data.list[0].status = "failed";
  assert.match((await scan())[0], /停住了/);
});

test("no free text in either channel or persisted jobs, even with the review's fake passwords", async t => {
  let quiet = true;
  const { data, scan, noticePath, desktopCalls, flushAll, discordCalls } = harness(t, {quiet: () => quiet, alias: "", project: ""});
  const secret = "密碼 FAKE123 password=FAKE VALUE --password FAKE!123 password=FAKE,VALUE C:\\my files\\x";
  Object.assign(data.list[0], { title: secret, model: secret, projectName: secret, providerInstanceId: secret, threadId: secret });
  data.show = { thread: {}, error: secret, messages: [{text: secret}] };
  await scan();
  assert.doesNotMatch(readFileSync(noticePath, "utf8"), /FAKE|files|VALUE/);
  quiet = false;
  await flushAll(60_000);
  assert.equal(discordCalls[0].payload.content, "AI 對話停住 · 其他專案\n停住了 · 不到 1 分鐘 · 未命名帳號");
  assert.doesNotMatch(JSON.stringify(desktopCalls), /FAKE|files|VALUE/);
});

test("startup show failure changes nothing, then B and C notify once each across empty lists and errors", async t => {
  const { data, scan, noticePath } = harness(t);
  data.list[0].status = "waiting";
  data.list[0].updatedAt = iso(-1000);
  data.readError = "show";
  await scan();
  assert.throws(() => readFileSync(noticePath), {code:"ENOENT"});
  data.readError = "";
  data.list[0].updatedAt = iso(2000);
  data.show = { thread: {pendingQuestionRequestIds:["B"]} };
  assert.match((await scan(3000))[0], /等你回答/);
  const saved = readFileSync(noticePath, "utf8");
  data.readError = "list";
  await scan(4000);
  assert.equal(readFileSync(noticePath, "utf8"), saved);
  data.readError = "";
  const th = data.list.pop();
  await scan(5000);
  data.list.push(th);
  assert.equal((await scan(6000)).length, 1);
  data.show.thread.pendingQuestionRequestIds = ["C"];
  assert.equal((await scan(7000)).length, 2);
  th.providerInstanceId = "another";
  assert.equal((await scan(8000)).length, 3);
  th.latestRunId = "run-2";
  assert.equal((await scan(9000)).length, 4);
});

test("restart after missed scan catches current stall, successful receipts survive restart", async t => {
  const a = harness(t);
  a.data.list = [];
  await a.scan();
  a.data.readError = "list";
  await a.scan(2000);
  const b = harness(t, { directory: a.dir });
  b.data.list[0].updatedAt = iso(1500);
  b.data.show = {thread:{}};
  assert.equal((await b.scan(3000)).length, 1);
  const c = harness(t, { directory: a.dir });
  c.data.list = b.data.list;
  c.data.show = b.data.show;
  assert.deepEqual(await c.scan(4000), []);
  assert.equal(c.desktopCalls.length, 0);
});

test("503 is not a receipt, restart retries only the missing channel", async t => {
  const a = harness(t, {reply: () => new Response("", {status:503})});
  a.data.show = {thread:{}};
  await a.scan();
  const state = JSON.parse(readFileSync(a.noticePath));
  assert.deepEqual(Object.keys(state.sent), ["desktop" + a.discordCalls[0].payload.nonce]);
  const b = harness(t, {directory:a.dir});
  b.data.show = a.data.show;
  assert.equal((await b.scan(4000)).length, 1);
  assert.equal(b.desktopCalls.length, 0);
  assert.equal((await b.scan(5000)).length, 1);
});

test("old stalls stay silent, timeout belongs to active child, panel keeps title and duration", async t => {
  const { data, scan, monitor } = harness(t);
  assert.equal(resolveSilentThresholdMs({}), 720_000);
  assert.equal(resolveSilentThresholdMs({DESKCAT_STALL_SILENT_MINS:"15"}), 900_000);
  assert.equal(formatStallDuration(4_200_000), "1 小時 10 分");
  data.list[0].updatedAt = iso(-1000);
  data.list.push(mkThread({threadId:"parent",blockedOnThreadWait:true}), mkThread({threadId:"child",parentThreadId:"parent"}));
  assert.deepEqual(await scan(), []);
  assert.equal((await scan(DEFAULT_SILENT_THRESHOLD_MS)).length, 1);
  const view = monitor.decorate({attention:[],running:[]});
  assert.equal(view.running[0].thread_id, "parent");
  assert.equal(view.attention[1].title, "修正結帳頁閃退");
  assert.equal(view.attention[1].stall_reason, "silent_timeout");
});

test("pending approval and alert switch", async t => {
  const { data, scan } = harness(t);
  data.list[0].status = "waiting";
  data.show = {thread:{}, pendingRequests:[{kind:"approval",requestId:"A"}]};
  data.enabled = false;
  assert.deepEqual(await scan(), []);
  data.enabled = true;
  assert.match((await scan())[0], /等你允許/);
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
        onStalls: (notice) => out.notices.notify(notice),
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
      await monitor.scanOnce();
      await out.flushAll();

      assert.equal(out.discordCalls.length, 0);
      assert.equal(out.desktopCalls.length, 1);
      assert.match(out.desktopCalls[0].body, /停住了/);
      assert.doesNotMatch(out.desktopCalls[0].body, /修正結帳頁閃退/);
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
      onStalls: (notice) => out.notices.notify(notice),
      t3Runner: async (args) => {
        if (args[1] === "list") {
          return [mkThread({ status, title: "假端點整合測試", updatedAt: new Date(out.getNow()).toISOString() })];
        }
        return { thread: mkThread({ status, lastErrorClass: "usage_limit" }), error: "Individual quota reached", pendingRequests: [] };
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
    assert.doesNotMatch(received[0].body.content, /假端點整合測試/);
    assert.match(received[0].body.content, /額度用完停住/);
    assert.match(received[0].body.content, /AGY-A/);
    assert.equal(out.desktopCalls.length, 1);
  } finally {
    out.cleanup();
    await new Promise((resolve) => server.close(resolve));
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
      onStalls: (n) => out.notices.notify(n),
      t3Runner: async (args) => {
        if (args[1] === "list") return [mkThread({ status, updatedAt: iso(1), title: "重試與勿擾測試" })];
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

test("an unavailable project does not block a healthy project or commit a partial scan", async t => {
  const out = makeFakeOutlet();
  t.after(out.cleanup);
  const monitor = createStallMonitor({
    projects: ["offline", "broken", "healthy"], nowFn: out.getNow, onStalls: out.notices.notify,
    t3Runner: async args => {
      if (args[1] === "show" || args[3] === "offline") throw Error("offline");
      const th = mkThread({threadId: args[3], status: "failed", lastErrorClass: "usage_limit", updatedAt: iso(0)});
      return args[3] === "broken" ? [th, mkThread({status:"waiting"})] : [th];
    },
  });
  await monitor.scanOnce();
  await out.flushAll();
  assert.equal(out.discordCalls.length, 1);
  assert.match(out.discordCalls[0].payload.content, /healthy/);
});

test("a classified provider failure takes precedence over a zero balance", async t => {
  const { data, scan } = harness(t);
  data.zero = true;
  data.show = {thread:{lastErrorClass:"provider_error"}};
  assert.match((await scan())[0], /停住了/);
});

test("archived, settled and snoozed threads never trigger, repeated scans keep one receipt per channel", async t => {
  const {data,scan,desktopCalls} = harness(t);
  data.list = ["archived", "settled", "snoozed"].map(flag => ({...data.list[0], threadId:flag, [flag]:true}));
  data.list.push(mkThread({status:"failed",updatedAt:iso(0),lastErrorClass:"usage_limit"}));
  assert.equal((await scan()).length, 1);
  assert.equal((await scan(2000)).length, 1);
  assert.equal(desktopCalls.length, 1);
});
