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

test("R2-1: queued image upload never overwrites a subsequent Clear custom images click", async () => {
  const image = "data:image/png;base64,cGljdHVyZQ==";
  const second = panelSrc.slice(
    panelSrc.indexOf("function handleImageUpload("),
    panelSrc.indexOf("inpPetSize.addEventListener("),
  );
  const fullJs = ts.transpileModule(panelSrc.slice(startIdx, endIdx) + "\n" + second, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const init = {
    workingThreshold: 50,
    sleepingThreshold: 20,
    appearance: "system",
    customImageWorking: null,
    customImageSweating: null,
    customImageSleeping: null,
  };
  const sink = () => ({ files: [{}], value: "", addEventListener(_, fn) { this.listener = fn; } });

  async function runSequence(mode) {
    let disk = { ...init };
    let rev = 0;
    let release;
    const order = [];
    const snapshot = () => ({ settings: { ...disk }, settingsRev: ++rev });
    const s = {
      currentSettings: { ...init },
      serverSettings: { ...init },
      currentSnapshot: { settings: { ...init }, settingsRev: 0 },
      settingsRevSeen: 0,
      pendingSettings: {},
      pendingPrefs: {},
      inflightPatches: [],
      window: { setTimeout, clearTimeout },
      syncSettingsForm() {},
      renderPicks() {},
      renderAccounts() {},
      fileWorking: sink(),
      fileSweating: sink(),
      fileSleeping: sink(),
      btnClearCustom: sink(),
      FileReader: class {
        readAsDataURL() {
          this.result = image;
          this.onload();
        }
      },
      renderDashboard(response) {
        s.currentSnapshot = s.withSyncedSettings(response);
        s.currentSettings = s.currentSnapshot.settings;
      },
      async saveSettings(patch) {
        order.push(Object.keys(patch)[0]);
        disk = { ...disk, ...patch };
        const response = snapshot();
        if (order.length === 1) await new Promise((resolve) => { release = resolve; });
        return response;
      },
      async invoke(cmd) {
        assert.equal(cmd, "clear_custom_images");
        order.push("clear");
        disk = { ...disk, customImageWorking: null, customImageSweating: null, customImageSleeping: null };
        return snapshot();
      },
    };
    vm.runInNewContext(fullJs, s);
    s.showSaveFailed = () => {};
    s.commitSettings({ appearance: "dark" }, true);
    if (mode === "upload-then-clear") {
      s.fileWorking.listener();
      await s.btnClearCustom.listener();
    } else {
      await s.btnClearCustom.listener();
      s.fileWorking.listener();
    }
    release();
    await tick();
    await tick();
    return { order, disk: disk.customImageWorking, panel: s.currentSettings.customImageWorking };
  }

  const cleared = await runSequence("upload-then-clear");
  assert.deepEqual(cleared.order, ["appearance", "clear"]);
  assert.equal(cleared.disk, null, "Clear was the last operation and must win");
  assert.equal(cleared.panel, null);

  const reuploaded = await runSequence("clear-then-upload");
  assert.deepEqual(reuploaded.order, ["appearance", "clear", "customImageWorking"]);
  assert.equal(reuploaded.disk, image, "upload after Clear must run after Clear");
  assert.equal(reuploaded.panel, image);
});

test("R3-1: delayed FileReader completion after Clear is discarded and never re-uploads", async () => {
  const image = "data:image/png;base64,cGljdHVyZQ==";
  const second = panelSrc.slice(
    panelSrc.indexOf("function handleImageUpload("),
    panelSrc.indexOf("inpPetSize.addEventListener("),
  );
  const fullJs = ts.transpileModule(panelSrc.slice(startIdx, endIdx) + "\n" + second, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;

  const init = {
    workingThreshold: 50,
    sleepingThreshold: 20,
    customImageWorking: null,
    customImageSweating: null,
    customImageSleeping: null,
  };
  const sink = () => ({ files: [{}], value: "", addEventListener(_, fn) { this.listener = fn; } });
  let disk = { ...init };
  let rev = 0;
  let finishReading;
  const order = [];
  const snapshot = () => ({ settings: { ...disk }, settingsRev: ++rev });
  const s = {
    currentSettings: { ...init },
    serverSettings: { ...init },
    currentSnapshot: { settings: { ...init }, settingsRev: 0 },
    settingsRevSeen: 0,
    pendingSettings: {},
    pendingPrefs: {},
    inflightPatches: [],
    window: { setTimeout, clearTimeout },
    syncSettingsForm() {},
    renderPicks() {},
    renderAccounts() {},
    fileWorking: sink(),
    fileSweating: sink(),
    fileSleeping: sink(),
    btnClearCustom: sink(),
    FileReader: class {
      readAsDataURL() {
        finishReading = () => {
          this.result = image;
          this.onload();
        };
      }
    },
    renderDashboard(response) {
      s.currentSnapshot = s.withSyncedSettings(response);
      s.currentSettings = s.currentSnapshot.settings;
    },
    async saveSettings(patch) {
      order.push("upload");
      disk = { ...disk, ...patch };
      return snapshot();
    },
    async invoke(cmd) {
      assert.equal(cmd, "clear_custom_images");
      order.push("clear");
      disk = { ...disk, customImageWorking: null, customImageSweating: null, customImageSleeping: null };
      return snapshot();
    },
  };
  vm.runInNewContext(fullJs, s);
  s.showSaveFailed = () => {};

  s.fileWorking.listener();
  s.btnClearCustom.listener();
  await tick();
  finishReading();
  await tick();

  assert.deepEqual(order, ["clear"]);
  assert.equal(disk.customImageWorking, null);
  assert.equal(s.currentSettings.customImageWorking, null);
});
