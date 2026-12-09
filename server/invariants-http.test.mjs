// HTTP 邊界與文字處理的屬性測試。對應的修正：28efd3e P1-1（壞的網址編碼、handler 丟例外都不能讓
// 服務掛掉）、6f9fa76 P2-7（來源檢查）、1310e7f（開啟連結的白名單）、ea07dad（錯誤訊息遮掉網址）、
// 16af8a0（照字元截斷，不切半 emoji）。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { decodeInvokeCommand, validateInvokeRequest, wrapSafeRequestHandler } from "./http-guard.mjs";
import { safeOpenUrl } from "./warroom.mjs";
import { redactSecrets } from "./auto-relay.mjs";
import { sliceCodePoints } from "./cockpit.mjs";

const utf16 = fc
  .array(fc.oneof(fc.integer({ min: 0x20, max: 0x7e }), fc.integer({ min: 0, max: 0xffff }), fc.constantFrom(0xd83d, 0xde00, 0x25, 0x2f)), { maxLength: 60 })
  .map((units) => String.fromCharCode(...units));

// ---------------------------------------------------------------- /api/invoke/<cmd>

test("屬性（28efd3e P1-1）：任何路徑都只會得到指令、400 或 404，不丟例外；壞的百分號編碼一律 400", () => {
  const segment = fc.oneof(
    utf16,
    fc.string({ maxLength: 30 }).map((s) => encodeURIComponent(s)),
    fc.array(fc.constantFrom("%", "%E0", "%A4", "%ZZ", "%2", "a", "%41", "%F0%9F%98%80", "/"), { maxLength: 8 }).map((a) => a.join("")),
  );
  const pathname = fc.oneof(segment.map((s) => `/api/invoke/${s}`), utf16, fc.anything());
  fc.assert(
    fc.property(pathname, (path) => {
      const r = decodeInvokeCommand(path);
      if (typeof path !== "string" || !path.startsWith("/api/invoke/")) {
        assert.deepEqual([r.ok, r.status], [false, 404]);
        return;
      }
      const raw = path.slice("/api/invoke/".length);
      let expected = null;
      try {
        expected = decodeURIComponent(raw);
      } catch {}
      if (expected) assert.deepEqual(r, { ok: true, cmd: expected });
      else assert.deepEqual([r.ok, r.status], [false, 400]);
    }),
    { numRuns: 1000 },
  );
  for (const bad of ["%", "%ZZ", "%E0%A4%A", "get_snapshot%", "%C0%80", ""]) {
    assert.deepEqual(decodeInvokeCommand(`/api/invoke/${bad}`).status, 400, bad);
  }
  assert.deepEqual(decodeInvokeCommand("/api/invoke/get%5Fsnapshot"), { ok: true, cmd: "get_snapshot" });
});

function fakeRes({ headersSent = false, throwOnWrite = false } = {}) {
  return {
    headersSent,
    writableEnded: false,
    status: null,
    ended: 0,
    writeHead(status) {
      if (throwOnWrite) throw new Error("socket gone");
      this.status = status;
      this.headersSent = true;
    },
    end() {
      this.ended += 1;
      this.writableEnded = true;
    },
  };
}

test("屬性（28efd3e P1-1）：handler 不管同步丟、非同步丟、丟什麼，都回 500 收尾，行程不會收到未處理的 rejection", async () => {
  const unhandled = [];
  const onUnhandled = (err) => unhandled.push(err);
  process.on("unhandledRejection", onUnhandled);
  try {
    await fc.assert(
      fc.asyncProperty(fc.anything(), fc.constantFrom("sync", "async", "later"), fc.boolean(), fc.boolean(), async (thrown, how, headersSent, hookThrows) => {
        const seen = [];
        const wrapped = wrapSafeRequestHandler(
          (req, res) => {
            if (how === "sync") throw thrown;
            if (how === "async") return Promise.reject(thrown);
            return new Promise((_, reject) => setImmediate(() => reject(thrown)));
          },
          {
            onError: (err) => {
              seen.push(err);
              if (hookThrows) throw new Error("logger broke");
            },
          },
        );
        const res = fakeRes({ headersSent });
        assert.equal(wrapped({}, res), undefined);
        await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
        assert.equal(seen.length, 1);
        assert.ok(Object.is(seen[0], thrown));
        assert.equal(res.ended, 1, "一定要把回應結束掉");
        assert.equal(res.status, headersSent ? null : 500);
      }),
      { numRuns: 200 },
    );
    // 連寫回應都失敗（連線已斷）也不能往外丟。
    const res = fakeRes({ throwOnWrite: true });
    wrapSafeRequestHandler(() => {
      throw new Error("boom");
    })({}, res);
    await new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("屬性：handler 正常結束時，包裝層不碰回應", async () => {
  await fc.assert(
    fc.asyncProperty(fc.anything(), async (value) => {
      const res = fakeRes();
      wrapSafeRequestHandler(async () => value)({}, res);
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual([res.status, res.ended], [null, 0]);
    }),
    { numRuns: 50 },
  );
});

const PORT = 8765;
const TS_IP = "100.64.1.2";
const GOOD_HOSTS = [`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`, `${TS_IP}:${PORT}`];
const hostArb = fc.oneof(
  fc.constantFrom(...GOOD_HOSTS, ` LOCALHOST:${PORT} `, `127.0.0.1:${PORT + 1}`, "127.0.0.1", "evil.example:8765", `100.64.1.3:${PORT}`, `localhost:${PORT}.evil.example`, ""),
  fc.string({ maxLength: 30 }),
);
const originArb = fc.oneof(
  fc.constantFrom(undefined, "", "null", "http://evil.example", `https://127.0.0.1:${PORT}`, `http://127.0.0.1:${PORT}.evil.example`, "not a url"),
  fc.constantFrom(...GOOD_HOSTS).map((h) => `http://${h}`),
  fc.constantFrom(...GOOD_HOSTS).map((h) => `HTTP://${h.toUpperCase()}/`),
  fc.string({ maxLength: 30 }),
);
const headersArb = fc.record(
  {
    "x-deskcat-invoke": fc.oneof(fc.constantFrom("1", " 1 ", "0", "true", ""), fc.string({ maxLength: 5 })),
    host: hostArb,
    origin: originArb,
    "sec-fetch-site": fc.constantFrom(undefined, "", "same-origin", "none", "Same-Origin", "cross-site", "same-site"),
  },
  { requiredKeys: [] },
);

test("屬性（6f9fa76 P2-7）：/api/invoke 只放行「帶自訂標頭、Host 是本機或 Tailscale 位址、不是跨站」的請求，其餘一律 403", () => {
  const norm = (v) => String(v ?? "").trim().toLowerCase();
  fc.assert(
    fc.property(headersArb, fc.boolean(), (headers, withTailscale) => {
      const allowed = new Set(withTailscale ? GOOD_HOSTS : GOOD_HOSTS.slice(0, 3));
      const r = validateInvokeRequest(headers, { port: PORT, tailscaleIp: withTailscale ? TS_IP : null });
      // 參考規則用 URL 解析各自判斷一次，和實作的寫法無關。
      let originOk = true;
      const origin = String(headers.origin ?? "").trim();
      if (origin) {
        try {
          const u = new URL(origin);
          originOk = u.protocol === "http:" && allowed.has(u.host.toLowerCase());
        } catch {
          originOk = false;
        }
      }
      const site = norm(headers["sec-fetch-site"]);
      const expected =
        String(headers["x-deskcat-invoke"] ?? "").trim() === "1" &&
        allowed.has(norm(headers.host)) &&
        originOk &&
        (site === "" || site === "same-origin" || site === "none");
      assert.equal(r.ok, expected, JSON.stringify(headers));
      if (!r.ok) assert.equal(r.status, 403);
    }),
    { numRuns: 1500 },
  );
  assert.equal(validateInvokeRequest(null, { port: PORT }).status, 403);
  const good = { "x-deskcat-invoke": "1", host: `127.0.0.1:${PORT}` };
  const check = (extra) => validateInvokeRequest({ ...good, ...extra }, { port: PORT, tailscaleIp: TS_IP });
  assert.deepEqual(check({}), { ok: true });
  assert.deepEqual(check({ origin: `http://${TS_IP}:${PORT}`, "sec-fetch-site": "same-origin" }), { ok: true });
  for (const extra of [
    { "x-deskcat-invoke": undefined },
    { host: `localhost:${PORT}.evil.example` },
    { host: "evil.example" },
    { origin: `http://127.0.0.1:${PORT}.evil.example` },
    { origin: `https://127.0.0.1:${PORT}` },
    { origin: "null" },
    { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" },
  ]) {
    assert.equal(check(extra).status, 403, JSON.stringify(extra));
  }
  // Tailscale 位址只在服務真的綁了它的時候才算數。
  assert.equal(validateInvokeRequest({ ...good, host: `${TS_IP}:${PORT}` }, { port: PORT }).status, 403);
});

// ---------------------------------------------------------------- 開啟連結白名單（1310e7f）

const urlish = fc.oneof(
  fc.tuple(
    fc.constantFrom("https://", "HTTPS://", "http://", "http://127.0.0.1", "http://localhost", "HTTP://LOCALHOST", "t3://", "t3-thread://", "T3://", "javascript:", "file:///", "data:", "ms-settings:", "\\\\host\\share", ""),
    fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.array(fc.constantFrom("a", "/", ".", ":", "?", "#", "@", "\u0000", "\u0007", "\u001b", "\u007f", "\t", " ", "\\", "　"), { maxLength: 12 }).map((a) => a.join("")),
    ),
  ).map(([scheme, rest]) => scheme + rest),
  utf16,
  fc.anything(),
);

test("屬性（1310e7f）：開啟連結只放行 https、本機 http、t3 連結；放行的字串沒有空白、控制字元與反斜線", () => {
  fc.assert(
    fc.property(urlish, (raw) => {
      const out = safeOpenUrl(raw);
      if (out === null) return;
      assert.equal(typeof raw, "string");
      assert.equal(out, raw.trim());
      assert.ok(out.length <= 2048);
      assert.ok(!/[\s\u0000-\u001f\u007f\\]/.test(out), "放行了含空白或控制字元的字串");
      const lower = out.toLowerCase();
      if (lower.startsWith("https://")) {
        assert.ok(lower.length > 8 && lower[8] !== "/", "https:/// 這種沒有主機的不放行");
      } else if (lower.startsWith("http://")) {
        // 明文 http 只給本機，而且主機名稱要剛好結束在這裡（localhost.evil.example 不行）。
        const m = /^http:\/\/(127\.0\.0\.1|localhost)(.?)/.exec(lower);
        assert.ok(m && ["", ":", "/", "?", "#"].includes(m[2]), `放行了非本機的 http：${out}`);
      } else {
        assert.ok(/^t3(-thread)?:\/\/./.test(lower), `放行了白名單以外的協定：${out}`);
      }
    }),
    { numRuns: 2000 },
  );
  for (const bad of ["https:///evil", "https://", "t3://", "t3-thread://", "http://127.0.0.1.evil.example", "http://localhost@evil.example", "http://evil.example", "javascript:alert(1)", "https://a b", "https://a\\b", "https://a\u0000b", "https://a\u001bb", "https://a\u007fb", "t3://a\nb",`https://${"a".repeat(2050)}`]) {
    assert.equal(safeOpenUrl(bad), null, bad);
  }
  for (const good of ["https://example.com/x?y#z", "http://127.0.0.1:8765/cockpit.html", "http://localhost", "t3://thread/abc", "  t3-thread://v2/abc  "]) {
    assert.equal(safeOpenUrl(good), good.trim());
  }
});

// ---------------------------------------------------------------- 錯誤訊息遮罩（ea07dad）

test("屬性（ea07dad）：遮罩後的文字不再含任何網址或 hook 路徑；遮兩次和遮一次一樣", () => {
  const secret = fc.stringMatching(/^[A-Za-z0-9_-]{4,24}$/);
  const piece = fc.oneof(
    fc.string({ maxLength: 20 }),
    secret.map((s) => `https://hooks.example/v1/hooks/${s}`),
    secret.map((s) => `HTTP://10.0.0.5:3773/v1/hooks/${s}?token=${s}`),
    secret.map((s) => `/v1/hooks/${s}`),
    secret.map((s) => `(http://a.example/${s})`),
    fc.constantFrom(" ", "\n", '"', "'", "<", ">", "http://", "https://", "/v1/hooks/"),
  );
  fc.assert(
    fc.property(fc.array(piece, { maxLength: 8 }), (parts) => {
      const out = redactSecrets(parts.join(""));
      assert.ok(!/\bhttps?:\/\/[^\s"'<>]/i.test(out), `網址沒遮掉：${out}`);
      assert.ok(!/\/v1\/hooks\/[^\s"'<>]/i.test(out), `hook 路徑沒遮掉：${out}`);
      assert.equal(redactSecrets(out), out);
    }),
    { numRuns: 1000 },
  );
  fc.assert(
    fc.property(secret, secret, (id, token) => {
      const out = redactSecrets(`executor said: POST https://t3.example/v1/hooks/${id}?k=${token} failed, see /v1/hooks/${id}`);
      assert.ok(!out.includes(id) && !out.includes(token));
    }),
    { numRuns: 300 },
  );
  for (const v of [null, undefined, 0, {}, []]) assert.equal(typeof redactSecrets(v), "string");
});

// ---------------------------------------------------------------- 照字元截斷（16af8a0）

test("屬性（16af8a0）：照字元截斷不超過上限、是原字串的開頭、不會切出半個 emoji，轉成 UTF-8 再轉回來不變", () => {
  const text = fc.oneof(fc.string({ unit: "binary", maxLength: 60 }), fc.array(fc.constantFrom("a", "貓", "😀", "👩‍💻", "🇹🇼", "é"), { maxLength: 40 }).map((a) => a.join("")));
  fc.assert(
    fc.property(text, fc.integer({ min: 0, max: 80 }), (s, n) => {
      const out = sliceCodePoints(s, n);
      assert.ok(Array.from(out).length === Math.min(n, Array.from(s).length));
      assert.ok(s.startsWith(out));
      assert.ok(out.isWellFormed());
      assert.equal(Buffer.from(out, "utf8").toString("utf8"), out);
      assert.equal(sliceCodePoints(out, n), out);
    }),
    { numRuns: 1000 },
  );
  assert.equal(sliceCodePoints(null, 5), "");
  assert.equal(sliceCodePoints(12345, 2), "12");
});
