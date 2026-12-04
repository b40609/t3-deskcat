import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AUTO_RELAY_SCOPE, DispositionStore, PAIRING_SCOPES, PAIRING_TTL_MS } from "./dispositions.mjs";
import { validateInvokeRequest } from "./http-guard.mjs";

const QUEUE = [
  { kind: "needs_me", project_id: "UAnalyze", thread_id: "9419c076-286f-4905-b984-37ab50e4c3cd", title: "UAnalyze 主線" },
  { kind: "needs_me", project_id: "brand", thread_id: "", title: "brand" },
  { kind: "sick", project_id: "CatOS", thread_id: "fe6dd131-0eb6-44df-9ed1-2ca76625c7b0", title: "Sentrix" },
];

function freshStore(nowRef = { t: Date.parse("2026-12-02T15:00:00Z") }) {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-disp-"));
  const store = new DispositionStore({
    path: join(dir, "omnikit_dispositions.json"),
    pairingPath: join(dir, "mobile_action_pairing.json"),
    now: () => nowRef.t,
  });
  return { dir, store, nowRef, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

const target = (i = 0) => ({ kind: QUEUE[i].kind, projectId: QUEUE[i].project_id, threadId: QUEUE[i].thread_id });

test("corrupt disposition ledger is preserved", () => {
  const { store, cleanup } = freshStore();
  try {
    for (const broken of ["{", "{}", "[]"]) {
      writeFileSync(store.path, broken);
      assert.throws(() => store.apply({ ...target(), action: "claim", requestId: "example-1" },
        { isLoopback: true, attentionQueue: QUEUE }), (e) => e.code === 500);
      assert.equal(readFileSync(store.path, "utf8"), broken);
    }
  } finally {
    cleanup();
  }
});

test("remote write without pairing token is refused (403) and nothing is written", () => {
  const { store, cleanup } = freshStore();
  try {
    assert.throws(
      () => store.apply({ ...target(), action: "claim", requestId: "req-noauth-1" }, { isLoopback: false, headers: {}, attentionQueue: QUEUE }),
      (e) => e.code === 403 && /未配對/.test(e.message),
    );
    assert.throws(
      () => store.apply({ ...target(), action: "claim", requestId: "req-noauth-2" }, {
        isLoopback: false,
        headers: { "x-deskcat-action-token": "A".repeat(43) },
        attentionQueue: QUEUE,
      }),
      (e) => e.code === 403 && /配對無效/.test(e.message),
    );
    assert.equal(store.list().records.length, 0);
    assert.equal(store.list().can_write, false);
  } finally {
    cleanup();
  }
});

test("paired phone claims a live item; desktop reads back the same record; retry once is replayed", () => {
  const { store, cleanup } = freshStore();
  try {
    const { token } = store.createPairing();
    const phone = { isLoopback: false, headers: { "x-deskcat-action-token": token }, attentionQueue: QUEUE };
    const args = { ...target(), action: "claim", requestId: "phone-req-0001" };

    const first = store.apply(args, phone);
    assert.equal(first.ok, true);
    assert.equal(first.by, "phone");
    assert.equal(first.changed, true);
    assert.equal(first.replayed, false);
    assert.equal(first.state, "claim");
    assert.equal(first.rev, 1);
    assert.match(first.receipt_id, /^R\d{5}-/);
    assert.match(first.effect, /不改 T3/);

    // Network retry with the same requestId: same receipt, no second effect.
    const retry = store.apply(args, phone);
    assert.equal(retry.replayed, true);
    assert.equal(retry.receipt_id, first.receipt_id);
    assert.equal(retry.rev, 1);
    assert.throws(() => store.apply({ ...args, action: "clear" }, phone), (e) => e.code === 409);

    // Double tap (new requestId, same state): accepted but changed:false, rev unchanged.
    const dbl = store.apply({ ...args, requestId: "phone-req-0002" }, phone);
    assert.equal(dbl.changed, false);
    assert.equal(dbl.rev, 1);

    // Desktop (loopback) reads back the phone's disposition.
    const desk = store.list({ isLoopback: true });
    assert.equal(desk.can_write, true);
    assert.equal(desk.records.length, 1);
    assert.equal(desk.records[0].key, `needs_me|UAnalyze|${QUEUE[0].thread_id}`);
    assert.equal(desk.records[0].state, "claim");
    assert.equal(desk.records[0].by, "phone");
    assert.equal(desk.records[0].rev, 1);

    // Phone sees can_write with its token, and a reload (new store instance on same file) still reads it back.
    assert.equal(store.list({ isLoopback: false, headers: phone.headers }).can_write, true);
    const reopened = new DispositionStore({ path: store.path, pairingPath: store.pairingPath, now: store.now });
    assert.equal(reopened.list().records[0].state, "claim");

    // Reversible: desktop clears it.
    const clr = store.apply({ ...args, action: "clear", requestId: "desk-req-0003" }, { isLoopback: true, attentionQueue: QUEUE });
    assert.equal(clr.by, "desktop");
    assert.equal(clr.changed, true);
    assert.equal(store.list().records.length, 0);
  } finally {
    cleanup();
  }
});

test("token cannot target items absent from the live attention queue", () => {
  const { store, cleanup } = freshStore();
  try {
    const { token } = store.createPairing();
    assert.throws(
      () => store.apply({ kind: "needs_me", projectId: "Ghost", threadId: "x", action: "claim", requestId: "ghost-req-01" }, {
        isLoopback: false,
        headers: { "x-deskcat-action-token": token },
        attentionQueue: QUEUE,
      }),
      (e) => e.code === 400,
    );
    assert.throws(
      () => store.apply({ ...target(), action: "dispatch", requestId: "bad-action-1" }, { isLoopback: true, attentionQueue: QUEUE }),
      (e) => e.code === 400,
    );
    assert.equal(store.list().records.length, 0);
  } finally {
    cleanup();
  }
});

test("revoked or expired pairing tokens are refused", () => {
  const { store, nowRef, cleanup } = freshStore();
  try {
    const { token } = store.createPairing();
    const phone = { isLoopback: false, headers: { "x-deskcat-action-token": token }, attentionQueue: QUEUE };
    store.apply({ ...target(1), action: "follow_up", requestId: "brand-req-01" }, phone);
    nowRef.t += PAIRING_TTL_MS + 1;
    assert.throws(() => store.apply({ ...target(1), action: "claim", requestId: "brand-req-02" }, phone), (e) => e.code === 403);
    nowRef.t -= PAIRING_TTL_MS;
    store.revokePairing();
    assert.throws(() => store.apply({ ...target(1), action: "claim", requestId: "brand-req-03" }, phone), (e) => e.code === 403);
    assert.equal(store.list().records[0].state, "follow_up");
    // Pairing file stores only a hash, never the token itself.
    const { token: t2 } = store.createPairing();
    assert.equal(readFileSync(store.pairingPath, "utf8").includes(t2), false);
  } finally {
    cleanup();
  }
});

test("quota refresh authorization allows loopback and paired phone (including legacy single-scope pairing) and rejects unpaired/revoked", () => {
  const { store, nowRef, cleanup } = freshStore();
  try {
    assert.equal(store.canRefreshQuota({ isLoopback: true, headers: {} }), true);
    assert.equal(store.authorizeQuotaRefresh({ isLoopback: true, headers: {} }), "desktop");

    // Unpaired remote -> denied.
    assert.equal(store.canRefreshQuota({ isLoopback: false, headers: {} }), false);
    assert.throws(
      () => store.authorizeQuotaRefresh({ isLoopback: false, headers: {} }),
      (e) => e.code === 403 && /未配對/.test(e.message),
    );

    // Newly minted pairing -> allowed.
    const { token, scope } = store.createPairing();
    assert.ok(scope.includes("refresh_official_agy_quota"));
    const phoneHdr = { "x-deskcat-action-token": token };
    assert.equal(store.canRefreshQuota({ isLoopback: false, headers: phoneHdr }), true);
    assert.equal(store.authorizeQuotaRefresh({ isLoopback: false, headers: phoneHdr }), "phone");

    // Legacy pairing file containing only `set_omnikit_disposition` -> still allowed without re-pairing.
    const legacy = JSON.parse(readFileSync(store.pairingPath, "utf8"));
    legacy.scope = ["set_omnikit_disposition"];
    writeFileSync(store.pairingPath, JSON.stringify(legacy), "utf8");
    assert.equal(store.canRefreshQuota({ isLoopback: false, headers: phoneHdr }), true);
    assert.equal(store.authorizeQuotaRefresh({ isLoopback: false, headers: phoneHdr }), "phone");

    // Expired or revoked -> denied.
    nowRef.t += PAIRING_TTL_MS + 1;
    assert.equal(store.canRefreshQuota({ isLoopback: false, headers: phoneHdr }), false);
    assert.throws(
      () => store.authorizeQuotaRefresh({ isLoopback: false, headers: phoneHdr }),
      (e) => e.code === 403 && /配對無效/.test(e.message),
    );
    nowRef.t -= PAIRING_TTL_MS;
    store.revokePairing();
    assert.equal(store.canRefreshQuota({ isLoopback: false, headers: phoneHdr }), false);
  } finally {
    cleanup();
  }
});

test("P2-1 auto-relay toggle needs loopback or a pairing that carries its own scope (legacy pairing is not enough)", () => {
  const { store, nowRef, cleanup } = freshStore();
  try {
    assert.ok(PAIRING_SCOPES.includes(AUTO_RELAY_SCOPE));
    assert.equal(AUTO_RELAY_SCOPE, "set_auto_relay_enabled");
    assert.equal(store.canToggleAutoRelay({ isLoopback: true, headers: {} }), true);
    assert.equal(store.authorizeAutoRelayToggle({ isLoopback: true, headers: {} }), "desktop");

    // Unpaired Tailscale peer.
    assert.equal(store.canToggleAutoRelay({ isLoopback: false, headers: {} }), false);
    assert.throws(
      () => store.authorizeAutoRelayToggle({ isLoopback: false, headers: {} }),
      (e) => e.code === 403 && /未配對/.test(e.message),
    );
    // Forged token.
    assert.throws(
      () => store.authorizeAutoRelayToggle({ isLoopback: false, headers: { "x-deskcat-action-token": "A".repeat(43) } }),
      (e) => e.code === 403 && /配對無效/.test(e.message),
    );

    const { token, scope } = store.createPairing();
    assert.deepEqual(scope, [...PAIRING_SCOPES]);
    const phoneHdr = { "x-deskcat-action-token": token };
    assert.equal(store.canToggleAutoRelay({ isLoopback: false, headers: phoneHdr }), true);
    assert.equal(store.authorizeAutoRelayToggle({ isLoopback: false, headers: phoneHdr }), "phone");

    // A pairing minted before P2-1 (disposition only, or disposition + quota) never grants the relay switch.
    for (const legacyScope of [["set_omnikit_disposition"], ["set_omnikit_disposition", "refresh_official_agy_quota"]]) {
      const legacy = JSON.parse(readFileSync(store.pairingPath, "utf8"));
      legacy.scope = legacyScope;
      writeFileSync(store.pairingPath, JSON.stringify(legacy), "utf8");
      assert.equal(store.canToggleAutoRelay({ isLoopback: false, headers: phoneHdr }), false, legacyScope.join("+"));
      assert.throws(
        () => store.authorizeAutoRelayToggle({ isLoopback: false, headers: phoneHdr }),
        (e) => e.code === 403 && /未授權自動接力/.test(e.message),
      );
      // ...but the quota refresh it already had keeps working.
      assert.equal(store.canRefreshQuota({ isLoopback: false, headers: phoneHdr }), true);
    }

    // Expired / revoked.
    const { token: t2 } = store.createPairing();
    const hdr2 = { "x-deskcat-action-token": t2 };
    assert.equal(store.canToggleAutoRelay({ isLoopback: false, headers: hdr2 }), true);
    nowRef.t += PAIRING_TTL_MS + 1;
    assert.equal(store.canToggleAutoRelay({ isLoopback: false, headers: hdr2 }), false);
    nowRef.t -= PAIRING_TTL_MS + 1;
    store.revokePairing();
    assert.throws(() => store.authorizeAutoRelayToggle({ isLoopback: false, headers: hdr2 }), (e) => e.code === 403);
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------- HTTP: real peer addresses + CSRF guard

function tailscaleIp() {
  for (const entries of Object.values(networkInterfaces())) {
    for (const e of entries ?? []) {
      const p = e.address.split(".").map(Number);
      if (e.family === "IPv4" && !e.internal && p[0] === 100 && p[1] >= 64 && p[1] < 128) return e.address;
    }
  }
  return null;
}

function post(host, port, cmd, body, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body ?? {});
    const req = request(
      { host, port, method: "POST", path: `/api/invoke/${cmd}`, headers: { "content-type": "application/json", "x-deskcat-invoke": "1", host: `${host}:${port}`, ...extraHeaders } },
      (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve({ status: res.statusCode, text: buf, json: (() => { try { return JSON.parse(buf); } catch { return null; } })() }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const ts = tailscaleIp();
test("HTTP over real loopback and Tailscale peers: desktop readback, retry once, unauthorized refused", { skip: ts ? false : "no Tailscale IPv4 on this machine" }, async () => {
  const { store, cleanup } = freshStore({ t: Date.now() });
  const isLoopbackIp = (ip) => /^(::ffff:)?127\./.test(ip) || ip === "::1";
  const srv = createServer(async (req, res) => {
    const peer = req.socket.remoteAddress ?? "";
    const guard = validateInvokeRequest(req.headers, { port: srv.address().port, tailscaleIp: ts });
    if (!guard.ok) { res.writeHead(guard.status); return res.end(guard.error); }
    let raw = "";
    for await (const c of req) raw += c;
    const cmd = req.url.slice("/api/invoke/".length);
    const ctx = { isLoopback: isLoopbackIp(peer), headers: req.headers, attentionQueue: QUEUE };
    try {
      let out;
      if (cmd === "get_omnikit_dispositions") out = store.list(ctx);
      else if (cmd === "set_omnikit_disposition") out = store.apply(JSON.parse(raw || "{}"), ctx);
      else if (cmd === "create_mobile_action_pairing") {
        if (!ctx.isLoopback) throw Object.assign(new Error("desktop only"), { code: 403 });
        out = store.createPairing();
      } else throw Object.assign(new Error("not allowed"), { code: 403 });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(e.code ?? 500);
      res.end(e.message);
    }
  });
  await new Promise((r) => srv.listen(0, "0.0.0.0", r));
  const port = srv.address().port;
  try {
    const args = { ...target(0), action: "claim", requestId: "http-phone-0001" };
    // Phone without pairing → 403.
    const denied = await post(ts, port, "set_omnikit_disposition", args);
    assert.equal(denied.status, 403);
    // Phone cannot mint its own pairing.
    assert.equal((await post(ts, port, "create_mobile_action_pairing", {})).status, 403);
    // Missing CSRF header → 403 before reaching the store.
    const noCsrf = await post(ts, port, "set_omnikit_disposition", args, { "x-deskcat-invoke": "" });
    assert.equal(noCsrf.status, 403);

    // Desktop mints a pairing, phone uses it.
    const pairing = (await post("127.0.0.1", port, "create_mobile_action_pairing", {})).json;
    const hdr = { "x-deskcat-action-token": pairing.token };
    const ok1 = await post(ts, port, "set_omnikit_disposition", args, hdr);
    assert.equal(ok1.status, 200);
    assert.equal(ok1.json.by, "phone");
    assert.equal(ok1.json.replayed, false);
    const retry = await post(ts, port, "set_omnikit_disposition", args, hdr);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.replayed, true);
    assert.equal(retry.json.receipt_id, ok1.json.receipt_id);

    // Desktop readback over loopback.
    const desk = (await post("127.0.0.1", port, "get_omnikit_dispositions", {})).json;
    assert.equal(desk.records.length, 1);
    assert.equal(desk.records[0].state, "claim");
    assert.equal(desk.records[0].by, "phone");
    assert.equal(desk.records[0].rev, 1);
  } finally {
    await new Promise((r) => srv.close(r));
    cleanup();
  }
});

test("index.mjs wiring keeps pairing loopback-only and passes headers to the disposition gate", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  for (const cmd of ["create_mobile_action_pairing", "revoke_mobile_action_pairing", "get_mobile_action_pairing"]) {
    const at = src.indexOf(`cmd === "${cmd}"`);
    assert.ok(at > 0, `${cmd} wired`);
    assert.match(src.slice(at, at + 120), /requireLoopback\(\)/, `${cmd} must stay loopback-only`);
  }
  assert.match(src, /handleInvoke\(cmd, args, \{ isLoopback: isLoopbackIp\(peer\), headers: req\.headers \}\)/);
  const set = src.indexOf('cmd === "set_omnikit_disposition"');
  assert.match(src.slice(set, set + 400), /dispositions\.apply\(/);
  // Existing loopback-only writes are untouched.
  for (const cmd of ["refresh_omnikit_cockpit", "launch_omnikit_worktree", "fix_omnikit_doctor"]) {
    const at = src.indexOf(`cmd === "${cmd}"`);
    assert.match(src.slice(at, at + 80), /requireLoopback\(\)/, `${cmd} still loopback-only`);
  }
  // P2-1: the auto-relay switch is gated by its own pairing scope before anything changes.
  const relay = src.indexOf('cmd === "set_auto_relay_enabled"');
  assert.ok(relay > 0, "set_auto_relay_enabled wired");
  const body = src.slice(relay, relay + 400);
  const gate = body.indexOf("dispositions.authorizeAutoRelayToggle(");
  assert.ok(gate > 0, "set_auto_relay_enabled must call authorizeAutoRelayToggle");
  assert.ok(gate < body.indexOf("autoRelay.setEnabled("), "authorize before setEnabled");
  const status = src.indexOf('cmd === "get_auto_relay_status"');
  assert.match(src.slice(status, status + 200), /canToggleAutoRelay\(/);
});
