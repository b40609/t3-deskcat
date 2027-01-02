import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createFullNotices } from "./full-notices.mjs";
import { digest, discordReceiver, testPhone } from "./discord-full.mjs";
import { parseCodexWindow } from "./providers.mjs";
import { parseQuotaGroups } from "./antigravity-cli.mjs";
import { saveOfficialAntigravityObservation, readAntigravityObservation } from "./agy-observation.mjs";
import { QuotaCache } from "./quota-cache.mjs";

const config = { DESKCAT_PHONE_ENABLED: "1", DESKCAT_DISCORD_CHANNEL: "123456789012345678",
  DESKCAT_DISCORD_TOKEN: "fixture-only", DESKCAT_PHONE_ALIASES: "Kai,Anne,ava" };
const settings = { accountPrefs: { a:{alias:"Kai"}, b:{alias:"Anne"}, c:{alias:"ava"}, d:{alias:"private-project"} } };
const account = (id, percent, updatedAt, extra = {}) => ({
  id, name: "private@example.test", provider: "codex", status: "ok", updatedAt,
  primaryWindows: ["5h","Wk"].map(label => parseCodexWindow({ used_percent: 100 - percent, reset_at: 99999 }, label, updatedAt)),
  ...extra,
});
const success = () => Response.json({id:"123456789012345679"});

function fixture(reply = success, options = {}) {
  const path = join(mkdtempSync(join(tmpdir(), "full-notice-")), "state.json");
  const calls = [], logs = [], desktop = [];
  let now = 100000, timer, service;
  const phone = discordReceiver(config, async (_, init) => {
    const data = JSON.parse(init.body);
    const disk = JSON.parse(readFileSync(path, "utf8"));
    calls.push({ data, now, method:init.method, disk });
    return reply(calls.length);
  });
  function start(receiver = phone) {
    timer = null;
    service = createFullNotices({
      path, phone:receiver, desktop: async (_, body) => desktop.push(body),
      now: () => now, quiet: () => false, enabled: () => true, log: m => logs.push(m),
      schedule(fn, delay) { timer = { fn, at:now + delay, unref() {} }; return timer; },
      cancel() { timer = null; }, ...options,
    });
  }
  start();
  async function advance(ms = 0) {
    const end = now + ms;
    await service.flush();
    let count = 0;
    while (timer && timer.at <= end) {
      assert.ok(++count < 100);
      now = timer.at;
      timer.fn();
      await service.flush();
      await new Promise(resolve => setImmediate(resolve));
      await service.flush();
      await new Promise(resolve => setImmediate(resolve));
    }
    now = end;
  }
  const update = (...rows) => service.update(rows, settings, rows.length ? Math.max(...rows.map(r => r.updatedAt)) : 15);
  return { calls, logs, desktop, path, update, advance, status: () => service.status(),
    reboot(ms = 0, receiver) { now += ms; start(receiver); } };
}

test("先寫入磁碟再送，每個帳號一則，雙窗同時補滿只送一次，重開不重複", async () => {
  const f = fixture();
  const rows = (percent, at) => ["a","b","c"].map(id => account(id, percent, at));
  f.update(...rows(35, 100));
  f.update(...rows(99, 220));
  await f.advance();
  assert.equal(f.calls.length, 0);
  f.update(...rows(100, 340));
  await f.advance();
  f.reboot();
  f.update(...rows(100, 370));
  await f.advance();
  assert.deepEqual(f.calls.map(c => c.data.content), ["Kai 補滿","Anne 補滿","ava 補滿"]);
  assert.deepEqual(f.desktop, ["Kai 補滿","Anne 補滿","ava 補滿"]);
  for (const {data, method, disk} of f.calls) {
    assert.equal(method, "POST");
    assert.ok(disk.jobs.some(j => j.nonce === data.nonce && j.channel === "phone"));
    assert.equal(data.enforce_nonce, true);
    assert.deepEqual(data.allowed_mentions.parse, []);
    assert.doesNotMatch(JSON.stringify(disk), /fixture-only|example|123456789012345678/);
  }
});

test("寫入失敗時不送，磁碟恢復才送", async () => {
  let failed = true;
  const f = fixture(success, { write: async (path, data) => {
    if (failed) throw Error("disk full");
    await writeFile(path, data);
  } });
  f.update(account("a", 20, 10));
  f.update(account("a", 100, 20));
  await f.advance(8000);
  assert.equal(f.calls.length, 0);
  assert.equal(f.desktop.length, 0);
  assert.match(f.status(), /寫入失敗/);
  failed = false;
  await f.advance(2000);
  assert.equal(f.calls.length, 1);
  assert.equal(f.desktop.length, 1);
  assert.equal(f.status(), "");
});

test("首次已滿、過期、等確認、0%、阻擋、四捨五入和帳號身分切換不誤送", async () => {
  const f = fixture();
  f.update(account("a", 100, 10));
  f.update(account("a", 0, 20));
  f.update(account("a", 0, 30));
  f.update(account("a", 99.6, 40));
  f.update(account("a", 100, 50, {awaitingConfirmation:true}));
  f.update(account("a", 100, 60, {status:"stale"}));
  f.update(account("a", 100, 70, {dispatchBlock:"工作區點數用完"}));
  f.update(account("a", 100, 80, {name:"other"}));
  await f.advance();
  assert.equal(f.calls.length, 0);
});

test("沒有截止時間也能偵測，未核准的別名不外送", async () => {
  const f = fixture();
  for (const value of [55,100]) f.update(account("d", value, value, {
    primaryWindows:[{label:"Wk",remainingPercent:value,resetAt:null}],
  }));
  await f.advance();
  assert.deepEqual(f.calls.map(c=>c.data.content), ["有帳號補滿"]);
});

test("斷網和 503 跨重開延續重試，沿用識別碼", async () => {
  for (const kind of ["network","503"]) {
    const f = fixture(n => {
      if (n > 4) return success();
      if (kind === "503") return new Response("", {status:503});
      throw Object.assign(Error("fixture-only"), {cause:{code:"ENOTFOUND"}});
    });
    f.update(account("a", 10, 10));
    f.update(account("a", 100, 20));
    await f.advance(30000);
    f.reboot(300000);
    await f.advance();
    assert.equal(f.calls.length,5);
    assert.equal(new Set(f.calls.map(c => c.data.nonce)).size,1);
    assert.equal(f.desktop.length,1);
    assert.equal(f.status(),"");
    assert.doesNotMatch(f.logs.join(),/fixture-only/);
  }
});

test("429 遵守標頭或 JSON 等待時間", async () => {
  for (const seconds of [45,95]) {
    const f = fixture(n => n === 1 ? Response.json({retry_after:45},
      {status:429, headers:seconds === 95 ? {"retry-after":"95"} : {}}) : success());
    f.update(account("a", 15, 10));
    f.update(account("a", 100, 20));
    await f.advance(seconds * 1000 - 1);
    assert.equal(f.calls.length,1);
    await f.advance(1);
    assert.equal(f.calls.length,2);
  }
});

test("勿擾後補送，回覆遺失過久提示待確認", async () => {
  let quiet = true;
  const f = fixture(() => { throw Error("lost reply"); }, {quiet:()=>quiet});
  f.update(account("a", 10, 10));
  f.update(account("a", 100, 20));
  await f.advance(60000);
  assert.equal(f.calls.length,0);
  quiet = false;
  await f.advance(60000);
  f.reboot(180000);
  await f.advance();
  assert.equal(f.calls.length,1);
  assert.match(f.status(),/待確認/);
});

test("預設不讀憑證，手動測試只送固定文字", async () => {
  assert.equal(discordReceiver({get DESKCAT_DISCORD_TOKEN(){assert.fail();}}),null);
  assert.match(await testPhone(null),/未啟用/);
  const calls = [];
  assert.match(await testPhone(discordReceiver(config, async (_,init)=>{
    calls.push(JSON.parse(init.body).content);
    return success();
  })),/Discord 已接收/);
  assert.deepEqual(calls,["桌寵手機測試通知"]);
});

for (const scenario of ["用量已達上限", "續期", "暫時消失"]) {
  test(scenario + "後補滿仍通知", async () => {
    const f = fixture();
    const renewal = scenario === "續期";
    f.update(account("a", 0, 10, {
      dispatchBlock: scenario === "用量已達上限" ? scenario : null,
      identity: renewal ? ["same","10:42",false] : undefined,
    }));
    if (scenario === "暫時消失") f.update();
    f.update(account("a",100,20,{identity:renewal ? ["same","20:43",true] : undefined}));
    await f.advance();
    assert.equal(f.calls.length,1);
    assert.equal(f.desktop.length,1);
  });
}

test("未連線逾時超過兩分鐘後恢復", async () => {
  const f = fixture(n => {
    if (n === 1) throw new DOMException("connect","TimeoutError");
    return success();
  });
  f.update(account("a",10,10));
  f.update(account("a",100,20));
  await f.advance();
  f.reboot(180000);
  await f.advance();
  assert.equal(f.calls.length,2);
});

test("送達後寫入鎖定會補寫，重開不重送", async () => {
  let count = 0;
  const f = fixture(success,{write: async (path,json) => {
    if ([5,6].includes(++count)) throw Object.assign(Error(),{code:"EBUSY"});
    await writeFile(path,json);
  }});
  f.update(account("a",10,10));
  f.update(account("a",100,20));
  await f.advance(60000);
  f.reboot();
  await f.advance();
  assert.deepEqual([f.desktop.length,f.calls.length],[1,1]);
});

test("回執未知一天後清除", async () => {
  const f = fixture(()=>{ throw Error("lost"); });
  f.update(account("a",10,10));
  f.update(account("a",100,20));
  await f.advance(420000);
  assert.match(f.status(),/待確認/);
  f.reboot(86400000);
  await f.advance();
  assert.equal(f.status(),"");
});

test("官方觀測 99.6% 存取後仍未確認補滿", () => {
  const dir = mkdtempSync(join(tmpdir(),"observation-"));
  const {primary} = parseQuotaGroups({groups:[{displayName:"Gemini",
    buckets:[{bucketId:"gemini-5h",window:"5h",remainingFraction:0.996}]}]},1000);
  saveOfficialAntigravityObservation(dir,{id:"ag:a",status:"ok",updatedAt:1000,primaryWindows:primary,extraWindows:[]});
  assert.equal(readAntigravityObservation(dir,"ag:a","A",1000).primaryWindows[0].unconfirmedFull,true);
});

test("一直滿額，過期快取推算後再確認 100% 不誤送", async () => {
  const f = fixture();
  const cache = new QuotaCache({path:join(dirname(f.path), "q.json")});
  const full = updatedAt => account("a", 100, updatedAt, {
    provider:"claude", primaryWindows:[{label:"5h", resetAt:updatedAt + 100, remainingPercent:100}],
  });
  f.update(full(1000));
  const row = full(1200);
  cache.reconcile(row, null, 1200);
  f.update(cache.skipped("a", row, 1310));
  await f.advance();
  assert.equal(f.calls.length, 0);
  f.reboot();
  f.update(full(1400));
  await f.advance();
  assert.deepEqual([f.calls.length, f.desktop.length], [0, 0]);
});

test("舊檔未滿紀錄遇到推算滿額仍保留，確認後只送一次", async () => {
  const f = fixture();
  const row = account("a", 100, 30);
  const key = digest([row.provider, row.id, row.name, undefined]);
  const saved = { samples:{[key]:{"5h":{readAt:10, full:false, resetAt:15}}}, jobs:[] };
  await writeFile(f.path, JSON.stringify(saved));
  f.reboot();
  f.update(account("a", 100, 20, {
    primaryWindows:[{label:"5h", remainingPercent:100, resetAt:null, unconfirmedFull:true}],
  }));
  await f.advance();
  assert.equal(f.calls.length, 0);
  assert.deepEqual(JSON.parse(readFileSync(f.path, "utf8")), saved);
  f.update(row);
  await f.advance();
  assert.equal(f.calls.length, 1);
  f.reboot();
  f.update(account("a", 100, 40));
  await f.advance();
  assert.deepEqual([f.calls.length, f.desktop.length], [1, 1]);
});

test("過期快取未確認補滿", () => {
  const cache = new QuotaCache({path:join(mkdtempSync(join(tmpdir(),"cache-")),"q.json")});
  const row = account("a",30,1200,{provider:"claude",primaryWindows:[{label:"5h",resetAt:1300,remainingPercent:30}],extraWindows:[]});
  cache.reconcile(row,null,1200);
  assert.equal(cache.skipped("a",row,1310).primaryWindows[0].unconfirmedFull,true);
});

test("清除設定值前後空白", async () => {
  const receiver = discordReceiver({...config,DESKCAT_DISCORD_TOKEN:" demo\n"}, async (_,init)=>{
    assert.equal(init.headers.Authorization,"Bot demo");
    return success();
  });
  await receiver.test();
});

test("設定損壞期間保留原頻道工作並警告", async () => {
  const f = fixture(n=>n===1 ? new Response("",{status:503}) : success());
  f.update(account("a",10,10));
  f.update(account("a",100,20));
  await f.advance();
  f.reboot(10000,discordReceiver({...config,DESKCAT_DISCORD_CHANNEL:"bad"}));
  await f.advance();
  assert.match(f.status(),/設定/);
  f.reboot();
  await f.advance();
  assert.equal(f.calls.length,2);
});
