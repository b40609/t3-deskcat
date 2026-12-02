import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createAutoRelayMonitor,
  discoverProjects,
  hasRelaySinceLastUserTurn,
  isAllowedWebhookUrl,
  isQuotaExhaustedError,
  pickBestRelayTarget,
  resolveT3Launcher,
} from "./auto-relay.mjs";

function mkAccount(iid, { f5 = 100, wk = 80, wkResetAt = null, status = "ok", usable = true, stale = false, ageSeconds = 30 } = {}) {
  return {
    accountId: `ag:${iid}`,
    provider: "antigravity",
    sourceKind: "t3",
    bindings: { t3InstanceId: iid },
    status,
    usable,
    stale,
    ageSeconds,
    windows: [
      { id: "gemini-5h", family: "gemini", span: "5h", remainingPercent: f5 },
      { id: "gemini-weekly", family: "gemini", span: "weekly", remainingPercent: wk, ...(wkResetAt ? { resetsAt: wkResetAt } : {}) },
    ],
  };
}

test("isAllowedWebhookUrl accepts only T3 relay hooks and loopback", () => {
  assert.equal(isAllowedWebhookUrl("https://relay.t3.codes/v1/hooks/abc/task/tok"), true);
  assert.equal(isAllowedWebhookUrl("http://127.0.0.1:3773/hook"), true);
  assert.equal(isAllowedWebhookUrl("https://evil.example/v1/hooks/abc"), false);
  assert.equal(isAllowedWebhookUrl("https://relay.t3.codes/other"), false);
  assert.equal(isAllowedWebhookUrl(""), false);
});

test("pickBestRelayTarget ranks by weekly imminent (<48h) first, then effective remaining, skipping busy & source", () => {
  const nowSec = 1_800_000_000;
  const accounts = [
    mkAccount("ag_src", { f5: 0, wk: 50 }),
    mkAccount("ag_busy", { f5: 100, wk: 95 }),
    mkAccount("ag_low", { f5: 98, wk: 24 }),
    mkAccount("ag_high", { f5: 90, wk: 78 }),
    mkAccount("ag_tiny", { f5: 1, wk: 36 }),
  ];

  const picked1 = pickBestRelayTarget({
    accounts,
    allowedInstances: ["ag_src", "ag_busy", "ag_low", "ag_high", "ag_tiny"],
    sourceInstanceId: "ag_src",
    busyInstances: new Set(["ag_busy"]),
    nowSec,
  });
  assert.equal(picked1?.instanceId, "ag_high");
  assert.equal(picked1?.effectivePct, 78);

  const accountsWithExpiring = [
    ...accounts,
    mkAccount("ag_expiring", { f5: 80, wk: 40, wkResetAt: nowSec + 12 * 3600 }),
  ];
  const picked2 = pickBestRelayTarget({
    accounts: accountsWithExpiring,
    allowedInstances: ["ag_src", "ag_busy", "ag_low", "ag_high", "ag_expiring"],
    sourceInstanceId: "ag_src",
    busyInstances: new Set(["ag_busy"]),
    nowSec,
  });
  assert.equal(picked2?.instanceId, "ag_expiring");
});

test("hasRelaySinceLastUserTurn blocks chained auto-relay but allows after a fresh user turn", () => {
  assert.equal(hasRelaySinceLastUserTurn([
    { role: "user", text: "原本任務" },
    { role: "user", text: "[OmniKit 額度接力] 請從原進度繼續" },
  ]), true);
  assert.equal(hasRelaySinceLastUserTurn([
    { role: "user", text: "[OmniKit 額度接力] 請從原進度繼續" },
    { role: "assistant", text: "完成" },
    { role: "user", text: "新的需求" },
  ]), false);
  assert.equal(isQuotaExhaustedError("Individual quota reached. Resets in 1h."), true);
  assert.equal(isQuotaExhaustedError("HTTP 503 Service Unavailable"), false);
});

test("createAutoRelayMonitor dispatches unique targets per failed thread, persists dedupe, and masks webhookUrl", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-test-"));
  const fakeHome = join(dir, "home");
  mkdirSync(join(fakeHome, ".omnikit", "cockpit"), { recursive: true });
  writeFileSync(
    join(fakeHome, ".omnikit", "cockpit", "config.json"),
    JSON.stringify({ projects: [{ id: "p2", path: "C:\\dev\\ProjB" }, { id: "p3", path: "C:\\dev\\Parked", parked: true }] }),
    "utf8",
  );

  try {
    const nowMs = Date.parse("2026-12-02T06:10:00Z");
    const cfg = {
      enabled: true,
      pollIntervalMs: 20000,
      maxFailureAgeMs: 900000,
      cutoffAt: "2026-12-02T02:00:00Z",
      webhookUrl: "https://relay.t3.codes/v1/hooks/test-env/task-1/secret-token-xyz",
      allowedInstances: ["ag_a", "ag_b", "ag_c", "ag_d"],
      projects: ["C:\\dev\\ProjA"],
      excludeTitleKeywords: ["審查", "委派"],
    };
    writeFileSync(join(dir, "auto-relay.json"), JSON.stringify(cfg), "utf8");
    writeFileSync(join(dir, "quota_v1.json"), JSON.stringify({
      schemaVersion: 1,
      accounts: [
        mkAccount("ag_a", { f5: 0, wk: 40 }),
        mkAccount("ag_b", { f5: 100, wk: 80 }),
        mkAccount("ag_c", { f5: 95, wk: 70 }),
        mkAccount("ag_d", { f5: 100, wk: 90 }), // busy on ProjB
      ],
    }), "utf8");

    assert.deepEqual(discoverProjects(cfg, fakeHome), ["C:\\dev\\ProjA", "C:\\dev\\ProjB"]);

    const posted = [];
    const t3Runner = async (args) => {
      if (args[0] === "thread" && args[1] === "list") {
        const proj = args[3];
        if (proj === "C:\\dev\\ProjA") {
          return [
            {
              threadId: "th-1",
              projectId: "proj-a",
              title: "一般開發任務 1",
              status: "failed",
              latestRunId: "run:th-1:5",
              providerInstanceId: "ag_a",
              model: "gemini-4-neon",
              parentThreadId: null,
              archived: false,
              settled: false,
              snoozed: false,
              pendingRequestCount: 0,
              pendingBackgroundTasks: [],
              updatedAt: "2026-12-02T06:08:00Z",
            },
            {
              threadId: "th-review",
              projectId: "proj-a",
              title: "PR 唯讀審查",
              status: "failed",
              latestRunId: "run:th-review:1",
              providerInstanceId: "ag_a",
              model: "gemini-4-neon",
              parentThreadId: null,
              archived: false,
              settled: false,
              snoozed: false,
              pendingRequestCount: 0,
              pendingBackgroundTasks: [],
              updatedAt: "2026-12-02T06:09:00Z",
            },
          ];
        }
        return [
          {
            threadId: "th-busy",
            projectId: "proj-b",
            title: "忙碌中",
            status: "running",
            latestRunId: "run:th-busy:2",
            providerInstanceId: "ag_d",
            model: "gemini-4-neon",
            updatedAt: "2026-12-02T06:09:30Z",
          },
          {
            threadId: "th-2",
            projectId: "proj-b",
            title: "一般開發任務 2",
            status: "failed",
            latestRunId: "run:th-2:3",
            providerInstanceId: "ag_a",
            model: "gemini-4-carbon",
            parentThreadId: null,
            archived: false,
            settled: false,
            snoozed: false,
            pendingRequestCount: 0,
            pendingBackgroundTasks: [],
            updatedAt: "2026-12-02T06:07:00Z",
          },
        ];
      }
      if (args[0] === "thread" && args[1] === "show") {
        const tid = args[args.length - 1];
        return {
          thread: { threadId: tid, status: "failed", latestRunId: tid === "th-1" ? "run:th-1:5" : "run:th-2:3" },
          messages: [{ role: "user", text: "請實作功能" }],
          error: "Individual quota reached. Resets in 2h.",
        };
      }
      throw new Error(`unexpected args: ${args.join(" ")}`);
    };

    const fetchImpl = async (url, opts) => {
      posted.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, status: 202, text: async () => "ok" };
    };

    const mon = createAutoRelayMonitor({
      configDir: dir,
      home: fakeHome,
      t3Runner,
      fetchImpl,
      nowFn: () => nowMs,
    });

    const r1 = await mon.scanOnce();
    assert.equal(r1.skipped, false);
    assert.equal(r1.projectsScanned, 2);
    assert.equal(posted.length, 2);
    // Doorbell webhook payload sends only action + eventId (zero sensitive fields leave localhost)
    assert.equal(posted[0].body.action, "quota_relay");
    assert.equal(posted[0].body.eventId, "th-1::run:th-1:5");
    assert.equal("threadTitle" in posted[0].body, false);
    assert.equal(r1.dispatched[0].threadId, "th-1");
    assert.equal(r1.dispatched[0].to, "ag_b"); // ag_d is busy, ag_b is highest free
    assert.equal(r1.dispatched[1].threadId, "th-2");
    assert.equal(r1.dispatched[1].to, "ag_c"); // ag_b was reserved for th-1, so th-2 gets ag_c

    // Status API exposes queued events with failedRunId and must never leak webhookUrl
    const status = mon.getStatus();
    assert.equal(status.enabled, true);
    assert.equal(status.configured, true);
    assert.equal(status.recentEvents[0].failedRunId, "run:th-2:3");
    assert.equal(JSON.stringify(status).includes("secret-token-xyz"), false);

    // Second scan after restart must dedupe both events
    const mon2 = createAutoRelayMonitor({
      configDir: dir,
      home: fakeHome,
      t3Runner,
      fetchImpl,
      nowFn: () => nowMs + 25_000,
    });
    const r2 = await mon2.scanOnce();
    assert.equal(r2.dispatched.length, 0);
    assert.equal(posted.length, 2);

    // Toggling off disables scanning
    const offStatus = mon2.setEnabled(false);
    assert.equal(offStatus.enabled, false);
    const r3 = await mon2.scanOnce();
    assert.equal(r3.skipped, true);
    assert.equal(r3.reason, "disabled");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("resolveT3Launcher accepts Electron .asar entry paths without requiring inner fs existsSync", () => {
  if (process.platform !== "win32") return;
  const dir = mkdtempSync(join(tmpdir(), "deskcat-t3-asar-"));
  try {
    const fakeExe = join(dir, "T3 Code.exe");
    const fakeAsar = join(dir, "server.asar");
    const fakeCmdDir = join(dir, ".t3", "bin");
    mkdirSync(fakeCmdDir, { recursive: true });
    writeFileSync(fakeExe, "stub", "utf8");
    writeFileSync(fakeAsar, "stub", "utf8");
    writeFileSync(
      join(fakeCmdDir, "t3.cmd"),
      `@echo off\r\n"${fakeExe}" "${fakeAsar}\\apps\\server\\dist\\bin.mjs" %*\r\n`,
      "utf8",
    );
    const prev = process.env.T3CODE_CLI_PATH;
    process.env.T3CODE_CLI_PATH = join(fakeCmdDir, "t3.cmd");
    try {
      const spec = resolveT3Launcher(dir);
      assert.equal(spec.exe, fakeExe);
      assert.deepEqual(spec.prefixArgs, [`${fakeAsar}\\apps\\server\\dist\\bin.mjs`]);
      assert.equal(spec.env.ELECTRON_RUN_AS_NODE, "1");
    } finally {
      if (prev === undefined) delete process.env.T3CODE_CLI_PATH;
      else process.env.T3CODE_CLI_PATH = prev;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createAutoRelayMonitor surfaces lastError when every project scan fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-relay-err-"));
  try {
    writeFileSync(join(dir, "auto-relay.json"), JSON.stringify({
      enabled: true,
      webhookUrl: "https://relay.t3.codes/v1/hooks/env/t/tok",
      projects: ["C:\\dev\\OnlyOne"],
    }), "utf8");
    const mon = createAutoRelayMonitor({
      configDir: dir,
      home: dir,
      t3Runner: async () => { throw new Error("spawn EINVAL"); },
      fetchImpl: async () => ({ ok: true, status: 200, text: async () => "ok" }),
    });
    const res = await mon.scanOnce();
    assert.equal(res.projectsOk, 0);
    assert.match(String(res.error), /spawn EINVAL/);
    assert.match(String(mon.getStatus().lastError), /spawn EINVAL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
