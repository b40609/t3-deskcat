// 傳輸層不變量：不管怎麼壓、怎麼快取，用戶端解出來的內容必須和原本一模一樣。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import * as nodeFs from "node:fs";
import {
  createStaticCache,
  etagFor,
  etagMatches,
  etagOf,
  IMMUTABLE_CACHE,
  isCompressible,
  MIN_COMPRESS_BYTES,
  pickEncoding,
  sendBody,
} from "./http-send.mjs";

function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: Buffer.alloc(0),
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(buf) {
      this.body = buf ? Buffer.from(buf) : Buffer.alloc(0);
    },
  };
}

function decode(res) {
  const enc = res.headers["Content-Encoding"];
  if (enc === "br") return brotliDecompressSync(res.body);
  if (enc === "gzip") return gunzipSync(res.body);
  assert.equal(enc, undefined);
  return res.body;
}

const bodyArb = fc.oneof(
  fc.uint8Array({ maxLength: 4000 }).map((a) => Buffer.from(a)), // 隨機位元組：幾乎壓不動
  fc.tuple(fc.string({ maxLength: 40 }), fc.integer({ min: 0, max: 400 })).map(([s, n]) => Buffer.from(s.repeat(n))), // 重複文字：很好壓
  fc.json().map((j) => Buffer.from(j)),
);
const typeArb = fc.constantFrom(
  "application/json; charset=utf-8",
  "text/html; charset=utf-8",
  "application/javascript; charset=utf-8",
  "text/css; charset=utf-8",
  "image/svg+xml",
  "image/png",
  "font/woff2",
  "application/octet-stream",
);
const acceptArb = fc.oneof(
  fc.constant(undefined),
  fc.constantFrom("", "gzip, deflate, br, zstd", "gzip, deflate", "br", "identity", "br;q=0, gzip", "gzip;q=0, br;q=0", "*", "*;q=0", "BR , GZIP;q=0.5"),
  fc.array(fc.constantFrom("br", "gzip", "deflate", "identity", "*", "br;q=0", "gzip;q=0", "br;q=0.3", "gzip;q=1.0", "zstd"), { maxLength: 5 }).map((a) => a.join(", ")),
);

test("屬性：任何內容、任何 Accept-Encoding，解出來都等於原內容，Content-Length 等於實際位元組", async () => {
  await fc.assert(
    fc.asyncProperty(bodyArb, typeArb, acceptArb, fc.constantFrom(200, 404, 500), async (body, type, accept, status) => {
      const res = fakeRes();
      await sendBody({ headers: accept === undefined ? {} : { "accept-encoding": accept } }, res, status, type, body);
      assert.equal(res.status, status);
      assert.equal(res.headers["Content-Length"], res.body.length);
      assert.deepEqual(decode(res), body);
      assert.equal(res.headers["Cache-Control"], "no-store");
      assert.equal(res.headers["X-Content-Type-Options"], "nosniff");
      const enc = res.headers["Content-Encoding"];
      if (enc) {
        // 只在用戶端接受、內容可壓、夠大、而且真的變小時才壓
        assert.equal(enc, pickEncoding(accept));
        assert.equal(status, 200);
        assert.ok(isCompressible(type));
        assert.ok(body.length >= MIN_COMPRESS_BYTES);
        assert.ok(res.body.length < body.length);
      }
      // 會依 Accept-Encoding 變的回應一定帶 Vary，不然中間快取會把壓過的內容給不支援的用戶端
      if (status === 200 && isCompressible(type) && body.length >= MIN_COMPRESS_BYTES) assert.equal(res.headers.Vary, "Accept-Encoding");
    }),
    { numRuns: 300 },
  );
});

// PR #19 審查 R1：第一版只看 q 是不是大於 0、固定先選 br，而且這個測試把錯的規則寫成了通過條件。
// 這裡的對照是從結構化的（編碼、權重）清單直接算，不經過字串解析，和實作是兩條獨立的路。
const codingArb = fc.constantFrom("br", "gzip", "identity", "*", "deflate", "zstd");
const weightArb = fc.constantFrom(0, 0.001, 0.1, 0.3, 0.5, 0.8, 1);
const acceptListArb = fc.uniqueArray(fc.tuple(codingArb, weightArb, fc.boolean()), { maxLength: 6, selector: (e) => e[0] });

test("屬性：pickEncoding 照權重選（RFC 9110 §12.5.3）：權重高的贏、同分 br 優先、identity 比較高就不壓、絕不選權重 0 的", () => {
  fc.assert(
    fc.property(acceptListArb, fc.boolean(), (list, upper) => {
      const header = list
        .map(([name, q, explicit]) => (q === 1 && !explicit ? name : `${name};q=${q}`))
        .map((s) => (upper ? s.toUpperCase() : s))
        .join(upper ? " , " : ", ");
      const w = new Map(list.map(([name, q]) => [name, q]));
      const of = (name) => w.get(name) ?? w.get("*") ?? 0;
      const br = of("br");
      const gzip = of("gzip");
      const identity = w.get("identity") ?? w.get("*");
      let expected = null;
      if (Math.max(br, gzip) > 0 && !(identity != null && identity > Math.max(br, gzip))) expected = br >= gzip ? "br" : "gzip";
      assert.equal(pickEncoding(header), expected, header);
    }),
    { numRuns: 500 },
  );
});

test("例子：pickEncoding 的審查反例、寫錯的 q、沒有標頭", () => {
  assert.equal(pickEncoding("gzip;q=1.0, br;q=0.1"), "gzip", "用戶端偏好 gzip");
  assert.equal(pickEncoding("gzip;q=0.8, *;q=0.1"), "gzip", "br 只從 * 拿到 0.1");
  assert.equal(pickEncoding("identity;q=1.0, br;q=0.1, gzip;q=0.5"), null, "用戶端偏好不壓");
  assert.equal(pickEncoding("br;q=invalid"), null, "q 寫錯的項目不用");
  assert.equal(pickEncoding("br;q=1.5, gzip;q=0.2"), "gzip", "q 超過 1 不合法");
  assert.equal(pickEncoding("br;q=0.1234, gzip;q=0.2"), "gzip", "q 最多三位小數");
  assert.equal(pickEncoding("gzip, deflate, br, zstd"), "br", "瀏覽器的預設：同分選 br");
  assert.equal(pickEncoding("identity, br"), "br", "同分時壓縮優先");
  assert.equal(pickEncoding("*;q=0.5"), "br");
  assert.equal(pickEncoding("*;q=0"), null);
  assert.equal(pickEncoding("br;q=0, *"), "gzip", "明確拒絕 br，gzip 由 * 涵蓋");
  for (const none of [undefined, null, "", " , ", "identity", "deflate, zstd"]) assert.equal(pickEncoding(none), null, String(none));
});

test("屬性：任意字串當 Accept-Encoding 都不會丟例外，結果一定是 br、gzip 或 null", () => {
  fc.assert(
    fc.property(fc.string(), (junk) => {
      assert.ok([null, "br", "gzip"].includes(pickEncoding(junk)));
    }),
    { numRuns: 300 },
  );
});

test("例子：160 KB 的 JSON 壓到三分之一以下；沒有 req（null）時原樣送", async () => {
  const json = Buffer.from(JSON.stringify(Array.from({ length: 2000 }, (_, i) => ({ id: `claude:acc${i}`, remainingPercent: (i * 37) % 101, label: "5h" }))));
  const br = fakeRes();
  await sendBody({ headers: { "accept-encoding": "gzip, deflate, br" } }, br, 200, "application/json; charset=utf-8", json);
  assert.equal(br.headers["Content-Encoding"], "br");
  assert.ok(br.body.length * 3 < json.length, `${br.body.length} vs ${json.length}`);
  assert.deepEqual(decode(br), json);

  const plain = fakeRes();
  await sendBody(null, plain, 200, "application/json; charset=utf-8", json);
  assert.equal(plain.headers["Content-Encoding"], undefined);
  assert.equal(plain.body.length, json.length);
});

test("屬性：ETag 只跟內容有關；If-None-Match 命中回 304 且沒有內容，沒命中回完整內容", async () => {
  await fc.assert(
    fc.asyncProperty(bodyArb, bodyArb, async (a, b) => {
      const etag = etagOf(a);
      assert.equal(etag, etagOf(Buffer.from(a)));
      assert.match(etag, /^"[A-Za-z0-9_-]{22}"$/);
      if (!a.equals(b)) assert.notEqual(etag, etagOf(b));

      const hit = fakeRes();
      await sendBody({ headers: { "if-none-match": `W/${etag}, "other"` } }, hit, 200, "text/html; charset=utf-8", a, { etag, cacheControl: "no-cache" });
      assert.equal(hit.status, 304);
      assert.equal(hit.body.length, 0);
      assert.equal(hit.headers.ETag, etag);
      assert.equal(hit.headers["Cache-Control"], "no-cache");
      assert.equal(hit.headers["Content-Length"], undefined);

      const miss = fakeRes();
      await sendBody({ headers: { "if-none-match": etagOf(Buffer.concat([a, Buffer.from("x")])) } }, miss, 200, "text/html; charset=utf-8", a, { etag });
      assert.equal(miss.status, 200);
      assert.deepEqual(decode(miss), a);
      assert.equal(miss.headers.ETag, etag);
    }),
    { numRuns: 100 },
  );
  assert.equal(etagMatches(undefined, '"a"'), false);
  assert.equal(etagMatches('"a"', undefined), false);
  assert.equal(etagMatches("*", '"a"'), true);
});

// PR #19 審查 R1：br、gzip、不壓三份不同的位元組原本共用同一個強 ETag；304 的 Vary 和 200 對不上。
test("屬性：不同編碼的 ETag 一定不同；用同樣的 Accept-Encoding 帶回剛拿到的 ETag 一定 304，而且 304 的 ETag、Vary 和 200 一樣", () => {
  fc.assert(
    fc.property(bodyArb, typeArb, acceptArb, fc.boolean(), (body, type, accept, weak) => {
      const base = etagOf(body);
      const reqHeaders = accept === undefined ? {} : { "accept-encoding": accept };
      const ok = fakeRes();
      sendBody({ headers: reqHeaders }, ok, 200, type, body, { etag: base, cacheControl: "no-cache" });
      assert.equal(ok.status, 200);
      const enc = ok.headers["Content-Encoding"];
      assert.equal(ok.headers.ETag, etagFor(base, enc ?? null));
      assert.match(ok.headers.ETag, /^"[A-Za-z0-9_-]{22}(?:-br|-gzip)?"$/);
      if (enc) assert.notEqual(ok.headers.ETag, base, "壓縮版不能和未壓縮版共用強 ETag");
      // 只有「會依 Accept-Encoding 而不同」的回應才帶 Vary
      const negotiable = isCompressible(type) && body.length >= MIN_COMPRESS_BYTES;
      assert.equal(ok.headers.Vary, negotiable ? "Accept-Encoding" : undefined);

      const revalidate = fakeRes();
      const inm = weak ? `W/${ok.headers.ETag}` : ok.headers.ETag;
      sendBody({ headers: { ...reqHeaders, "if-none-match": inm } }, revalidate, 200, type, body, { etag: base, cacheControl: "no-cache" });
      assert.equal(revalidate.status, 304);
      assert.equal(revalidate.body.length, 0);
      assert.equal(revalidate.headers.ETag, ok.headers.ETag);
      assert.equal(revalidate.headers.Vary, ok.headers.Vary, "304 的 Vary 要和 200 一致（不可壓或太小的回應兩邊都沒有）");
      assert.equal(revalidate.headers["Content-Length"], undefined);

      // 手上是別種編碼的那一份：不能 304，要給完整內容
      if (enc) {
        const other = fakeRes();
        sendBody({ headers: { "if-none-match": ok.headers.ETag } }, other, 200, type, body, { etag: base });
        assert.equal(other.status, 200);
        assert.deepEqual(decode(other), body);
      }
    }),
    { numRuns: 300 },
  );
});

test("例子：etagFor 與 etagMatches（弱比對，兩邊的 W/ 都不看）", () => {
  assert.equal(etagFor('"abc"', "br"), '"abc-br"');
  assert.equal(etagFor('"abc"', "gzip"), '"abc-gzip"');
  assert.equal(etagFor('"abc"', null), '"abc"');
  assert.equal(etagFor('W/"abc"', "br"), 'W/"abc-br"');
  assert.equal(etagFor(undefined, "br"), undefined);
  assert.equal(etagMatches('W/"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('"abc"', 'W/"abc"'), true);
  assert.equal(etagMatches('W/"abc"', '"abc"'), true);
  assert.equal(etagMatches('"x", W/"abc" , "y"', '"abc"'), true);
  assert.equal(etagMatches('"abc-br"', '"abc"'), false);
  assert.equal(etagMatches('"abc"', '"abc-br"'), false);
});

test("例子：錯誤回應（404）就算帶 ETag 與 If-None-Match 也不會變成 304", async () => {
  const body = Buffer.from("not found");
  const res = fakeRes();
  await sendBody({ headers: { "if-none-match": etagOf(body) } }, res, 404, "text/plain", body, { etag: etagOf(body) });
  assert.equal(res.status, 404);
  assert.deepEqual(res.body, body);
});

test("靜態檔快取：沒變就回同一份（不重讀、不重壓）；內容變了 ETag 跟著變；不存在或目錄回 null", async () => {
  const root = mkdtempSync(join(tmpdir(), "deskcat-static-"));
  try {
    const file = join(root, "panel-abc123.js");
    const v1 = "export const a = 1;\n".repeat(200);
    writeFileSync(file, v1, "utf8");
    const cache = createStaticCache();
    const type = "application/javascript; charset=utf-8";
    const first = await cache.get(file, type);
    assert.deepEqual(first.buf, Buffer.from(v1));
    assert.deepEqual(brotliDecompressSync(first.encoded.br), Buffer.from(v1));
    assert.deepEqual(gunzipSync(first.encoded.gzip), Buffer.from(v1));
    assert.equal(await cache.get(file, type), first, "沒變：同一個物件");

    // 預先壓好的版本經 sendBody 送出後解得回原內容，並帶永久快取
    const res = fakeRes();
    await sendBody({ headers: { "accept-encoding": "br" } }, res, 200, type, first.buf, { cacheControl: IMMUTABLE_CACHE, etag: first.etag, encoded: first.encoded });
    assert.equal(res.headers["Cache-Control"], "public, max-age=31536000, immutable");
    assert.ok(res.body.equals(first.encoded.br), "直接送預先壓好的那一份");
    assert.deepEqual(decode(res), Buffer.from(v1));

    const v2 = "export const a = 2;\n".repeat(200); // 同樣大小、不同內容
    writeFileSync(file, v2, "utf8");
    const later = new Date(Date.now() + 5000);
    utimesSync(file, later, later);
    const second = await cache.get(file, type);
    assert.notEqual(second.etag, first.etag);
    assert.deepEqual(brotliDecompressSync(second.encoded.br), Buffer.from(v2));

    // 不可壓的型別與太小的檔案不預壓
    const png = join(root, "icon.png");
    writeFileSync(png, Buffer.alloc(5000, 7));
    assert.deepEqual((await cache.get(png, "image/png")).encoded, {});
    const tiny = join(root, "tiny.js");
    writeFileSync(tiny, "1", "utf8");
    assert.deepEqual((await cache.get(tiny, type)).encoded, {});

    mkdirSync(join(root, "dir"));
    assert.equal(await cache.get(join(root, "dir"), type), null);
    assert.equal(await cache.get(join(root, "missing.js"), type), null);
    rmSync(file);
    assert.equal(await cache.get(file, type), null, "檔案被刪掉後不再送舊內容");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// PR #19 審查 R1：stat 過了之後讀檔被防毒鎖住（EBUSY）或檔案剛好被刪（ENOENT），原本直接丟例外變成 HTTP 500。
/** 真的檔案系統，但 openSync 依 `plan` 依序丟錯（用完就正常開檔）。 */
function lockyFs(plan) {
  const calls = { open: 0, slept: [] };
  const fs = {
    ...nodeFs,
    openSync(path, flags) {
      calls.open += 1;
      const code = calls.unlocked ? null : plan[calls.open - 1];
      if (code) throw Object.assign(new Error(`${code}: simulated`), { code });
      return nodeFs.openSync(path, flags);
    },
  };
  return { fs, calls, sleep: (ms) => calls.slept.push(ms) };
}

test("屬性：靜態檔快取的 get() 遇到任何開檔錯誤序列都不丟例外；重試額度內的暫時鎖定讀得到新內容，超過就送上一份或回報暫時無法提供", () => {
  const root = mkdtempSync(join(tmpdir(), "deskcat-static-lock-"));
  const type = "application/javascript; charset=utf-8";
  let n = 0;
  try {
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom("EBUSY", "EPERM", "EACCES"), { maxLength: 4 }),
        fc.constantFrom(null, "ENOENT", "EIO"),
        fc.boolean(),
        (locks, finalError, hadPrevious) => {
          n += 1;
          const file = join(root, `asset-${n}.js`);
          const v1 = `export const v = 1; // ${n}\n`.repeat(100);
          const v2 = `export const v = 2; // ${n}\n`.repeat(100);
          const plan = finalError ? [...locks, finalError] : [...locks];
          // 有上一份的情境：先正常讀到 v1，再把檔案換成 v2（修改時間往後推），之後開檔才開始出錯
          const { fs, calls, sleep } = lockyFs(hadPrevious ? [null, ...plan] : plan);
          const cache = createStaticCache({ fs, sleep });
          let previous = null;
          if (hadPrevious) {
            writeFileSync(file, v1, "utf8");
            previous = cache.get(file, type);
            assert.deepEqual(previous.buf, Buffer.from(v1));
          }
          writeFileSync(file, v2, "utf8");
          const later = new Date(Date.now() + 5000 + n * 1000);
          utimesSync(file, later, later);

          const got = cache.get(file, type); // 不可以丟例外
          const retries = 2; // READ_RETRY_DELAYS_MS 的長度
          const readsNew = locks.length <= retries && finalError == null;
          const gone = locks.length <= retries && finalError === "ENOENT";
          if (readsNew) {
            assert.deepEqual(got.buf, Buffer.from(v2));
            assert.deepEqual(brotliDecompressSync(got.encoded.br), Buffer.from(v2));
            assert.deepEqual(calls.slept, [10, 30].slice(0, locks.length));
          } else if (gone) {
            assert.equal(got, null, "檔案在 stat 之後消失：當成不存在");
          } else if (hadPrevious) {
            assert.equal(got, previous, "讀不到新內容：先送上一份");
          } else {
            assert.deepEqual(got, { unavailable: true });
          }
          assert.ok(calls.slept.length <= retries, "同步等待不超過重試額度");
          // 鎖解開之後，同一個快取下一次就拿到新內容（不會一直送上一份）
          calls.unlocked = true;
          assert.deepEqual(cache.get(file, type).buf, Buffer.from(v2));
        },
      ),
      { numRuns: 60 },
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("例子：靜態檔快取在壓縮失敗時送原檔；目錄與消失的檔案會清掉舊快取", () => {
  const root = mkdtempSync(join(tmpdir(), "deskcat-static-misc-"));
  const type = "application/javascript; charset=utf-8";
  try {
    const file = join(root, "a.js");
    writeFileSync(file, "export const a = 1;\n".repeat(200), "utf8");
    const broken = createStaticCache({
      compressFn: () => {
        throw new Error("zlib exploded");
      },
    });
    const entry = broken.get(file, type);
    assert.deepEqual(entry.encoded, {});
    assert.equal(entry.buf.length, 4000);
    const res = fakeRes();
    sendBody({ headers: { "accept-encoding": "br" } }, res, 200, type, entry.buf, { etag: entry.etag, encoded: entry.encoded });
    assert.deepEqual(decode(res), entry.buf);

    const cache = createStaticCache();
    assert.ok(cache.get(file, type));
    assert.equal(cache.size(), 1);
    rmSync(file);
    mkdirSync(file); // 同一個路徑變成目錄
    assert.equal(cache.get(file, type), null);
    assert.equal(cache.size(), 0, "不是一般檔案：舊快取要清掉");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
