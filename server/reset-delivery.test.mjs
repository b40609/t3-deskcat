import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildQuota } from "./quota-smart.mjs";
import { collectResets, formatResets } from "./reset-notices.mjs";
import { createResetDelivery, discordReceiver } from "./reset-delivery.mjs";

const channel = "123456789012345678";
const id = "234567890123456789";
const env = { DESKCAT_PHONE_ENABLED: "1", DESKCAT_DISCORD_TOKEN: "fixture-only",
  DESKCAT_DISCORD_CHANNEL: channel, DESKCAT_PHONE_ALIASES: "Kai,Anne,ava" };
const t = 1798400000;
const account = (n, value = 100, updatedAt = t, resetAt = t + 7200) => ({
  id: "codex:" + n, name: "private@example.test", provider: "codex", status: "ok", updatedAt,
  primaryWindows: ["5h", "Wk"].map(label => ({ label, remainingPercent: value, resetAt })),
});
const accounts = ["Kai", "Anne", "ava", "secret-project", "private@example.test"].map((alias, n) =>
  ({ ...account(n), alias }));
const settings = { accountPrefs: Object.fromEntries(accounts.map(a => [a.id, { alias: a.alias }])) };
const items = (n, labels = ["5h", "Wk"]) => collectResets(accounts, settings, { pending_resets: {} }, t, {
  events: labels.map(label => ({ id: accounts[n].id, label, oldResetAt: t + 3600, after: 100 })),
});

function fixture(overrides = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "deskcat-delivery-")), "queue.json");
  const calls = [], toasts = [], logs = [];
  let time = 100000, timer;
  const request = async (url, init) => {
    const data = JSON.parse(init.body);
    calls.push({ url, ...init, data });
    return Response.json({ id, content: data.content });
  };
  function start(options = {}) {
    timer = null;
    return createResetDelivery({
      path, now: () => time, log: line => logs.push(line),
      schedule(fn, delay) { timer = { fn, at: time + delay, unref() { return this; } }; return timer; },
      cancel() { timer = null; },
      desktop: async (...args) => { toasts.push(args); },
      phone: discordReceiver(env, request), quiet: () => false, enabled: () => true,
      ...overrides, ...options,
    });
  }
  const advance = async ms => {
    const end = time + ms;
    let count = 0;
    while (timer && timer.at <= end) {
      assert.ok(++count < 100, "timer should settle");
      time = timer.at;
      timer.fn();
      await new Promise(resolve => setImmediate(resolve));
    }
    time = end;
  };
  return { path, calls, toasts, logs, start, advance, enqueue: start(), offline(ms) { time += ms; timer = null; } };
}

test("重播 0/30/60 秒九筆雙窗，第一則最多等五秒，後到只編輯同一則，重開不重送", async () => {
  const f = fixture();
  const first = [...items(0), ...items(1)];
  f.enqueue(first);
  await f.advance(4999);
  assert.equal(f.calls.length, 0);
  await f.advance(1);
  assert.match(f.calls[0].data.content, /GPT 補滿：Kai、Anne（5 小時 100%），Kai、Anne（每週 100%）/);
  assert.equal(f.calls[0].data.enforce_nonce, true);
  assert.deepEqual(f.calls[0].data.allowed_mentions, { parse: [] });
  assert.equal(f.calls[0].redirect, "error");
  await f.advance(25000);
  f.enqueue([...items(2), ...items(3, ["Wk"])]);
  await f.advance(30000);
  const restart = f.start();
  restart(items(4));
  await f.advance(60000);
  restart(first);
  await f.advance(6000);
  assert.deepEqual(f.calls.map(c => c.method), ["POST", "PATCH", "PATCH"]);
  assert.ok(f.calls.slice(1).every(c => c.url.endsWith("/messages/" + id)));
  assert.match(f.calls[2].data.content, /ava/);
  assert.doesNotMatch(f.calls[2].data.content, /example|secret|codex:|fixture-only|@/);
  assert.doesNotMatch(readFileSync(f.path, "utf8"), /example|fixture-only|codex:|123456789012345678/);
  assert.deepEqual(f.toasts.map(c => c[2].silent), [false, true, true]);
  assert.equal(new Set(f.toasts.map(c => c[2].tag)).size, 1);
});

test("明確開啟才取用設定，缺少設定不發送，預設不曝光原名", async () => {
  assert.equal(discordReceiver({ get DESKCAT_DISCORD_TOKEN() { assert.fail(); } }), null);
  assert.throws(() => discordReceiver({ ...env, DESKCAT_DISCORD_CHANNEL: "../other" }));
  const f = fixture({ phone: null });
  f.enqueue(items(0));
  await f.advance(10000);
  assert.equal(f.calls.length, 0);
  assert.equal(f.toasts.length, 1);
  assert.doesNotMatch(formatResets(items(0), new Set()), /Kai/);
  assert.doesNotMatch(formatResets(items(4)), /private/);
});

test("假 Discord 模擬回覆遺失、限流、重開，用同一 nonce 重試，Windows 不受影響", async () => {
  const nonces = [], accepted = new Set();
  const phone = discordReceiver(env, async (_, init) => {
    const { nonce, content } = JSON.parse(init.body);
    nonces.push(nonce);
    if (nonces.length === 2) return new Response("", { status: 429, headers: { "retry-after": "9" } });
    accepted.add(nonce);
    if (nonces.length === 1) throw Error("fixture-only");
    return Response.json({ id, content });
  });
  const f = fixture({ phone });
  f.enqueue(items(0));
  await f.advance(7000);
  f.start();
  await f.advance(8999);
  assert.equal(nonces.length, 2);
  await f.advance(1);
  assert.equal(nonces.length, 3);
  assert.equal(accepted.size, 1);
  assert.equal(f.toasts.length, 1);
  assert.match(f.logs.join(" "), /transport retry 1.*429 retry 2.*accepted/);
  assert.doesNotMatch(f.logs.join(" "), /fixture-only|Kai/);
});

test("傳送期間補併，新資料接續 PATCH，認證失敗不重建訊息", async () => {
  let finish;
  const methods = [];
  const f = fixture({ phone: discordReceiver(env, async (_, init) => {
    methods.push(init.method);
    if (init.method === "POST") return new Promise(resolve => { finish = resolve; });
    return new Response("", { status: 401 });
  }) });
  f.enqueue(items(0));
  await f.advance(5000);
  f.enqueue(items(1));
  finish(Response.json({ id, content: "older" }));
  await new Promise(resolve => setImmediate(resolve));
  await f.advance(10000);
  f.enqueue(items(2));
  await f.advance(10000);
  assert.deepEqual(methods, ["POST", "PATCH"]);
  assert.ok(f.logs.includes("reset phone 401 stopped"));
});

test("勿擾延後、關閉重置取消、失敗有上限", async () => {
  let quiet = true, enabled = true;
  const f = fixture({ quiet: () => quiet, enabled: () => enabled });
  f.enqueue(items(0));
  await f.advance(5000);
  assert.equal(f.calls.length, 0);
  quiet = false;
  await f.advance(60000);
  assert.equal(f.calls.length, 1);
  f.enqueue(items(1));
  enabled = false;
  await f.advance(1000);
  assert.equal(f.calls.length, 1);
  const bad = fixture({ phone: discordReceiver(env, async () => new Response("", { status: 503 })) });
  bad.enqueue(items(0));
  await bad.advance(100000);
  assert.equal(bad.logs.filter(l => l.includes("503")).length, 4);
  assert.equal(bad.toasts.length, 1);
});

test("回執不明時離線超過重試期限，重開不再 POST，換頻道也不補送舊訊息", async () => {
  for (const changed of [false, true]) {
    const f = fixture({ phone: discordReceiver(env, async () => { throw Error("lost reply"); }) });
    f.enqueue(items(0));
    await f.advance(5000);
    f.offline(changed ? 3000 : 100000);
    f.start({ phone: discordReceiver(changed ? { ...env, DESKCAT_DISCORD_CHANNEL: id } : env, assert.fail) });
    await f.advance(10000);
    assert.equal(f.logs.filter(l => l.includes("transport")).length, 1);
    assert.ok(f.logs.includes("reset phone cancelled or expired"));
  }
});

test("損壞佇列無法啟動定時器，仍能送出下一波", async () => {
  const f = fixture();
  f.enqueue(items(0));
  const corrupt = JSON.parse(readFileSync(f.path, "utf8"));
  corrupt.waves[0].phone = "invalid";
  writeFileSync(f.path, JSON.stringify(corrupt));
  f.start()(items(1));
  await f.advance(5000);
  assert.ok(f.logs.includes("reset queue unreadable"));
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0].data.content, /Anne/);
});

test("預告保留提醒階段，不外送原文、來源與原名，和真正的重置各一則", async () => {
  const q = buildQuota(accounts, null, t, 0, {});
  const alerts = [...q.alerts, ["email@example.test", "https://private.test",
    { key: "pending:https://private.test", stage: 0, provider: "codex" }]];
  const ids = new Map(q.doc.accounts.map((a, i) => [a.accountId, accounts[i].id]));
  const preview = collectResets(accounts, settings, { pending_resets: {} }, t, { alerts, ids });
  const f = fixture();
  f.enqueue([...preview, ...items(0)]);
  await f.advance(5000);
  assert.equal(f.calls.length, 2);
  const content = f.calls.map(c => c.data.content).join(" ");
  assert.match(content, /重置預告（6 小時內）.*Kai/);
  assert.match(content, /時間待確認/);
  assert.match(content, /補滿/);
  assert.doesNotMatch(content, /@|http|secret|private|加派/);
});

test("到期先等新讀數，雙窗只確認一次，隱藏、停用和快取都不會報補滿", () => {
  const ns = { pending_resets: {} };
  const run = (a, s = settings) => collectResets([a], s, ns, t, {});
  const before = account(0, 60, t - 30, t);
  assert.deepEqual(collectResets([before], settings, ns, t - 30), []);
  assert.deepEqual(run(before), []);
  assert.deepEqual(run({ ...account(0), awaitingConfirmation: true }), []);
  assert.deepEqual(run({ ...account(0), status: "stale" }), []);
  assert.deepEqual(run(account(0), { accountPrefs: { "codex:0": { hidden: true } } }), []);
  const confirmed = run(account(0));
  assert.equal(confirmed.length, 2);
  assert.match(formatResets(confirmed), /補滿/);
  assert.deepEqual(run(account(0)), []);
  run(account(0, 90, t));
  assert.deepEqual(run(account(0), { notifyOnReset: false }), []);
  assert.deepEqual(ns.pending_resets, {});
});

test("提前重置由實際 quota 事件觸發，不把 99% 說成補滿", () => {
  const before = account(0, 50, t - 30, t + 1800);
  const next = account(0, 99);
  const q = buildQuota([next], buildQuota([before], null, t - 30, 0, {}).doc, t, 0, {});
  const observed = collectResets([next], settings, { pending_resets: {} }, t, q);
  assert.equal(observed.length, 2);
  assert.match(formatResets(observed), /額度重置.*99%/);
  assert.doesNotMatch(formatResets(observed), /補滿/);
});
