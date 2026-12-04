// P2-3: panel settings sync (single-flight coalescing + rev monotonicity).
// Extracts the real `hasPendingSettings`..`commitSettings` block from `src/panel.ts`
// (transpiled with TypeScript) so regressions in the actual panel code fail here.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const ts = createRequire(join(process.cwd(), "package.json"))("typescript");
const panelSrc = readFileSync(new URL("../src/panel.ts", import.meta.url), "utf8");
const startIdx = panelSrc.indexOf("function hasPendingSettings(");
const endIdx = panelSrc.indexOf("// ------------------------------------------------------------------ events", panelSrc.indexOf("function commitSettings("));
assert.ok(startIdx > 0 && endIdx > startIdx, "failed to locate settings sync block in src/panel.ts");
const logicJs = ts.transpileModule(panelSrc.slice(startIdx, endIdx), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const tick = () => new Promise((resolve) => setImmediate(resolve));

function createHarness(initial = { appearance: "system", language: "zh-TW", workingThreshold: 70, sleepingThreshold: 20, accountPrefs: {} }) {
  const saves = [];
  const toastErrors = [];
  const timers = new Map();
  let nextTimerId = 1;
  const state = {
    currentSettings: { ...initial },
    currentSnapshot: { settings: { ...initial }, settingsRev: 100 },
    settingsRevSeen: 100,
    serverSettings: { ...initial },
    pendingSettings: {},
    pendingPrefs: {},
    inflightPatches: [],
    window: {
      setTimeout(fn) {
        const id = nextTimerId++;
        timers.set(id, fn);
        return id;
      },
      clearTimeout(id) {
        timers.delete(id);
      },
    },
    syncSettingsForm() {},
    renderPicks() {},
    renderAccounts() {},
    showSaveFailed(err) {
      toastErrors.push(err);
    },
    renderDashboard(snap) {
      state.currentSnapshot = state.withSyncedSettings(snap);
      state.currentSettings = state.currentSnapshot.settings;
    },
    saveSettings(patch, full) {
      return new Promise((resolve, reject) => {
        saves.push({ patch, full, resolve, reject });
      });
    },
  };
  vm.runInNewContext(logicJs, state);
  // Override the DOM toast helper after loading so tests can assert failed saves without a DOM.
  state.showSaveFailed = (err) => toastErrors.push(err);
  return {
    state,
    saves,
    toastErrors,
    runTimers() {
      const fns = [...timers.values()];
      timers.clear();
      for (const fn of fns) fn();
    },
  };
}

test("rapid consecutive immediate edits serialize single-flight in intent order without flashing older values", async () => {
  const { state, saves } = createHarness();
  state.commitSettings({ appearance: "dark" }, true);
  state.commitSettings({ appearance: "light" }, true);

  // Single-flight: only the first request is in flight; the second waits queued so the server can
  // never receive them out of order and a newer response can never be overlaid by an older pending edit.
  assert.equal(saves.length, 1);
  assert.equal(saves[0].patch.appearance, "dark");
  assert.equal(state.currentSettings.appearance, "light", "UI stays at the latest intent");

  let disk = { ...state.serverSettings };
  let rev = 100;

  // Complete request #1: server confirms "dark" at rev 101, UI must still show queued "light".
  disk = { ...disk, ...saves[0].patch };
  saves[0].resolve({ settings: { ...disk }, settingsRev: ++rev });
  await tick();

  assert.equal(state.serverSettings.appearance, "dark");
  assert.equal(state.settingsRevSeen, 101);
  assert.equal(state.currentSettings.appearance, "light", "older server confirmation never flashes over newer queued intent");

  // Request #2 is now automatically dispatched in order.
  assert.equal(saves.length, 2);
  assert.equal(saves[1].patch.appearance, "light");
  disk = { ...disk, ...saves[1].patch };
  saves[1].resolve({ settings: { ...disk }, settingsRev: ++rev });
  await tick();

  assert.equal(disk.appearance, "light");
  assert.equal(state.serverSettings.appearance, "light");
  assert.equal(state.currentSettings.appearance, "light");
  assert.equal(state.settingsRevSeen, 102);
  assert.equal(state.inflightPatches.length, 0);
});

test("multiple edits while a save is in flight coalesce into one follow-up patch", async () => {
  const { state, saves } = createHarness();
  state.commitSettings({ appearance: "dark" }, true);
  state.commitSettings({ appearance: "light" }, true);
  state.commitSettings({ appearance: "system", language: "en" }, true);

  assert.equal(saves.length, 1);
  assert.deepEqual({ ...saves[0].patch }, { appearance: "dark" });

  saves[0].resolve({ settings: { ...state.serverSettings, appearance: "dark" }, settingsRev: 101 });
  await tick();

  assert.equal(saves.length, 2);
  assert.deepEqual({ ...saves[1].patch }, { appearance: "system", language: "en" });

  saves[1].resolve({ settings: { ...state.serverSettings, appearance: "system", language: "en" }, settingsRev: 102 });
  await tick();

  assert.equal(state.currentSettings.appearance, "system");
  assert.equal(state.currentSettings.language, "en");
});

test("failed in-flight edit reverts only its own keys while preserving and flushing newer queued edits", async () => {
  const { state, saves, toastErrors } = createHarness();
  state.commitSettings({ appearance: "dark" }, true);
  state.commitSettings({ language: "ja" }, true);

  assert.equal(saves.length, 1);
  saves[0].reject(new Error("HTTP 503 locked"));
  await tick();

  assert.equal(toastErrors.length, 1);
  assert.equal(state.currentSettings.appearance, "system", "failed appearance edit rolled back to server value");
  assert.equal(state.currentSettings.language, "ja", "newer queued language edit survives and flushes");
  assert.equal(saves.length, 2);
  assert.deepEqual({ ...saves[1].patch }, { language: "ja" });

  saves[1].resolve({ settings: { ...state.serverSettings, language: "ja" }, settingsRev: 101 });
  await tick();

  assert.equal(state.currentSettings.appearance, "system");
  assert.equal(state.currentSettings.language, "ja");
});

test("older poll snapshot never clobbers a newer server rev, while newer remote edits merge cleanly", async () => {
  const { state, saves } = createHarness();
  state.commitSettings({ appearance: "dark" }, true);

  // A newer remote snapshot arrives from another device while our save is in flight.
  state.renderDashboard({
    settings: { ...state.serverSettings, language: "en" },
    settingsRev: 101,
  });
  assert.equal(state.currentSettings.language, "en", "remote edit adopted");
  assert.equal(state.currentSettings.appearance, "dark", "in-flight local edit preserved on top");

  // A stale poll arrives with rev 99: ignored.
  state.renderDashboard({
    settings: { ...state.serverSettings, language: "zh-TW" },
    settingsRev: 99,
  });
  assert.equal(state.currentSettings.language, "en");
  assert.equal(state.settingsRevSeen, 101);

  saves[0].resolve({
    settings: { ...state.serverSettings, language: "en", appearance: "dark" },
    settingsRev: 102,
  });
  await tick();
  assert.equal(state.currentSettings.language, "en");
  assert.equal(state.currentSettings.appearance, "dark");
  assert.equal(state.settingsRevSeen, 102);
});
