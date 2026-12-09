// 傳輸層不變量：不管怎麼壓、怎麼快取，用戶端解出來的內容必須和原本一模一樣。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import {
  createStaticCache,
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

test("屬性：pickEncoding 不會選用戶端拒絕（q=0）或沒列出的編碼；兩個都收時選 br", () => {
  fc.assert(
    fc.property(acceptArb, (accept) => {
      const picked = pickEncoding(accept);
      const parts = String(accept ?? "")
        .toLowerCase()
        .split(",")
        .map((p) => p.trim())
        .filter(Boolean)
        .map((p) => {
          const [name, q] = p.split(";").map((x) => x.trim());
          return [name, q ? Number(q.replace("q=", "")) : 1];
        });
      const last = new Map(parts);
      const allows = (name) => (last.has(name) ? last.get(name) > 0 : last.has("*") && last.get("*") > 0);
      if (picked) assert.ok(allows(picked), `${accept} → ${picked}`);
      if (allows("br")) assert.equal(picked, "br");
      else if (allows("gzip")) assert.equal(picked, "gzip");
      else assert.equal(picked, null);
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
