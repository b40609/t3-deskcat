import assert from "node:assert/strict";
import test from "node:test";

import {
  applySettingsPatch,
  DEFAULT_SETTINGS,
  mergeSettingsUpdate,
  sanitizeAccountPrefs,
  sanitizeSettings,
  sanitizeStringArray,
} from "./settings-sanitize.mjs";

test("P1-2: remote update_settings rejects non-object payload and refuses corrupt array/object/numeric types", () => {
  const base = {
    ...DEFAULT_SETTINGS,
    accountOrder: ["c:kai", "ag:km0529"],
    picksPinnedIds: ["c:kai"],
    hudPinnedIds: ["ag:km0529"],
    accountPrefs: { "c:kai": { alias: "Kai", hidden: false } },
  };

  assert.throws(() => mergeSettingsUpdate(base, null, { isLoopback: false }), { code: 400 });
  assert.throws(() => mergeSettingsUpdate(base, ["bad"], { isLoopback: false }), { code: 400 });
  assert.throws(() => mergeSettingsUpdate(base, "bad", { isLoopback: false }), { code: 400 });

  // Audit repro: remote sends accountOrder: { x: 1 } and corrupt types for other fields
  const merged = mergeSettingsUpdate(
    base,
    {
      accountOrder: { x: 1 },
      picksPinnedIds: "not-an-array",
      hudPinnedIds: { bad: true },
      accountPrefs: ["not-an-object"],
      modelPrices: "broken",
      workingThreshold: "999",
      sleepingThreshold: null,
      appearance: "neon-rainbow",
      accountSort: 12345,
      showForecast: "yes",
      __proto__: { polluted: true },
      unknownInjectedKey: { evil: 1 },
    },
    { isLoopback: false },
  );

  // Valid prior arrays/objects/values are preserved rather than corrupted
  assert.deepEqual(merged.accountOrder, ["c:kai", "ag:km0529"]);
  assert.deepEqual(merged.picksPinnedIds, ["c:kai"]);
  assert.deepEqual(merged.hudPinnedIds, ["ag:km0529"]);
  assert.deepEqual(merged.accountPrefs, { "c:kai": { alias: "Kai" } });
  assert.deepEqual(merged.modelPrices, {});
  assert.equal(merged.workingThreshold, 70);
  assert.equal(merged.sleepingThreshold, 20);
  assert.equal(merged.appearance, "dark");
  assert.equal(merged.accountSort, "smart");
  assert.equal(merged.showForecast, true);
  assert.equal("unknownInjectedKey" in merged, false);
  assert.equal({}.polluted, undefined);
});

test("P1-2: sanitizeSettings auto-repairs pre-existing corrupted settings.json while preserving valid fields", () => {
  const corruptOnDisk = {
    accountOrder: { x: 1 },
    hudPinnedIds: 42,
    picksPinnedIds: null,
    ignoredAccounts: "ag:foo",
    extraAccountDirs: { a: "/tmp" },
    accountPrefs: "corrupt",
    language: "en",
    panelTheme: "default",
    panelLayout: "dense",
    panelOpacity: 150,
    sleepingThreshold: 80,
    workingThreshold: 50, // must clamp above sleepingThreshold
  };

  const { settings, repaired } = sanitizeSettings(corruptOnDisk, DEFAULT_SETTINGS);
  assert.equal(repaired, true);
  assert.deepEqual(settings.accountOrder, []);
  assert.deepEqual(settings.hudPinnedIds, []);
  assert.deepEqual(settings.picksPinnedIds, []);
  assert.deepEqual(settings.ignoredAccounts, []);
  assert.deepEqual(settings.extraAccountDirs, []);
  assert.deepEqual(settings.accountPrefs, {});
  assert.equal(settings.language, "en");
  assert.equal(settings.panelTheme, "default");
  assert.equal(settings.panelLayout, "dense");
  assert.equal(settings.panelOpacity, 100);
  assert.equal(settings.sleepingThreshold, 80);
  assert.equal(settings.workingThreshold, 81);

  // Re-sanitizing already-clean settings reports repaired=false
  const second = sanitizeSettings(settings, DEFAULT_SETTINGS);
  assert.equal(second.repaired, false);
});

test("P1-2: remote update_settings drops DESKTOP_ONLY_KEYS even when absent from current settings", () => {
  const merged = mergeSettingsUpdate(
    DEFAULT_SETTINGS,
    {
      language: "en",
      hotkey: "Ctrl+Alt+X",
      panelX: 5,
      customImageWorking: "data:image/png;base64,AAAA",
      mobilePort: 9999,
      agyActiveRefreshSecs: 60,
      hudPinnedIds: ["c:x"],
    },
    { isLoopback: false },
  );
  assert.equal(merged.language, "en");
  assert.equal("hotkey" in merged, false);
  assert.equal("panelX" in merged, false);
  assert.equal("customImageWorking" in merged, false);
  assert.equal(merged.mobilePort, 8765);
  assert.equal(merged.agyActiveRefreshSecs, 180);
  assert.deepEqual(merged.hudPinnedIds, []);

  // Loopback IS allowed to update desktop-only keys (with type validation)
  const local = mergeSettingsUpdate(
    DEFAULT_SETTINGS,
    {
      hotkey: " Ctrl+Alt+X ",
      panelX: 120,
      agyActiveRefreshSecs: 300,
      hudPinnedIds: ["c:kai", "c:kai", " ", 123, "ag:km"],
    },
    { isLoopback: true },
  );
  assert.equal(local.hotkey, "Ctrl+Alt+X");
  assert.equal(local.panelX, 120);
  assert.equal(local.agyActiveRefreshSecs, 300);
  assert.deepEqual(local.hudPinnedIds, ["c:kai", "ag:km"]);
});

test("sanitizeStringArray and sanitizeAccountPrefs dedupe, trim, clamp, and reject invalid entries", () => {
  assert.deepEqual(sanitizeStringArray([" a ", "b", "a", "", 99, null]), ["a", "b"]);
  assert.deepEqual(sanitizeStringArray({ x: 1 }, ["keep"]), ["keep"]);

  const prefs = sanitizeAccountPrefs({
    "c:1": { alias: "  Ryan  ", hidden: true, notifyThreshold: 120, avatar: "javascript:alert(1)" },
    "c:2": { alias: "   ", hidden: false, excludeScore: false },
    "c:3": "not-an-object",
    "c:4": { avatar: "data:image/png;base64,iVBORw0KGgo=" },
  });
  assert.deepEqual(prefs, {
    "c:1": { alias: "Ryan", hidden: true, notifyThreshold: 90 },
    "c:4": { avatar: "data:image/png;base64,iVBORw0KGgo=" },
  });
});

test("R1 regression: >2M-char customImage* data URLs are preserved on load and loopback update while non-image URIs are rejected", () => {
  const bigImg = "data:image/png;base64," + "A".repeat(2_200_000);
  const loaded = sanitizeSettings({ ...DEFAULT_SETTINGS, customImageWorking: bigImg }, DEFAULT_SETTINGS);
  assert.equal(loaded.repaired, false);
  assert.equal(loaded.settings.customImageWorking, bigImg);

  const updated = mergeSettingsUpdate(
    DEFAULT_SETTINGS,
    { customImageWorking: bigImg, customImageSweating: "javascript:alert(1)" },
    { isLoopback: true },
  );
  assert.equal(updated.customImageWorking, bigImg);
  assert.equal(updated.customImageSweating, null);

  // Partial modelPrices entries missing required Rust fields are dropped, complete ones kept
  const withPrices = sanitizeSettings(
    {
      ...DEFAULT_SETTINGS,
      modelPrices: {
        broken: { input: 3 },
        valid: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
      },
    },
    DEFAULT_SETTINGS,
  );
  assert.deepEqual(withPrices.settings.modelPrices, {
    valid: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 6 },
  });
});

test("P2-3: two stale clients patching different keys never roll back each other (no lost update)", () => {
  const disk0 = { ...DEFAULT_SETTINGS, language: "zh-TW", accountSort: "smart", appearance: "dark" };
  // Desktop and phone both loaded disk0. Desktop changes accountSort; phone changes language.
  const afterDesktop = applySettingsPatch(disk0, { accountSort: "name" }, { isLoopback: true });
  assert.deepEqual(afterDesktop.changedKeys, ["accountSort"]);
  const afterPhone = applySettingsPatch(afterDesktop.settings, { language: "en" }, { isLoopback: false });
  assert.deepEqual(afterPhone.changedKeys, ["language"]);
  assert.equal(afterPhone.settings.accountSort, "name", "desktop's change survives the phone's later save");
  assert.equal(afterPhone.settings.language, "en");
  assert.equal(afterPhone.settings.appearance, "dark");

  // The legacy full-object path is exactly what lost the update before P2-3.
  const legacy = mergeSettingsUpdate(afterDesktop.settings, { ...disk0, language: "en" }, { isLoopback: false });
  assert.equal(legacy.accountSort, "smart", "full-object save from a stale client rolls back other keys");
});

test("P2-3: accountPrefs merge per account, null deletes, other accounts untouched", () => {
  const cur = {
    ...DEFAULT_SETTINGS,
    accountPrefs: { "c:kai": { alias: "Kai", hidden: false }, "ag:km": { hidden: true }, "x:old": { alias: "Old" } },
  };
  const { settings, changedKeys } = applySettingsPatch(
    cur,
    { accountPrefs: { "c:new": { alias: "New" }, "x:old": null, __proto__: { polluted: true } } },
    { isLoopback: false },
  );
  assert.deepEqual(changedKeys, ["accountPrefs"]);
  assert.equal(settings.accountPrefs["c:kai"].alias, "Kai");
  assert.equal(settings.accountPrefs["ag:km"].hidden, true);
  assert.equal(settings.accountPrefs["c:new"].alias, "New");
  assert.equal("x:old" in settings.accountPrefs, false);
  assert.equal({}.polluted, undefined);
  // A non-object accountPrefs patch is ignored, not a wipe.
  const kept = applySettingsPatch(cur, { accountPrefs: ["junk"] }, { isLoopback: false });
  assert.deepEqual(kept.changedKeys, []);
  assert.deepEqual(Object.keys(kept.settings.accountPrefs).sort(), ["ag:km", "c:kai", "x:old"]);
});

test("P2-3: remote patch cannot touch desktop-only keys, drops junk, rejects non-objects; loopback may", () => {
  const cur = { ...DEFAULT_SETTINGS, hotkey: "Ctrl+Alt+Q", ignoredAccounts: ["ag:old"], mobilePort: 8765 };
  const remote = applySettingsPatch(
    cur,
    { hotkey: "Ctrl+X", ignoredAccounts: [], mobilePort: 9999, unknownInjectedKey: 1, language: "ja" },
    { isLoopback: false },
  );
  assert.deepEqual(remote.changedKeys, ["language"]);
  assert.equal(remote.settings.hotkey, "Ctrl+Alt+Q");
  assert.deepEqual(remote.settings.ignoredAccounts, ["ag:old"]);
  assert.equal(remote.settings.mobilePort, 8765);
  assert.equal("unknownInjectedKey" in remote.settings, false);

  const local = applySettingsPatch(cur, { hotkey: "Ctrl+X" }, { isLoopback: true });
  assert.deepEqual(local.changedKeys, ["hotkey"]);
  for (const bad of [null, [], "x", 1]) {
    assert.throws(() => applySettingsPatch(cur, bad, { isLoopback: true }), { code: 400 });
  }
  // An empty patch is a no-op, not a reset to defaults.
  const noop = applySettingsPatch(cur, {}, { isLoopback: false });
  assert.deepEqual(noop.changedKeys, []);
  assert.equal(noop.settings.hotkey, "Ctrl+Alt+Q");
});

test("R2-3 / P2-6: Unicode alias truncation counts scalar values (matches Rust .chars().take(40))", async () => {
  const { prepareRankableAccounts, selectRankedPicks } = await import("../shared/ranking.mjs");
  const prefix = "\u{1F431}".repeat(20); // 20 scalar values, 40 UTF-16 code units
  const prefs = { a: { alias: `${prefix}z` }, b: { alias: `${prefix}a` }, long: { alias: "\u{1F431}".repeat(45) } };
  const cleaned = sanitizeSettings({ ...DEFAULT_SETTINGS, accountPrefs: prefs }).settings;
  assert.equal(Array.from(cleaned.accountPrefs.a.alias).length, 21);
  assert.equal(Array.from(cleaned.accountPrefs.b.alias).length, 21);
  assert.equal(Array.from(cleaned.accountPrefs.long.alias).length, 40, "45 emoji truncated cleanly to 40 scalar values");

  const accounts = ["a", "b"].map((id) => ({
    id,
    name: id,
    provider: "codex",
    status: "ok",
    effectiveRemaining: 90,
    primaryWindows: [{ label: "5h", remainingPercent: 90 }],
    extraWindows: [],
  }));
  const cfg = { strategy: "most_left", scope: "global", count: 1 };
  const nodePick = selectRankedPicks(prepareRankableAccounts(accounts, cleaned), {}, cfg, 1000)[0].acc.id;
  assert.equal(nodePick, "b", "preserved trailing 'a' beats 'z' identically to Rust");

  // R3-4: U+0085 (NEL) is Unicode White_Space (stripped by Rust str::trim, kept by JS String.prototype.trim).
  const nelPrefix = "A".repeat(39);
  const nelCleaned = sanitizeSettings({
    ...DEFAULT_SETTINGS,
    accountPrefs: { a: { alias: `\u0085${nelPrefix}a` }, b: { alias: `${nelPrefix}z` } },
  }).settings;
  assert.equal(nelCleaned.accountPrefs.a.alias, `${nelPrefix}a`);
  const nelPick = selectRankedPicks(prepareRankableAccounts(accounts, nelCleaned), {}, cfg, 1000)[0].acc.id;
  assert.equal(nelPick, "a", "U+0085 stripped before 40-char limit so trailing 'a' beats 'z' like Rust");
});
