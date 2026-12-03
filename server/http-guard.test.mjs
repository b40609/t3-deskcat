import test from "node:test";
import assert from "node:assert/strict";
import { decodeInvokeCommand, validateInvokeRequest, wrapSafeRequestHandler } from "./http-guard.mjs";

test("validateInvokeRequest accepts same-origin loopback and Tailscale invokes", () => {
  assert.deepEqual(
    validateInvokeRequest(
      {
        host: "127.0.0.1:8765",
        origin: "http://127.0.0.1:8765",
        "sec-fetch-site": "same-origin",
        "x-deskcat-invoke": "1",
      },
      { port: 8765, tailscaleIp: "100.99.191.41" },
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateInvokeRequest(
      {
        host: "localhost:8765",
        origin: "http://localhost:8765",
        "x-deskcat-invoke": "1",
      },
      { port: 8765, tailscaleIp: null },
    ),
    { ok: true },
  );
  assert.deepEqual(
    validateInvokeRequest(
      {
        host: "100.99.191.41:8765",
        origin: "http://100.99.191.41:8765",
        "sec-fetch-site": "same-origin",
        "x-deskcat-invoke": "1",
      },
      { port: 8765, tailscaleIp: "100.99.191.41" },
    ),
    { ok: true },
  );
  // Local native client (e.g. deskcat-hud.ps1) has no Origin/Sec-Fetch-Site but sends custom header + valid Host.
  assert.deepEqual(
    validateInvokeRequest(
      {
        host: "127.0.0.1:8765",
        "x-deskcat-invoke": "1",
      },
      { port: 8765, tailscaleIp: null },
    ),
    { ok: true },
  );
});

test("validateInvokeRequest blocks CSRF, missing custom header, cross-origin, and DNS rebinding", () => {
  // Missing X-DeskCat-Invoke (simple text/plain POST from arbitrary webpage)
  const noHdr = validateInvokeRequest(
    { host: "127.0.0.1:8765", origin: "https://evil.example" },
    { port: 8765 },
  );
  assert.equal(noHdr.ok, false);
  assert.equal(noHdr.status, 403);

  // Cross-origin with forged header
  const badOrigin = validateInvokeRequest(
    { host: "127.0.0.1:8765", origin: "https://evil.example", "x-deskcat-invoke": "1" },
    { port: 8765 },
  );
  assert.equal(badOrigin.ok, false);
  assert.equal(badOrigin.status, 403);

  // Cross-site Sec-Fetch-Site
  const crossSite = validateInvokeRequest(
    { host: "127.0.0.1:8765", "sec-fetch-site": "cross-site", "x-deskcat-invoke": "1" },
    { port: 8765 },
  );
  assert.equal(crossSite.ok, false);
  assert.equal(crossSite.status, 403);

  // DNS rebinding Host header
  const rebind = validateInvokeRequest(
    { host: "rebind.evil.example:8765", "x-deskcat-invoke": "1" },
    { port: 8765 },
  );
  assert.equal(rebind.ok, false);
  assert.equal(rebind.status, 403);

  // Wrong port
  const wrongPort = validateInvokeRequest(
    { host: "127.0.0.1:9999", "x-deskcat-invoke": "1" },
    { port: 8765 },
  );
  assert.equal(wrongPort.ok, false);
  assert.equal(wrongPort.status, 403);
});

test("decodeInvokeCommand handles valid commands and returns 400 on malformed URL encoding (P1-1)", () => {
  assert.deepEqual(decodeInvokeCommand("/api/invoke/get_snapshot"), { ok: true, cmd: "get_snapshot" });
  assert.deepEqual(decodeInvokeCommand("/api/invoke/update_settings"), { ok: true, cmd: "update_settings" });
  assert.deepEqual(decodeInvokeCommand("/api/invoke/foo%20bar"), { ok: true, cmd: "foo bar" });

  // Malformed percent-encoding from audit repro (`%E0%A4%A` and `%ZZ`) must not throw URIError
  const malformed1 = decodeInvokeCommand("/api/invoke/%E0%A4%A");
  assert.equal(malformed1.ok, false);
  assert.equal(malformed1.status, 400);

  const malformed2 = decodeInvokeCommand("/api/invoke/%ZZ");
  assert.equal(malformed2.ok, false);
  assert.equal(malformed2.status, 400);

  const empty = decodeInvokeCommand("/api/invoke/");
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 400);

  const wrongPath = decodeInvokeCommand("/other");
  assert.equal(wrongPath.ok, false);
  assert.equal(wrongPath.status, 404);
});

test("wrapSafeRequestHandler catches async rejections and sync throws with HTTP 500 instead of crashing (P1-1)", async () => {
  const mkRes = () => {
    const out = { status: null, headers: null, body: "", headersSent: false, writableEnded: false };
    return {
      get headersSent() { return out.headersSent; },
      get writableEnded() { return out.writableEnded; },
      writeHead(status, headers) { out.status = status; out.headers = headers; out.headersSent = true; },
      end(chunk) { if (chunk) out.body += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk); out.writableEnded = true; },
      _out: out,
    };
  };

  let logged = 0;
  const wrappedAsync = wrapSafeRequestHandler(
    async () => {
      throw new URIError("URI malformed");
    },
    { onError: () => { logged += 1; } },
  );
  const res1 = mkRes();
  wrappedAsync({ method: "POST", url: "/api/invoke/%E0%A4%A" }, res1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res1._out.status, 500);
  assert.equal(res1._out.body, "internal error");
  assert.equal(logged, 1);

  const wrappedSync = wrapSafeRequestHandler(
    () => {
      throw new TypeError("boom");
    },
    { onError: () => { logged += 1; } },
  );
  const res2 = mkRes();
  wrappedSync({ method: "GET", url: "/api/snapshot" }, res2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(res2._out.status, 500);
  assert.equal(logged, 2);
});
