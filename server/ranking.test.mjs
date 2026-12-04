// Recommendation parity (P2-5 / P2-6): one fixture, three implementations.
// - shared/ranking.mjs  → Node web panel picks + web HUD (`get_hud_data`)
// - src/focus.ts        → Tauri pet HUD (transpiled and run here in a VM, not re-implemented)
// - src-tauri/src/ranking.rs → asserts the same fixture in `shared_fixture_parity_with_node`
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";

import * as health from "../shared/account-health.mjs";
import * as ranking from "../shared/ranking.mjs";

const {
  describePick,
  formatCountdown,
  formatReason,
  normalizeStrategy,
  prepareRankableAccounts,
  selectHudPicks,
  selectRankedPicks,
} = ranking;

const FIXTURE = JSON.parse(readFileSync(new URL("../shared/ranking-fixtures.json", import.meta.url), "utf8"));
const NOW = FIXTURE.now;

function expandAccount(spec) {
  const primaryWindows = spec.windows.map(([label, pct, resetIn]) => ({
    id: label,
    label,
    remainingPercent: pct,
    resetAt: resetIn == null ? null : NOW + resetIn,
  }));
  return {
    id: spec.id,
    provider: spec.provider,
    name: spec.name,
    plan: null,
    effectiveRemaining: spec.eff,
    primaryWindows,
    extraWindows: [],
    status: spec.status,
    error: null,
    updatedAt: NOW,
  };
}

function expandCase(c) {
  const forecasts = {};
  for (const [id, f] of Object.entries(c.forecasts ?? {})) {
    forecasts[id] = { label: f.label, exhaustAt: NOW + f.exhaustIn, resetAt: null, ratePerHour: 10 };
  }
  const accountPrefs = {};
  for (const [id, alias] of Object.entries(c.aliases ?? {})) {
    accountPrefs[id] = { alias };
  }
  const cfg = {
    strategy: c.cfg.strategy,
    scope: c.cfg.scope ?? "global",
    count: c.cfg.count ?? 1,
    pinActive: Boolean(c.cfg.pinActive),
    activeId: c.cfg.activeId ?? null,
    pinnedIds: c.cfg.pinnedIds ?? [],
    providerFilter: c.cfg.providerFilter ?? "all",
  };
  return { accounts: c.accounts.map(expandAccount), accountPrefs, forecasts, cfg };
}

// ---------------------------------------------------------------- src/focus.ts in a VM

const ts = createRequire(join(process.cwd(), "package.json"))("typescript");
const focusSrc = readFileSync(new URL("../src/focus.ts", import.meta.url), "utf8");
const focusJs = ts.transpileModule(focusSrc, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function loadFocus() {
  const exports = {};
  class FixedDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [NOW * 1000]));
    }
    static now() {
      return NOW * 1000;
    }
  }
  vm.runInNewContext(focusJs, {
    exports,
    Date: FixedDate,
    require(name) {
      if (name === "../shared/ranking.mjs") return ranking;
      if (name === "./i18n") {
        return {
          t: (k, vars) => Object.entries(vars ?? {}).reduce((s, [a, b]) => s.split(`{${a}}`).join(String(b)), k),
          locale: () => "zh-TW",
          weekday: () => "週一",
        };
      }
      throw new Error(`unexpected import ${name}`);
    },
  });
  return exports;
}
const focus = loadFocus();

// ---------------------------------------------------------------- fixture parity

for (const c of FIXTURE.cases) {
  test(`fixture picks: ${c.name}`, () => {
    const { accounts, accountPrefs, forecasts, cfg } = expandCase(c);
    const prepared = prepareRankableAccounts(accounts, { accountPrefs });
    const entries = selectRankedPicks(prepared, forecasts, cfg, NOW);
    const got = entries.map((e) => [e.acc.id, describePick(e.acc, e.strategy, e.isActive, forecasts, NOW).tag]);
    assert.deepEqual(got, c.picks);
  });

  if (!c.hud) continue;
  test(`fixture HUD (shared + src/focus.ts): ${c.name}`, () => {
    const { accounts, accountPrefs, forecasts, cfg } = expandCase(c);
    const prepared = prepareRankableAccounts(accounts, { accountPrefs });
    const hudCfg = { ...cfg, count: c.hudCount ?? cfg.count };
    const shared = selectHudPicks(prepared, forecasts, hudCfg, NOW).map((e) => [
      e.acc.id,
      describePick(e.acc, e.strategy, e.isActive, forecasts, NOW).tag,
    ]);
    assert.deepEqual(shared, c.hud, "shared selectHudPicks");

    const snap = {
      accounts,
      forecasts,
      settings: {
        accountPrefs,
        hudStrategy: hudCfg.strategy,
        hudScope: hudCfg.scope,
        hudCount: hudCfg.count,
        hudPinActive: hudCfg.pinActive,
        hudPinnedIds: hudCfg.pinnedIds,
      },
    };
    const items = focus.selectHudItems(snap, hudCfg.activeId);
    assert.deepEqual(items.map((it) => [it.focus.acc.id, it.tagKey]), c.hud, "src/focus.ts selectHudItems");
    for (const it of items) assert.ok(typeof it.reason === "string" && it.reason.length > 0, "every HUD item explains itself");
  });
}

test("fixture covers every strategy and the P2-5/P2-6 behaviours", () => {
  const strategies = new Set(FIXTURE.cases.map((c) => c.cfg.strategy));
  for (const s of ranking.STRATEGIES) assert.ok(strategies.has(s), `missing strategy ${s}`);
  const allTags = new Set(FIXTURE.cases.flatMap((c) => [...c.picks, ...(c.hud ?? [])].map(([, tag]) => tag)));
  for (const tag of ["本機統計", "過期", "受限", "用盡", "使用中", "固定", "週將重設", "5h 將重設", "較早重設", "最快重設", "充裕", "偏低"]) {
    assert.ok(allTags.has(tag), `missing tag ${tag}`);
  }
});

// ---------------------------------------------------------------- P2-5 unit checks

const idleLocal = expandAccount({ id: "ag:local", provider: "antigravity", name: "Local", status: "idle", eff: 0, windows: [] });
const okLow = expandAccount({ id: "c:low", provider: "claude", name: "Low", status: "ok", eff: 15, windows: [["5h", 15, 3600]] });

test("P2-5 riskKey: local-stats-only idle account scores [0, 0, 0] (not 100 = exhausted)", () => {
  assert.deepEqual(health.riskKey(idleLocal, {}, NOW), [0, 0, 0]);
  assert.deepEqual(health.riskKey(okLow, {}, NOW), [0, 0, 85]);
  assert.ok(health.compareRiskDesc(okLow, idleLocal, {}, NOW) < 0, "a real 15% account outranks a local-only one");
});

test("P2-5 labels: local-only is 本機統計 in risk_first and never shows 用盡 / 已用完 / last-known notes", () => {
  const risk = describePick(idleLocal, "risk_first", false, {}, NOW);
  assert.equal(risk.tag, "本機統計");
  assert.equal(risk.kind, "local");
  assert.equal(formatReason(risk.reason, { now: NOW }), "無官方額度（本機統計）");
  assert.equal(risk.note, null);
  for (const [strategy, active] of [["pinned", false], ["most_left", true], ["most_left", false]]) {
    const d = describePick(idleLocal, strategy, active, {}, NOW);
    const text = formatReason(d.reason, { now: NOW });
    assert.equal(text, "無官方額度（本機統計）", `${strategy}/${active}`);
    assert.doesNotMatch(`${d.tag} ${text}`, /用盡|已用完|剩餘 0%/);
  }
  const idleWithWindows = { ...okLow, status: "idle" };
  assert.equal(describePick(idleWithWindows, "most_left", false, {}, NOW).note, "閒置 · 上次額度");
});

test("reasons render zh-TW countdowns with Rust rounding and leave {when} to the caller", () => {
  assert.equal(formatCountdown(30), "1 分鐘後");
  assert.equal(formatCountdown(61), "2 分鐘後");
  assert.equal(formatCountdown(5400), "2 小時後");
  assert.equal(formatCountdown(48 * 3600), "2 天後");
  const fc = { "c:low": { label: "5h", exhaustAt: NOW + 7200, resetAt: null, ratePerHour: 9 } };
  const d = describePick(okLow, "risk_first", false, fc, NOW);
  assert.equal(d.tag, "偏低");
  assert.equal(formatReason(d.reason, { now: NOW }), "預計 2 小時後 用完");
  assert.equal(formatReason(d.reason, { when: () => "19:40" }), "預計 19:40 用完");
  const wk = describePick(
    expandAccount({ id: "a", provider: "antigravity", name: "A", status: "ok", eff: 70, windows: [["Wk", 70, 72000]] }),
    "use_before_reset_weekly",
    false,
    {},
    NOW,
  );
  assert.equal(formatReason(wk.reason, { now: NOW }), "週額度剩 70%，20 小時後重設");
});

test("normalizeStrategy migrates the legacy id and rejects unknown values", () => {
  assert.equal(normalizeStrategy("use_before_reset"), "use_before_reset_weekly");
  assert.equal(normalizeStrategy("risk_first"), "risk_first");
  assert.equal(normalizeStrategy("bogus"), "most_left");
  assert.equal(normalizeStrategy(undefined), "most_left");
});

test("selection never mutates the caller's account list", () => {
  const { accounts, forecasts, cfg } = expandCase(FIXTURE.cases[0]);
  const before = JSON.stringify(accounts);
  selectRankedPicks(accounts, forecasts, cfg, NOW);
  selectHudPicks(accounts, forecasts, cfg, NOW);
  assert.equal(JSON.stringify(accounts), before);
});

// ---------------------------------------------------------------- drift guards

test("server/index.mjs and src/focus.ts no longer carry their own ranking engines", () => {
  const server = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  for (const fn of ["evalResetWindow", "compareResetStrategy", "buildPick", "bindingWindow"]) {
    assert.doesNotMatch(server, new RegExp(`function ${fn}\\b`), `server/index.mjs still defines ${fn}`);
  }
  assert.match(server, /from "\.\.\/shared\/ranking\.mjs"/);
  assert.match(server, /selectRankedPicks\(/);
  assert.match(server, /selectHudPicks\(/);
  for (const fn of ["sortByStrategy", "windowWastePressure", "compareMostLeftDesc", "soonestResetTs"]) {
    assert.doesNotMatch(focusSrc, new RegExp(`function ${fn}\\b`), `src/focus.ts still defines ${fn}`);
  }
  assert.match(focusSrc, /from "\.\.\/shared\/ranking\.mjs"/);
  const rust = readFileSync(new URL("../src-tauri/src/ranking.rs", import.meta.url), "utf8");
  assert.match(rust, /ranking-fixtures\.json/, "Rust must assert the same fixture");
});
