import test from "node:test";
import assert from "node:assert/strict";
import { validateInvokeRequest } from "./http-guard.mjs";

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
