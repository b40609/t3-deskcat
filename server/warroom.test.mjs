import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildView, refreshWarRoom, runCollector, safeOpenUrl, WarRoomReader } from "./warroom.mjs";

const V2 = {
  schema_version: 2,
  generated_at: "2026-12-01T01:00:00Z",
  attention_queue: [
    {
      kind: "needs_me",
      project_id: "deskcat",
      project_name: "t3-deskcat",
      thread_id: "th-1",
      title: "M1 實作",
      is_mainline: true,
      status_tag: "【等你決定】",
      reason: "等你回答",
      provider_instance_id: "claude_ryan",
      model: "claude-opus-5-5",
      updated_at: "2026-12-01T00:59:00Z",
      open_url: "t3://thread/th-1",
    },
    { kind: "harvestable", project_id: "omnikit", project_name: "OmniKit", thread_id: "th-2", title: "收尾", open_url: "javascript:alert(1)" },
    { kind: "bogus", project_id: "x", thread_id: "th-3" },
  ],
  running_threads: [{ project_id: "catos", project_name: "CatOS", thread_id: "th-9", title: "跑測試", provider_instance_id: "codex", model: "gpt", updated_at: "x", open_url: "http://127.0.0.1:3773/t/th-9" }],
  sick_threads: [{ thread_id: "s1" }, { thread_id: "s2" }],
};

const V1 = {
  generated_at: "2026-12-01T00:00:00Z",
  projects: [
    { id: "a", name: "Alpha", lane: "blocked_on_me", block_reasons: ["2 件等你決定"], last_activity_at: "t1", t3: { primary_url: "https://example.com/a" } },
    { id: "b", lane: "ready_to_settle", settle_reasons: [], t3: {} },
    { id: "c", name: "Gamma", lane: "active", t3: { primary_url: "http://localhost.evil.com/" } },
    { id: "d", name: "Delta", lane: "parked" },
  ],
};

function tmp() {
  return mkdtempSync(join(tmpdir(), "deskcat-warroom-"));
}

const work = { ...V2.attention_queue[0], kind:"running", model:"gpt-6", provider_instance_id:"codex:b", open_url:null };
const valid = { ...V2, running_threads:[work], sick_threads:[{...work,kind:"sick",item_count:18}],
  deferred_threads:[{...work,kind:"deferred"}],
  attention_queue:[{...work,kind:"needs_me",thread_id:"",model:"",provider_instance_id:""}] };

test("validate raw v2 thread lists, including optional lists and project-only attention",()=>{
  assert.equal(buildView(valid).running_complete,true);
  const invalid = [
    [null], [{}, "bad"], [{model:"gpt-6",provider_instance_id:"codex:b"},null],
    [work,null], [work,[]], [{...work,kind:"needs_me"}], [{...work,thread_id:" "}],
    [{...work,model:"",provider_instance_id:" "}], [{...work,model:42}], [{...work,provider_instance_id:{}}],
    [{...work,is_mainline:"false"}], [{...work,open_url:false}], [{...work,project_id:5}],
    ...Object.keys(work).map(key=>[Object.fromEntries(Object.entries(work).filter(([k])=>k!==key))])
  ];
  for(const running_threads of invalid)
    assert.equal(buildView({...valid,running_threads}).running_complete,false,JSON.stringify(running_threads));
  for(const key of ["attention_queue","deferred_threads","sick_threads"]) {
    for(const rows of [null,[...valid[key],{}],[null],[work],[{...valid[key][0],model:5}]])
      assert.equal(buildView({...valid,[key]:rows}).running_complete,false,key);
  }
  assert.equal(buildView({...valid,running_threads:[]}).running_complete,true);
  const {item_count,...sick}=valid.sick_threads[0];
  assert.equal(buildView({...valid,attention_queue:[sick]}).running_complete,true);
  for(const count of [undefined,null,"18",-1])
    assert.equal(buildView({...valid,sick_threads:[{...sick,item_count:count}]}).running_complete,false);
});

test("one stuck read times out, is aborted and cannot replace newer cache on late completion",async()=>{
  let release,signal,calls=0;
  const reader=new WarRoomReader({timeoutMs:35,delayMs:1,readFile:(_,options)=>{
    calls++;
    if(calls===1) {
      signal=options?.signal;
      return new Promise(resolve=>{release=resolve;});
    }
    if(calls===2) return JSON.stringify({...valid,running_threads:[]});
    throw new Error("disk");
  }});
  const views=await Promise.all(Array.from({length:12},()=>reader.read()));
  assert.equal(calls,1);
  assert.ok(views.every(v=>!v.present && /逾時/.test(v.error)));
  assert.ok(signal.aborted);
  assert.equal((await reader.read()).running_complete,true);
  release(JSON.stringify(valid));
  await new Promise(resolve=>setImmediate(resolve));
  const stale=await reader.read();
  assert.equal(stale.stale,true);
  assert.deepEqual(stale.running,[]);
});

test("a permanently unresponsive filesystem cannot accumulate reads",async()=>{
  let calls=0;
  const reader=new WarRoomReader({timeoutMs:20,readFile:()=>{calls++; return new Promise(()=>{});}});
  for(let n=0;n<8;n++) assert.equal((await reader.read()).present,false);
  assert.equal(calls,2);
});

test("v2 queue maps attention, running, sick and filters unknown kinds", () => {
  const v = buildView(V2);
  assert.equal(v.present, true);
  assert.equal(v.schema_version, 2);
  assert.equal(v.unsupported_schema, false);
  assert.deepEqual(v.attention.map((a) => a.kind), ["needs_me", "harvestable"]);
  assert.equal(v.attention[0].open_url, "t3://thread/th-1");
  assert.equal(v.attention[0].is_mainline, true);
  assert.equal(v.attention[1].open_url, null, "javascript: must be dropped");
  assert.equal(v.running.length, 1);
  assert.equal(v.running[0].kind, "running");
  assert.equal(v.running[0].open_url, "http://127.0.0.1:3773/t/th-9");
  assert.equal(v.sick_count, 2);
});

test("v1 snapshot falls back to project lanes", () => {
  const v = buildView(V1);
  assert.equal(v.schema_version, 1);
  assert.deepEqual(
    v.attention.map((a) => [a.kind, a.project_name, a.reason, a.open_url]),
    [
      ["needs_me", "Alpha", "2 件等你決定", "https://example.com/a"],
      ["harvestable", "b", "可收尾", null],
    ],
  );
  assert.deepEqual(v.running.map((r) => [r.project_name, r.open_url]), [["Gamma", null]]);
  assert.equal(v.attention[0].thread_id, "");
  assert.equal(v.attention[0].title, "Alpha");
  assert.equal(v.attention[0].updated_at, "t1");
});

test("schema_version above 2 is flagged but still rendered", () => {
  const v = buildView({ ...V2, schema_version: 3 });
  assert.equal(v.unsupported_schema, true);
  assert.equal(v.attention.length, 2);
});

test("open_url allowlist blocks injection", () => {
  const ok = ["https://t3.example/x", "http://127.0.0.1", "http://127.0.0.1:8765/p", "http://localhost/x?y#z", "t3://thread/1", "t3-thread://abc"];
  for (const u of ok) assert.equal(safeOpenUrl(u), u, u);
  const bad = [
    "http://127.0.0.1.evil.com/",
    "http://localhost@evil.com",
    "http://localhost.evil.com",
    "http://example.com",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "file:///C:/Windows/system32/calc.exe",
    "ms-settings:",
    "data:text/html,<b>x</b>",
    "https://ok.com/a b",
    "https://ok.com/\nx",
    "t3://x\u0000",
    "t3://",
    "t3-thread://",
    "https://",
    "https:///x",
    "",
    null,
    42,
  ];
  for (const u of bad) assert.equal(safeOpenUrl(u), null, String(u));
});

test("missing snapshot.json hides the card", async () => {
  const dir = tmp();
  try {
    const r = new WarRoomReader({ path: join(dir, "snapshot.json") });
    const v = await r.read();
    assert.equal(v.present, false);
    assert.equal(v.error, null);
    assert.deepEqual(v.attention, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("locked file retries 3 times then serves the last good snapshot as stale", async () => {
  const dir = tmp();
  const path = join(dir, "snapshot.json");
  try {
    writeFileSync(path, JSON.stringify(V2));
    let calls = 0;
    let locked = false;
    const reader = new WarRoomReader({
      path,
      delayMs: 1,
      readFile: (p) => {
        calls++;
        if (locked) throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
        return JSON.stringify(V2);
      },
    });
    const first = await reader.read();
    assert.equal(first.stale, false);
    assert.equal(first.attention.length, 2);

    locked = true;
    calls = 0;
    const second = await reader.read();
    assert.equal(calls, 3, "retries exactly 3 times");
    assert.equal(second.present, true);
    assert.equal(second.stale, true);
    assert.equal(second.attention.length, 2, "keeps last good content");
    assert.match(second.error, /EBUSY/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("truncated JSON mid-write recovers on retry", async () => {
  const dir = tmp();
  const path = join(dir, "snapshot.json");
  try {
    writeFileSync(path, "{}");
    let n = 0;
    const reader = new WarRoomReader({
      path,
      delayMs: 1,
      readFile: () => (++n < 3 ? '{"schema_version":2,"attention_q' : JSON.stringify(V2)),
    });
    const v = await reader.read();
    assert.equal(n, 3);
    assert.equal(v.stale, false);
    assert.equal(v.attention.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("unreadable with no previous good snapshot reports error without crashing", async () => {
  const dir = tmp();
  const path = join(dir, "snapshot.json");
  try {
    writeFileSync(path, "not json");
    const v = await new WarRoomReader({ path, delayMs: 1 }).read();
    assert.equal(v.present, false);
    assert.ok(v.error);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("refresh without collector reports a message and still returns the view", async () => {
  const dir = tmp();
  const path = join(dir, "snapshot.json");
  try {
    writeFileSync(path, JSON.stringify(V1));
    const res = await refreshWarRoom(new WarRoomReader({ path }), { candidates: [join(dir, "missing.py")] });
    assert.equal(res.refresh.ok, false);
    assert.match(res.refresh.message, /collector/);
    assert.equal(res.present, true);
    assert.equal(res.attention.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("UTF-8 BOM snapshot parses cleanly", async () => {
  const dir = tmp();
  const path = join(dir, "snapshot.json");
  try {
    writeFileSync(path, `\uFEFF${JSON.stringify(V2)}`);
    const v = await new WarRoomReader({ path }).read();
    assert.equal(v.present, true);
    assert.equal(v.attention.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collector spawn failure is reported, not thrown", async () => {
  const dir = tmp();
  try {
    const fake = join(dir, "collector.py");
    writeFileSync(fake, "");
    const res = await runCollector({ candidates: [fake], uv: join(dir, "no-such-uv.exe"), timeoutMs: 2000 });
    assert.equal(res.ok, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
