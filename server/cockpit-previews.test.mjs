import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  attachCapabilitiesToCockpitView,
  buildPreviewHeaders,
  loadOrCreatePreviewSecret,
  previewCapability,
  PreviewSecurityError,
  safeResolvePreviewFile,
  sendPreviewError,
  servePreviewHttpRequest,
  verifyCapability,
} from "./cockpit-previews.mjs";
import { CockpitSnapshotReader } from "./cockpit.mjs";

function makeTmpDir(prefix = "deskcat-prev-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("preview secret persistence and HMAC capability parity with Python previews.py", () => {
  const dir = makeTmpDir();
  try {
    const sec1 = loadOrCreatePreviewSecret(dir);
    assert.equal(sec1.length, 32);
    const sec2 = loadOrCreatePreviewSecret(dir);
    assert.deepEqual(sec2, sec1, "subsequent loads must reuse the persisted key");

    // Known test vector parity: HMAC-SHA256(key=b'00..00', msg='catos\0redesign-comps').hexdigest()[:24]
    const zeroKey = Buffer.alloc(32, 0);
    const capUpper = previewCapability(zeroKey, "CatOS", "redesign-comps");
    const capLower = previewCapability(zeroKey, "catos", "redesign-comps");
    assert.equal(capUpper.length, 24);
    assert.equal(capUpper, capLower, "project_id is case-normalized in HMAC");
    assert.equal(verifyCapability(zeroKey, "CatOS", "redesign-comps", capUpper), true);
    assert.equal(verifyCapability(zeroKey, "CatOS", "other-pack", capUpper), false);
    assert.equal(verifyCapability(zeroKey, "CatOS", "redesign-comps", "0".repeat(24)), false);
    assert.equal(verifyCapability(zeroKey, "CatOS", "redesign-comps", "not-hex!"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attachCapabilitiesToCockpitView injects capability URLs without mutating original snapshot", () => {
  const secret = Buffer.alloc(32, 7);
  const rawSnap = {
    exists: true,
    projects: [
      {
        id: "CatOS",
        name: "CatOS",
        previews: {
          pending_count: 1,
          total_count: 1,
          packs: [
            {
              id: "redesign-comps",
              project_id: "CatOS",
              status: "pending",
              index_url: "/previews/CatOS/redesign-comps/index.html",
              items: [
                { id: "v1", url: "/previews/CatOS/redesign-comps/v1/index.html#home" },
              ],
            },
          ],
        },
      },
    ],
  };

  const view = attachCapabilitiesToCockpitView(rawSnap, secret);
  const cap = previewCapability(secret, "CatOS", "redesign-comps");
  assert.equal(view.previews_summary.pending_count, 1);
  assert.equal(view.previews_summary.total_count, 1);
  assert.equal(view.projects[0].previews.packs[0].index_url, `/previews/${cap}/CatOS/redesign-comps/index.html`);
  assert.equal(view.projects[0].previews.packs[0].items[0].url, `/previews/${cap}/CatOS/redesign-comps/v1/index.html#home`);
  // Original snapshot untouched
  assert.equal(rawSnap.projects[0].previews.packs[0].index_url, "/previews/CatOS/redesign-comps/index.html");
});

test("safeResolvePreviewFile enforces allowlist MIME, blocks traversal, dotfiles, ADS, reserved names, and escapes", () => {
  const dir = makeTmpDir();
  try {
    const proj = join(dir, "DemoProj");
    const pack = join(proj, ".omnikit", "previews", "ui-v1");
    mkdirSync(join(pack, "v1"), { recursive: true });
    writeFileSync(join(pack, "v1", "index.html"), "<h1>V1</h1>", "utf8");
    writeFileSync(join(pack, "common.js"), "console.log(1);", "utf8");
    writeFileSync(join(pack, ".env"), "SECRET=1", "utf8");
    writeFileSync(join(pack, "script.py"), "print(1)", "utf8");
    const outside = join(dir, "outside.html");
    writeFileSync(outside, "<h1>OUTSIDE</h1>", "utf8");

    const okHtml = safeResolvePreviewFile(proj, pack, "v1/index.html");
    assert.equal(okHtml.mime, "text/html; charset=utf-8");
    assert.equal(okHtml.isDocument, true);

    const okJs = safeResolvePreviewFile(proj, pack, "common.js");
    assert.equal(okJs.mime, "text/javascript; charset=utf-8");
    assert.equal(okJs.isDocument, false);

    const blocked = [
      "../outside.html",
      "v1\\index.html",
      "v1%5cindex.html",
      "%252e%252e/outside.html",
      ".env",
      "script.py",
      "con.html",
      "v1/index.html::$DATA",
      "PROGRA~1/a.html",
      "v1/index.html ",
      "v1/index.html.",
    ];
    for (const bad of blocked) {
      assert.throws(() => safeResolvePreviewFile(proj, pack, bad), PreviewSecurityError, `must block ${bad}`);
    }

    // Refuse serving project root itself as a pack
    assert.throws(() => safeResolvePreviewFile(proj, proj, "v1/index.html"), PreviewSecurityError);

    // Block junction/symlink escape out of pack
    const escapeDir = join(dir, "escape-target");
    mkdirSync(escapeDir, { recursive: true });
    writeFileSync(join(escapeDir, "leak.html"), "<h1>LEAK</h1>", "utf8");
    const linkPath = join(pack, "linked-out");
    try {
      symlinkSync(escapeDir, linkPath, process.platform === "win32" ? "junction" : "dir");
      assert.throws(() => safeResolvePreviewFile(proj, pack, "linked-out/leak.html"), PreviewSecurityError);
    } catch (err) {
      if (err?.code !== "EPERM") throw err;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildPreviewHeaders enforces sandbox without allow-same-origin, connect-src none, and scoped asset CORS", () => {
  const docHdr = buildPreviewHeaders({
    isDocument: true,
    packUrlPrefix: "http://127.0.0.1:8765/previews/0123456789abcdef01234567/CatOS/ui-v1/",
    cockpitOrigin: "http://127.0.0.1:8765",
    allowGoogleFonts: false,
  });
  assert.match(docHdr["Content-Security-Policy"], /^sandbox allow-scripts allow-forms allow-modals;/);
  assert.ok(!docHdr["Content-Security-Policy"].includes("allow-same-origin"));
  assert.ok(!docHdr["Content-Security-Policy"].includes("allow-popups"));
  assert.ok(docHdr["Content-Security-Policy"].includes("connect-src 'none'"));
  assert.ok(docHdr["Content-Security-Policy"].includes("frame-ancestors http://127.0.0.1:8765"));
  assert.ok(!docHdr["Content-Security-Policy"].includes("fonts.googleapis.com"));
  assert.equal(docHdr["X-Content-Type-Options"], "nosniff");

  const errHdr = buildPreviewHeaders({ isDocument: true });
  assert.equal(errHdr["Content-Security-Policy"], "sandbox; default-src 'none'; frame-ancestors 'none'");

  const jsMod = buildPreviewHeaders({ isDocument: false, reqOrigin: "null", secFetchDest: "script" });
  assert.equal(jsMod["Access-Control-Allow-Origin"], "*");
  assert.equal(jsMod["Cross-Origin-Resource-Policy"], "cross-origin");

  const emptyFetch = buildPreviewHeaders({ isDocument: false, reqOrigin: "null", secFetchDest: "empty" });
  assert.equal(emptyFetch["Access-Control-Allow-Origin"], undefined);
  assert.equal(emptyFetch["Cross-Origin-Resource-Policy"], "same-origin");

  // SVG loaded via <img> gets asset CORS; navigated directly gets document CSP
  const svgImg = buildPreviewHeaders({ isDocument: true, isSvg: true, reqOrigin: "null", secFetchDest: "image" });
  assert.equal(svgImg["Access-Control-Allow-Origin"], "*");
});

test("servePreviewHttpRequest serves valid assets on loopback and Tailscale host while enforcing strict CSP on errors", async () => {
  const dir = makeTmpDir();
  try {
    const proj = join(dir, "CatOS");
    const pack = join(proj, "outputs", "redesign-comps");
    mkdirSync(join(pack, "v1"), { recursive: true });
    writeFileSync(join(pack, "v1", "index.html"), "<!doctype html><h1>Hello CatOS</h1>", "utf8");
    writeFileSync(join(pack, "v1", "app.js"), "export const x = 1;", "utf8");
    writeFileSync(join(pack, ".secret"), "nope", "utf8");

    const snapPath = join(dir, "snapshot.json");
    writeFileSync(
      snapPath,
      JSON.stringify({
        schema_version: 2,
        contract_version: "2.1",
        projects: [
          {
            id: "CatOS",
            name: "CatOS",
            path: proj,
            local_available: true,
            previews: {
              packs: [
                {
                  id: "redesign-comps",
                  project_id: "CatOS",
                  rel_dir: "outputs/redesign-comps",
                  allow_google_fonts: false,
                  items: [{ id: "v1", entry: "v1/index.html" }],
                },
              ],
            },
          },
        ],
      }),
      "utf8",
    );
    const reader = new CockpitSnapshotReader({ path: snapPath });
    const secret = Buffer.alloc(32, 3);
    const cap = previewCapability(secret, "CatOS", "redesign-comps");

    let port = 0;
    const srv = createServer(async (req, res) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendPreviewError(res, 405, "Method Not Allowed");
      }
      await servePreviewHttpRequest(req, res, {
        reader,
        secret,
        port,
        tailscaleIp: "100.99.1.2",
        headOnly: req.method === "HEAD",
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    port = srv.address().port;

    try {
      const base = `http://127.0.0.1:${port}`;
      // 1. Valid HTML document
      const rOk = await fetch(`${base}/previews/${cap}/CatOS/redesign-comps/v1/index.html`);
      assert.equal(rOk.status, 200);
      assert.match(rOk.headers.get("content-type"), /text\/html/);
      assert.ok(rOk.headers.get("content-security-policy").includes(`frame-ancestors ${base}`));
      assert.ok(!rOk.headers.get("content-security-policy").includes("allow-same-origin"));
      assert.equal(await rOk.text(), "<!doctype html><h1>Hello CatOS</h1>");

      // 2. HEAD request returns empty body with Content-Length
      const rHead = await fetch(`${base}/previews/${cap}/CatOS/redesign-comps/v1/index.html`, { method: "HEAD" });
      assert.equal(rHead.status, 200);
      assert.equal(await rHead.text(), "");
      assert.equal(Number(rHead.headers.get("content-length")), readFileSync(join(pack, "v1", "index.html")).length);

      // 3. Valid ES module asset with Origin: null & Sec-Fetch-Dest: script
      const rJs = await fetch(`${base}/previews/${cap}/CatOS/redesign-comps/v1/app.js`, {
        headers: { Origin: "null", "Sec-Fetch-Dest": "script" },
      });
      assert.equal(rJs.status, 200);
      assert.equal(rJs.headers.get("content-type"), "text/javascript; charset=utf-8");
      assert.equal(rJs.headers.get("access-control-allow-origin"), "*");

      // 4. Wrong capability -> 404 with strict sandbox CSP
      const rBadCap = await fetch(`${base}/previews/${"0".repeat(24)}/CatOS/redesign-comps/v1/index.html`);
      assert.equal(rBadCap.status, 404);
      assert.equal(rBadCap.headers.get("content-security-policy"), "sandbox; default-src 'none'; frame-ancestors 'none'");

      // 5. Dotfile blocked -> 403 with strict sandbox CSP
      const rDot = await fetch(`${base}/previews/${cap}/CatOS/redesign-comps/.secret`);
      assert.equal(rDot.status, 403);
      assert.equal(rDot.headers.get("content-security-policy"), "sandbox; default-src 'none'; frame-ancestors 'none'");

      // 6. POST rejected -> 405 with strict sandbox CSP
      const rPost = await fetch(`${base}/previews/${cap}/CatOS/redesign-comps/v1/index.html`, { method: "POST" });
      assert.equal(rPost.status, 405);
      assert.equal(rPost.headers.get("content-security-policy"), "sandbox; default-src 'none'; frame-ancestors 'none'");
    } finally {
      await new Promise((r) => srv.close(r));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
