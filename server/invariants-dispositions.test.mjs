// 待決處置紀錄的屬性測試（aee49c4 的規則：只處置清單上的項目、同一個 requestId 重送不重複生效、
// 沒有配對的遠端一律 403），以及這一輪證實的反例：處置鍵用 "|" 串接卻沒跳脫，
// 專案代號或對話代號含 "|" 的兩個不同項目會算出同一個鍵，認領其中一個就蓋掉另一個的紀錄。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACTION_TOKEN_HEADER, DispositionStore, PAIRING_TTL_MS, dispositionKey } from "./dispositions.mjs";

const dir = mkdtempSync(join(tmpdir(), "deskcat-disp-inv-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
let serial = 0;
function newStore(now) {
  serial += 1;
  return new DispositionStore({ path: join(dir, `d${serial}.json`), pairingPath: join(dir, `p${serial}.json`), ...(now ? { now } : {}) });
}

/** 容易撞鍵的片段：分隔符號、百分號、已經長得像跳脫結果的字串。 */
const part = fc
  .array(fc.constantFrom("a", "b", "c", "|", "%", "%7C", "%25", "7C", ":", "專案", ""), { maxLength: 5 })
  .map((a) => a.join(""));
const triple = fc.tuple(fc.constantFrom("needs_me", "harvestable", "sick"), part, part);

test("屬性：不同的待決項目一定得到不同的鍵，而且鍵可以還原回原本的三段", () => {
  const unescape = (s) => s.replace(/%7C/g, "|").replace(/%25/g, "%");
  fc.assert(
    fc.property(triple, triple, (x, y) => {
      const kx = dispositionKey(...x);
      const ky = dispositionKey(...y);
      assert.equal(kx === ky, JSON.stringify(x) === JSON.stringify(y));
      const back = kx.split("|");
      assert.equal(back.length, 3);
      assert.deepEqual(back.map(unescape), x);
    }),
    { numRuns: 1000 },
  );
});

test("屬性：三段都不含 % 與 | 時，鍵和改動前完全一樣（舊紀錄不用搬）", () => {
  const plain = fc.string({ maxLength: 40 }).filter((s) => !/[%|]/.test(s));
  fc.assert(
    fc.property(fc.constantFrom("needs_me", "harvestable", "sick"), plain, plain, (kind, pid, tid) => {
      assert.equal(dispositionKey(kind, pid, tid), `${kind}|${pid}|${tid}`);
    }),
    { numRuns: 300 },
  );
});

test("回歸：代號含 | 的兩個不同項目各有各的紀錄，認領甲不會蓋掉乙", () => {
  const store = newStore();
  const queue = [
    { kind: "needs_me", project_id: "a|b", thread_id: "c", title: "甲" },
    { kind: "needs_me", project_id: "a", thread_id: "b|c", title: "乙" },
  ];
  const ctx = { isLoopback: true, attentionQueue: queue };
  const r1 = store.apply({ requestId: "req-00000001", action: "claim", kind: "needs_me", projectId: "a|b", threadId: "c" }, ctx);
  const r2 = store.apply({ requestId: "req-00000002", action: "follow_up", kind: "needs_me", projectId: "a", threadId: "b|c" }, ctx);
  assert.notEqual(r1.key, r2.key);
  assert.equal(r2.rev, 1, "乙是第一次被處置，不是接在甲的版本後面");
  const byTitle = Object.fromEntries(store.list({ isLoopback: true }).records.map((r) => [r.title, r.state]));
  assert.deepEqual(byTitle, { 甲: "claim", 乙: "follow_up" });
});

test("回歸：改動前寫下的舊鍵紀錄讀得到、清得掉，寫回去就是新鍵", () => {
  const store = newStore();
  const old = {
    key: "needs_me|a|b|c",
    kind: "needs_me",
    project_id: "a|b",
    thread_id: "c",
    title: "舊紀錄",
    state: "claim",
    state_label: "已認領",
    rev: 3,
    updated_at: "2026-12-01T00:00:00.000Z",
    by: "desktop",
  };
  const plainRec = { ...old, key: "sick|p|t", kind: "sick", project_id: "p", thread_id: "t", title: "一般紀錄" };
  writeFileSync(store.path, JSON.stringify({ version: 1, seq: 7, records: { [old.key]: old, [plainRec.key]: plainRec }, receipts: [] }));
  const listed = store.list({ isLoopback: true }).records;
  assert.deepEqual(listed.map((r) => r.key).sort(), ["needs_me|a%7Cb|c", "sick|p|t"]);
  assert.deepEqual(listed.find((r) => r.title === "一般紀錄"), plainRec);

  // 項目已經不在清單上，仍然可以撤銷自己留下的紀錄。
  const cleared = store.apply({ requestId: "req-clear-01", action: "clear", kind: "needs_me", projectId: "a|b", threadId: "c" }, { isLoopback: true, attentionQueue: [] });
  assert.equal(cleared.changed, true);
  assert.equal(cleared.rev, 3);
  const onDisk = JSON.parse(readFileSync(store.path, "utf8"));
  assert.deepEqual(Object.keys(onDisk.records), ["sick|p|t"]);
  assert.equal(onDisk.seq, 8);
});

// ---------------------------------------------------------------- 對照參考模型

const ITEMS = [
  { kind: "needs_me", project_id: "a|b", thread_id: "c" },
  { kind: "needs_me", project_id: "a", thread_id: "b|c" },
  { kind: "needs_me", project_id: "a%7Cb", thread_id: "c" },
  { kind: "needs_me", project_id: "a", thread_id: "" },
  { kind: "sick", project_id: "a|", thread_id: "" },
  { kind: "sick", project_id: "a", thread_id: "|" },
  { kind: "harvestable", project_id: "UAnalyze", thread_id: "mcp:launch:0f3a" },
].map((it, i) => ({ ...it, title: `項目 ${i}` }));

const opArb = fc.record({
  item: fc.integer({ min: 0, max: ITEMS.length - 1 }),
  action: fc.constantFrom("claim", "follow_up", "clear"),
  // 重送：指向先前第幾筆操作（取餘數），null 表示全新的 requestId。
  replayOf: fc.option(fc.nat({ max: 30 }), { nil: null, freq: 3 }),
  // 重送時改掉動作：同一個 requestId 用在別的處置上，要回 409。
  twist: fc.boolean(),
  onQueue: fc.boolean(),
});

test("屬性：任意一串認領、待跟進、撤銷與重送，結果都和參考模型一致", () => {
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 1, maxLength: 18 }), (ops) => {
      const store = newStore();
      const model = new Map(); // item index -> { state, rev }
      const sent = []; // { requestId, item, action, receipt }
      let seq = 0;
      ops.forEach((op, i) => {
        const prior = op.replayOf != null && sent.length ? sent[op.replayOf % sent.length] : null;
        const item = prior ? prior.item : op.item;
        const action = prior && !op.twist ? prior.action : op.action;
        const requestId = prior ? prior.requestId : `op-${String(i).padStart(4, "0")}-new`;
        const it = ITEMS[item];
        const args = { requestId, action, kind: it.kind, projectId: it.project_id, threadId: it.thread_id };
        const ctx = { isLoopback: true, attentionQueue: op.onQueue ? ITEMS : [] };
        const before = readFileSafe(store.path);
        const cur = model.get(item) ?? null;

        if (prior) {
          if (action !== prior.action) {
            assert.throws(() => store.apply(args, ctx), (err) => err.code === 409);
          } else {
            assert.deepEqual(store.apply(args, ctx), { ...prior.receipt, replayed: true });
          }
          assert.equal(readFileSafe(store.path), before, "重送不該改到紀錄檔");
          return;
        }
        // 不在清單上的項目只能撤銷自己已有的紀錄，其餘一律拒絕、而且什麼都不寫。
        if (!op.onQueue && !(action === "clear" && cur)) {
          assert.throws(() => store.apply(args, ctx), (err) => err.code === 400);
          assert.equal(readFileSafe(store.path), before);
          return;
        }
        const receipt = store.apply(args, ctx);
        seq += 1;
        const changed = action === "clear" ? Boolean(cur) : cur?.state !== action;
        const rev = action === "clear" ? cur?.rev ?? 0 : changed ? (cur?.rev ?? 0) + 1 : cur.rev;
        assert.equal(receipt.changed, changed);
        assert.equal(receipt.rev, rev);
        assert.equal(receipt.state, action === "clear" ? null : action);
        assert.equal(receipt.replayed, false);
        assert.equal(receipt.key, dispositionKey(it.kind, it.project_id, it.thread_id));
        assert.ok(receipt.receipt_id.startsWith(`R${String(seq).padStart(5, "0")}-`), "回執編號跟著序號遞增");
        if (action === "clear") model.delete(item);
        else model.set(item, { state: action, rev });
        sent.push({ requestId, item, action, receipt });
      });

      const listed = store.list({ isLoopback: true });
      assert.equal(listed.seq, seq);
      const expected = [...model.entries()].map(([item, v]) => [dispositionKey(ITEMS[item].kind, ITEMS[item].project_id, ITEMS[item].thread_id), v.state, v.rev]);
      assert.deepEqual(listed.records.map((r) => [r.key, r.state, r.rev]).sort(), expected.sort());
      for (const r of listed.records) {
        const src = ITEMS.find((x) => x.kind === r.kind && x.project_id === r.project_id && x.thread_id === r.thread_id);
        assert.equal(r.title, src.title, "每筆紀錄的標題是它自己那個項目的");
      }
    }),
    { numRuns: 60 },
  );
});

function readFileSafe(path) {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

test("冪等的範圍：最近 500 筆 requestId 重送都回原回執；更早的會被淘汰，重送同一個狀態仍不改變結果", () => {
  const store = newStore();
  const it = ITEMS[6];
  const ctx = { isLoopback: true, attentionQueue: ITEMS };
  const args = (requestId, action) => ({ requestId, action, kind: it.kind, projectId: it.project_id, threadId: it.thread_id });
  const first = store.apply(args("first-000001", "claim"), ctx);
  // 直接在紀錄檔補上 499 筆回執（逐筆 apply 要寫 499 次檔，太慢），格式和真的回執一樣。
  const doc = JSON.parse(readFileSync(store.path, "utf8"));
  for (let i = 0; i < 499; i++) {
    doc.seq += 1;
    const requestId = `fill-${String(i).padStart(6, "0")}`;
    doc.receipts.push({ ...first, receipt_id: `R${String(doc.seq).padStart(5, "0")}-${requestId.slice(0, 8)}`, request_id: requestId, changed: false });
  }
  writeFileSync(store.path, JSON.stringify(doc));
  // 500 筆都還在：最舊與最新的重送都回原回執。
  assert.deepEqual(store.apply(args("first-000001", "claim"), ctx), { ...first, replayed: true });
  assert.deepEqual(store.apply(args("fill-000498", "claim"), ctx), { ...doc.receipts[499], replayed: true });
  // 第 501 筆把最舊的擠出去。
  store.apply(args("overflow-0001", "claim"), ctx);
  assert.equal(JSON.parse(readFileSync(store.path, "utf8")).receipts.length, 500);
  const late = store.apply(args("first-000001", "claim"), ctx);
  assert.equal(late.replayed, false, "已淘汰的 requestId 不再回原回執");
  assert.equal(late.changed, false, "但同一個狀態重送不會再生效一次");
  assert.equal(late.rev, first.rev);
  assert.equal(store.list({ isLoopback: true }).records[0].state, "claim");
});

// ---------------------------------------------------------------- 遠端授權

const headerValue = fc.oneof(
  fc.string({ maxLength: 80 }),
  fc.stringMatching(/^[A-Za-z0-9_-]{32,64}$/),
  fc.constantFrom("", " ", "null", "undefined"),
  fc.array(fc.string({ maxLength: 50 }), { maxLength: 3 }),
);

test("屬性：遠端只有帶著「目前有效的那一個」配對 token 才能寫；過期、撤銷、猜的都 403", () => {
  let clock = 1_800_000_000_000;
  const store = newStore(() => clock);
  const it = ITEMS[6];
  const args = (requestId) => ({ requestId, action: "claim", kind: it.kind, projectId: it.project_id, threadId: it.thread_id });
  const remote = (token) => ({ isLoopback: false, headers: { [ACTION_TOKEN_HEADER]: token }, attentionQueue: ITEMS });
  const forbidden = (err) => err.code === 403;
  let n = 0;
  const nextId = () => `auth-${String((n += 1)).padStart(6, "0")}`;

  // 還沒配對：什麼 token 都不行。
  fc.assert(fc.property(headerValue, (guess) => {
    assert.throws(() => store.apply(args(nextId()), remote(guess)), forbidden);
    assert.equal(store.canWrite(remote(guess)), false);
    assert.equal(store.canToggleAutoRelay(remote(guess)), false);
    assert.equal(store.canRefreshQuota(remote(guess)), false);
  }), { numRuns: 150 });
  assert.equal(readFileSafe(store.path), null, "被拒絕的請求不會建立紀錄檔");

  const { token } = store.createPairing();
  fc.assert(fc.property(headerValue, (guess) => {
    fc.pre(guess !== token && !(Array.isArray(guess) && guess[0] === token) && String(guess).trim() !== token);
    assert.throws(() => store.apply(args(nextId()), remote(guess)), forbidden);
    assert.equal(store.canWrite(remote(guess)), false);
  }), { numRuns: 150 });
  assert.equal(store.apply(args(nextId()), remote(token)).by, "phone");
  assert.equal(store.apply(args(nextId()), remote([token, "x"])).by, "phone");

  // 到期那一刻起失效；重新配對後舊 token 也失效；撤銷後全部失效。
  clock += PAIRING_TTL_MS;
  assert.throws(() => store.apply(args(nextId()), remote(token)), forbidden);
  const renewed = store.createPairing().token;
  assert.throws(() => store.apply(args(nextId()), remote(token)), forbidden);
  assert.equal(store.apply(args(nextId()), remote(renewed)).by, "phone");
  store.revokePairing();
  assert.throws(() => store.apply(args(nextId()), remote(renewed)), forbidden);
  assert.equal(store.apply(args(nextId()), { isLoopback: true, attentionQueue: ITEMS }).by, "desktop");
});

test("屬性：格式不對的 requestId、動作或項目種類一律 400，而且不寫入", () => {
  const store = newStore();
  const it = ITEMS[6];
  const good = { requestId: "valid-request-1", action: "claim", kind: it.kind, projectId: it.project_id, threadId: it.thread_id };
  const anyField = fc.oneof(fc.string({ maxLength: 20 }), fc.anything());
  fc.assert(
    fc.property(fc.constantFrom("requestId", "action", "kind", "projectId"), anyField, (field, value) => {
      const ok =
        field === "requestId" ? typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value.trim())
          : field === "action" ? typeof value === "string" && ["claim", "follow_up", "clear"].includes(value.trim())
            : field === "kind" ? typeof value === "string" && ["needs_me", "harvestable", "sick"].includes(value.trim())
              : typeof value === "string" && value.trim() === it.project_id;
      fc.pre(!ok);
      assert.throws(() => store.apply({ ...good, [field]: value }, { isLoopback: true, attentionQueue: ITEMS }), (err) => err.code === 400);
    }),
    { numRuns: 300 },
  );
  assert.equal(readFileSafe(store.path), null);
});

// ---------------------------------------------------------------- 舊檔升級：搬鍵不丟紀錄、舊回執照樣重送

const rec = (fields) => ({ title: "", state: "claim", state_label: "已認領", rev: 1, updated_at: "2026-12-01T00:00:00.000Z", by: "desktop", ...fields });

test("回歸：同一個項目新舊兩把鍵都有紀錄時留 rev 大的，不會被舊的蓋回去", () => {
  const fresh = rec({ key: "needs_me|a%7Cb|c", kind: "needs_me", project_id: "a|b", thread_id: "c", state: "follow_up", rev: 5, title: "新版" });
  const stale = rec({ key: "needs_me|a|b|c", kind: "needs_me", project_id: "a|b", thread_id: "c", rev: 1, title: "舊版" });
  for (const records of [{ [fresh.key]: fresh, [stale.key]: stale }, { [stale.key]: stale, [fresh.key]: fresh }]) {
    const store = newStore();
    writeFileSync(store.path, JSON.stringify({ version: 1, seq: 5, records, receipts: [] }));
    assert.deepEqual(store.list({ isLoopback: true }).records, [fresh]);
  }
  const load = (records) => {
    const store = newStore();
    writeFileSync(store.path, JSON.stringify({ version: 1, seq: 5, records, receipts: [] }));
    return store.list({ isLoopback: true }).records;
  };
  // rev 一樣時，留原本就在新鍵上的那一筆（兩種先後順序都一樣）。
  const tie = { ...stale, rev: 5 };
  assert.deepEqual(load({ [tie.key]: tie, [fresh.key]: fresh }), [fresh]);
  assert.deepEqual(load({ [fresh.key]: fresh, [tie.key]: tie }), [fresh]);
  // 比的是 rev，不是放在哪把鍵：舊鍵上的那一筆比較新（例如退版後又升版）就留它，並搬到新鍵。
  const newerOnOldKey = { ...stale, rev: 8, title: "退版期間寫的" };
  const moved = { ...newerOnOldKey, key: fresh.key };
  assert.deepEqual(load({ [newerOnOldKey.key]: newerOnOldKey, [fresh.key]: fresh }), [moved]);
  assert.deepEqual(load({ [fresh.key]: fresh, [newerOnOldKey.key]: newerOnOldKey }), [moved]);
});

test("回歸：缺欄位或壞掉的條目留在原鍵，不會把完整的紀錄擠掉，寫回磁碟後也還在", () => {
  const whole = rec({ key: "needs_me|proj|", kind: "needs_me", project_id: "proj", thread_id: "", rev: 3, title: "完整" });
  const legacy = rec({ key: "needs_me|a|b|c", kind: "needs_me", project_id: "a|b", thread_id: "c", rev: 4, title: "舊鍵" });
  const noThread = { kind: "needs_me", project_id: "proj", state: "follow_up", rev: 9, title: "缺 thread_id" };
  const noProject = { kind: "needs_me", thread_id: "t", state: "claim", rev: 9, title: "缺 project_id" };
  const store = newStore();
  writeFileSync(store.path, JSON.stringify({
    version: 1,
    seq: 9,
    records: { [whole.key]: whole, "broken-1": noThread, "broken-2": noProject, "broken-3": [1, 2], [legacy.key]: legacy, "needs_me|a%7Cb|c": null },
    receipts: [],
  }));
  const expected = {
    [whole.key]: whole,
    "broken-1": noThread,
    "broken-2": noProject,
    "broken-3": [1, 2],
    "needs_me|a%7Cb|c": { ...legacy, key: "needs_me|a%7Cb|c" },
  };
  assert.deepEqual(store.list({ isLoopback: true }).records, Object.values(expected));
  // 對別的項目寫一筆，整份紀錄寫回磁碟。
  const other = { kind: "sick", project_id: "other", thread_id: "t1", title: "他項" };
  store.apply({ requestId: "req-other-01", action: "claim", kind: "sick", projectId: "other", threadId: "t1" }, { isLoopback: true, attentionQueue: [other] });
  const onDisk = JSON.parse(readFileSync(store.path, "utf8")).records;
  assert.deepEqual(Object.keys(onDisk), [...Object.keys(expected), "sick|other|t1"]);
  for (const [key, value] of Object.entries(expected)) assert.deepEqual(onDisk[key], value);
});

/** 舊檔裡的一筆條目：完整紀錄放在新鍵或舊鍵，或是缺欄位的壞條目。 */
const fileEntry = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: triple, legacyKey: fc.boolean(), rev: fc.integer({ min: 0, max: 6 }) }) },
  { weight: 1, arbitrary: fc.record({ broken: fc.constantFrom(null, 7, "x", [], {}, { kind: "sick" }, { kind: "sick", project_id: "p" }, { kind: "sick", project_id: "", thread_id: "" }, { project_id: "p", thread_id: "t" }), at: fc.oneof(part.map((p) => `junk:${p}`), triple.map((t) => dispositionKey(...t))) }) },
);

test("屬性：舊檔怎麼混（新鍵、舊鍵、壞條目），載入後每個有紀錄的項目都還在，而且是 rev 最大的那一筆", () => {
  fc.assert(
    fc.property(fc.array(fileEntry, { maxLength: 8 }), (entries) => {
      const records = {};
      const best = new Map(); // 新鍵 -> 這個項目在檔案裡 rev 最大的值
      for (const e of entries) {
        if ("broken" in e) {
          records[e.at] = e.broken;
          continue;
        }
        const [kind, projectId, threadId] = e.t;
        if (!projectId) continue; // 伺服器不會寫出沒有專案代號的紀錄
        const key = e.legacyKey ? `${kind}|${projectId}|${threadId}` : dispositionKey(kind, projectId, threadId);
        records[key] = rec({ key, kind, project_id: projectId, thread_id: threadId, rev: e.rev, title: `${key}#${e.rev}` });
      }
      for (const r of Object.values(records)) {
        if (!r || typeof r !== "object" || typeof r.thread_id !== "string" || !r.project_id || typeof r.kind !== "string") continue;
        const key = dispositionKey(r.kind, r.project_id, r.thread_id);
        best.set(key, Math.max(best.get(key) ?? -1, r.rev));
      }
      const store = newStore();
      writeFileSync(store.path, JSON.stringify({ version: 1, seq: 1, records, receipts: [] }));
      const loaded = store.load().records;
      // 每個完整紀錄的項目都找得到，放在新鍵上，rev 是最大的那一筆，內容沒被動過（除了 key）。
      for (const [key, rev] of best) {
        assert.equal(loaded[key]?.key, key);
        assert.equal(loaded[key].rev, rev, `${key} 被舊的蓋回去`);
        assert.equal(dispositionKey(loaded[key].kind, loaded[key].project_id, loaded[key].thread_id), key);
      }
      // 壞條目留在原鍵，除非那把鍵屬於某個完整紀錄。
      for (const [key, value] of Object.entries(JSON.parse(JSON.stringify(records)))) {
        const complete = value && typeof value === "object" && typeof value.kind === "string" && typeof value.thread_id === "string" && Boolean(value.project_id);
        if (!complete && !best.has(key)) assert.deepEqual(loaded[key], value);
      }
      // 沒有多出來的條目，載入兩次結果相同。
      assert.ok(Object.keys(loaded).length <= Object.keys(records).length);
      writeFileSync(store.path, JSON.stringify({ version: 1, seq: 1, records: loaded, receipts: [] }));
      assert.deepEqual(store.load().records, loaded);
    }),
    { numRuns: 300 },
  );
});

test("回歸：升級前留下的回執（舊鍵）重送同一個 requestId 仍回原回執，不是 409", () => {
  const store = newStore();
  const receipt = (n, requestId, key, action = "claim") => ({
    ok: true, receipt_id: `R0000${n}-${requestId.slice(0, 8)}`, request_id: requestId, key, action,
    state: action === "clear" ? null : action, state_label: "已認領", rev: 1, changed: true, at: "2026-12-01T00:00:00.000Z", by: "desktop", effect: "e", replayed: false,
  });
  const pct = rec({ key: "needs_me|proj%1|t1", kind: "needs_me", project_id: "proj%1", thread_id: "t1", title: "含百分號" });
  const pipe = rec({ key: "needs_me|a|b|c", kind: "needs_me", project_id: "a|b", thread_id: "c", title: "含直線" });
  writeFileSync(store.path, JSON.stringify({
    version: 1,
    seq: 3,
    records: { [pct.key]: pct, [pipe.key]: pipe },
    receipts: [receipt(1, "req-pct-0001", pct.key), receipt(2, "req-pipe-001", pipe.key), receipt(3, "req-gone-001", "sick|x|y|z", "clear")],
  }));
  const send = (requestId, action, kind, projectId, threadId) =>
    store.apply({ requestId, action, kind, projectId, threadId }, { isLoopback: true, attentionQueue: [] });

  const a = send("req-pct-0001", "claim", "needs_me", "proj%1", "t1");
  assert.deepEqual([a.replayed, a.receipt_id, a.key], [true, "R00001-req-pct-", "needs_me|proj%251|t1"]);
  const b = send("req-pipe-001", "claim", "needs_me", "a|b", "c");
  assert.deepEqual([b.replayed, b.receipt_id, b.key], [true, "R00002-req-pipe", "needs_me|a%7Cb|c"]);
  // 紀錄已經撤銷、只剩回執的項目也一樣。
  const c = send("req-gone-001", "clear", "sick", "x|y", "z");
  assert.deepEqual([c.replayed, c.receipt_id, c.key], [true, "R00003-req-gone", "sick|x%7Cy|z"]);
  // 重送沒有寫入任何東西。
  assert.equal(JSON.parse(readFileSync(store.path, "utf8")).seq, 3);
  // 同一個 requestId 換成別的動作或別的項目，還是 409。
  assert.throws(() => send("req-pct-0001", "follow_up", "needs_me", "proj%1", "t1"), (e) => e.code === 409);
  assert.throws(() => send("req-pct-0001", "claim", "needs_me", "proj", "t1"), (e) => e.code === 409);
});

test("回歸：舊回執只和舊鍵比；新鍵剛好等於舊回執鍵的別的項目重用 requestId 仍是 409", () => {
  const store = newStore();
  const old = (n, requestId, key) => ({
    ok: true, receipt_id: `R0000${n}-${requestId.slice(0, 8)}`, request_id: requestId, key, action: "claim",
    state: "claim", state_label: "已認領", rev: 1, changed: true, at: "2026-12-01T00:00:00.000Z", by: "desktop", effect: "e", replayed: false,
  });
  // 改版前處置過代號本身就含 "%7C"、"%25" 的項目，回執存的是沒跳脫的鍵。
  writeFileSync(store.path, JSON.stringify({
    version: 1,
    seq: 3,
    records: {},
    receipts: [old(1, "req-old-pipe", "needs_me|a%7Cb|c"), old(2, "req-old-pct1", "sick|50%25|t"), old(3, "req-old-thrd", "needs_me|p|x%7Cy")],
  }));
  const send = (requestId, kind, projectId, threadId) =>
    store.apply({ requestId, action: "claim", kind, projectId, threadId }, { isLoopback: true, attentionQueue: [] });
  // 別的項目：新鍵剛好等於上面的舊鍵。
  assert.throws(() => send("req-old-pipe", "needs_me", "a|b", "c"), (e) => e.code === 409);
  assert.throws(() => send("req-old-pct1", "sick", "50%", "t"), (e) => e.code === 409);
  assert.throws(() => send("req-old-thrd", "needs_me", "p", "x|y"), (e) => e.code === 409);
  // 原本的項目重送照樣回原回執，鍵換成新格式。
  const r = send("req-old-pipe", "needs_me", "a%7Cb", "c");
  assert.deepEqual([r.replayed, r.receipt_id, r.key], [true, "R00001-req-old-", "needs_me|a%257Cb|c"]);
  assert.equal(JSON.parse(readFileSync(store.path, "utf8")).seq, 3);
});

test("屬性：舊回執重用 requestId 時，只有兩個項目的舊鍵相同才算重送（和改版前一樣），其他一律 409", () => {
  const legacy = (t) => `${t[0]}|${t[1]}|${t[2]}`;
  fc.assert(
    fc.property(triple, triple, (first, second) => {
      fc.pre(first[1] !== "" && second[1] !== "");
      const store = newStore();
      const receipt = {
        ok: true, receipt_id: "R00001-req-lega", request_id: "req-legacy-01", key: legacy(first), action: "claim",
        state: "claim", state_label: "已認領", rev: 1, changed: true, at: "2026-12-01T00:00:00.000Z", by: "desktop", effect: "e", replayed: false,
      };
      writeFileSync(store.path, JSON.stringify({ version: 1, seq: 1, records: {}, receipts: [receipt] }));
      const send = () => store.apply(
        { requestId: "req-legacy-01", action: "claim", kind: second[0], projectId: second[1], threadId: second[2] },
        { isLoopback: true, attentionQueue: [] },
      );
      if (legacy(first) === legacy(second)) {
        const r = send();
        assert.equal(r.replayed, true);
        assert.equal(r.key, dispositionKey(...second));
      } else {
        assert.throws(send, (e) => e.code === 409);
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性：新寫的回執只認自己的項目；長得像舊鍵的別的項目重用同一個 requestId 一律 409", () => {
  const check = (first, second) => {
    const same = first[0] === second[0] && first[1] === second[1] && first[2] === second[2];
    const store = newStore();
    const item = (t) => ({ kind: t[0], project_id: t[1], thread_id: t[2], title: "x" });
    const send = (t) => store.apply({ requestId: "req-same-0001", action: "claim", kind: t[0], projectId: t[1], threadId: t[2] }, { isLoopback: true, attentionQueue: [item(first), item(second)] });
    const original = send(first);
    assert.equal(original.replayed, false);
    if (same) assert.deepEqual(send(second), { ...original, replayed: true });
    else assert.throws(() => send(second), (e) => e.code === 409);
  };
  // 第二個項目沒跳脫的舊式鍵，剛好等於第一個項目的新鍵。
  check(["needs_me", "a|b", "c"], ["needs_me", "a%7Cb", "c"]);
  check(["sick", "50%", "t"], ["sick", "50%25", "t"]);
  check(["needs_me", "a", "b|c"], ["needs_me", "a", "b%7Cc"]);
  fc.assert(
    fc.property(triple, triple, (first, second) => {
      fc.pre(first[1] !== "" && second[1] !== "");
      check(first, second);
    }),
    { numRuns: 300 },
  );
});
