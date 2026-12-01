import assert from "node:assert/strict";
import { test } from "node:test";

import {
  effectiveCredChanged,
  INTERVALS,
  minIntervalFor,
  probeGate,
  t3DisabledInstanceIdsFrom,
} from "./probe-policy.mjs";

const REASONS = ["startup", "scheduled", "manual", "discover"];

test("Antigravity 憑證變動但沒在用：不探測、間隔不歸零", () => {
  assert.equal(effectiveCredChanged("antigravity", true), false);
  for (const reason of REASONS) {
    assert.equal(probeGate({ provider: "antigravity", active: false, t3Disabled: false }), "skip-inactive", reason);
  }
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: false, credChanged: true, resetPassed: false }),
    INTERVALS.antigravity.idle,
  );
});

test("Antigravity 在用：照間隔探測（憑證變動也不歸零）", () => {
  assert.equal(probeGate({ provider: "antigravity", active: true, t3Disabled: false }), "proceed");
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: true, credChanged: false, resetPassed: false }),
    INTERVALS.antigravity.active,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: true, credChanged: true, resetPassed: false }),
    INTERVALS.antigravity.active,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "manual", active: true, credChanged: true, resetPassed: false }),
    INTERVALS.antigravity.manual,
  );
});

test("manual 全體重新整理（T3 剛刷新所有憑證）：只探測在用的 Antigravity", () => {
  const accounts = [
    { id: "ag:kai", active: true, t3Disabled: false },
    { id: "ag:itri", active: false, t3Disabled: false },
    { id: "ag:stk608", active: false, t3Disabled: false },
    { id: "ag:stk824", active: false, t3Disabled: false },
    { id: "ag:lk519", active: true, t3Disabled: true },
  ];
  const probed = accounts
    .filter((a) => probeGate({ provider: "antigravity", active: a.active, t3Disabled: a.t3Disabled }) === "proceed")
    .map((a) => a.id);
  assert.deepEqual(probed, ["ag:kai"]);
});

test("T3 實例停用：Antigravity 直接跳過", () => {
  assert.equal(probeGate({ provider: "antigravity", active: true, t3Disabled: true }), "skip-t3-disabled");
  assert.equal(probeGate({ provider: "antigravity", active: false, t3Disabled: true }), "skip-t3-disabled");
});

test("Claude、Codex 行為不變", () => {
  for (const provider of ["claude", "codex"]) {
    for (const active of [true, false]) {
      for (const t3Disabled of [true, false]) {
        assert.equal(probeGate({ provider, active, t3Disabled }), "proceed");
      }
    }
    assert.equal(effectiveCredChanged(provider, true), true);
    assert.equal(minIntervalFor({ provider, reason: "scheduled", active: false, credChanged: true, resetPassed: false }), 0);
    assert.equal(minIntervalFor({ provider, reason: "manual", active: false, credChanged: false }), INTERVALS[provider].manual);
    assert.equal(minIntervalFor({ provider, reason: "scheduled", active: true, credChanged: false }), INTERVALS[provider].active);
    assert.equal(minIntervalFor({ provider, reason: "scheduled", active: false, credChanged: false }), INTERVALS[provider].idle);
    assert.equal(
      minIntervalFor({ provider, reason: "scheduled", active: false, credChanged: false, resetPassed: true }),
      INTERVALS[provider].triggered,
    );
  }
  assert.equal(
    minIntervalFor({ provider: "claude", reason: "scheduled", active: true, credChanged: false, claudeMinIntervalSecs: 1000 }),
    1000,
  );
});

test("讀 T3 settings.json：只有 enabled === false 算停用", () => {
  const ids = t3DisabledInstanceIdsFrom({
    providerInstances: {
      antigravity_on: { driver: "antigravity", enabled: true },
      antigravity_off: { driver: "antigravity", enabled: false },
      antigravity_missing: { driver: "antigravity" },
      antigravity_weird: { driver: "antigravity", enabled: "false" },
    },
  });
  assert.deepEqual([...ids].sort(), ["antigravity_off"]);
  assert.equal(t3DisabledInstanceIdsFrom(null).size, 0);
  assert.equal(t3DisabledInstanceIdsFrom({ providerInstances: [] }).size, 0);
});

test("獨立 agy CLI（單帳號）走低頻節流，不受單一資料夾 15 分鐘門檻阻擋", () => {
  assert.equal(probeGate({ provider: "antigravity", active: false, t3Disabled: false, standaloneCli: true }), "proceed");
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: true, credChanged: false, standaloneCli: true }),
    INTERVALS.antigravity_cli.active,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: false, credChanged: false, standaloneCli: true }),
    INTERVALS.antigravity_cli.idle,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "manual", active: false, credChanged: false, standaloneCli: true }),
    INTERVALS.antigravity_cli.manual,
  );
});

test("各帳號獨立 agy profile 走 5 分鐘活躍 / 30 分鐘閒置低頻節流，T3 停用仍跳過", () => {
  assert.equal(probeGate({ provider: "antigravity", active: false, t3Disabled: false, profileCli: true }), "proceed");
  assert.equal(probeGate({ provider: "antigravity", active: true, t3Disabled: true, profileCli: true }), "skip-t3-disabled");
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: true, credChanged: false, profileCli: true }),
    INTERVALS.antigravity_profile.active,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "scheduled", active: false, credChanged: false, profileCli: true }),
    INTERVALS.antigravity_profile.idle,
  );
  assert.equal(
    minIntervalFor({ provider: "antigravity", reason: "manual", active: false, credChanged: false, profileCli: true }),
    INTERVALS.antigravity_profile.manual,
  );
});
