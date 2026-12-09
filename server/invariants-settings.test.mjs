// 設定清洗的屬性測試：把修過的 bug（28efd3e P1-2、6f9fa76 P2-3、9a314f6 與 f0da096 的別名規則）
// 從「幾個例子」改成「任意輸入都要成立」的規則，並鎖住這一輪找到的兩個反例：
// 寫出孤立 surrogate（Rust 端讀到會整份設定回預設值）、快捷鍵欄位清洗兩次結果不同。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import {
  ALLOWED_SETTINGS_KEYS,
  DEFAULT_SETTINGS,
  DESKTOP_ONLY_KEYS,
  applySettingsPatch,
  mergeSettingsUpdate,
  sanitizeAccountPrefs,
  sanitizeSettings,
} from "./settings-sanitize.mjs";
import { accountDisplayName } from "../shared/ranking.mjs";

// ---------------------------------------------------------------- generators

/** 任意 UTF-16 碼元序列（含孤立 surrogate、全形空白、NEL、BOM）。 */
const utf16 = fc
  .array(
    fc.oneof(
      fc.integer({ min: 0x20, max: 0x7e }),
      fc.integer({ min: 0, max: 0xffff }),
      fc.constantFrom(0xd83d, 0xde00, 0x3000, 0x85, 0x20, 0xa0, 0xfeff, 0x2028),
    ),
    { maxLength: 90 },
  )
  .map((units) => String.fromCharCode(...units));

const wild = fc.oneof(
  fc.anything(),
  utf16,
  fc.double(),
  fc.integer(),
  fc.boolean(),
  fc.constantFrom(Number.NaN, Infinity, -Infinity, -0, 1e308, -1e308, null, undefined, "", " "),
  fc.array(utf16, { maxLength: 5 }),
);

/** 頭像：多半是真的 data URL（含壞字元、超長），偶爾是亂值。 */
const avatarArb = fc.oneof(
  utf16.map((tail) => `data:image/png;base64,${tail}`),
  fc.constantFrom("data:image/png;base64,AAAA", `data:image/png;base64,${"A".repeat(300_000)}`, "data:text/html,x", "https://x/a.png"),
  wild,
);
const prefArb = fc.oneof(
  wild,
  fc.record(
    {
      alias: fc.oneof(utf16, wild),
      hidden: fc.oneof(fc.boolean(), wild),
      excludeScore: fc.oneof(fc.boolean(), wild),
      notifyThreshold: fc.oneof(fc.integer({ min: -5, max: 120 }), fc.double(), wild),
      avatar: avatarArb,
      junk: wild,
    },
    { requiredKeys: [] },
  ),
);

/** 價格：多半是合法的非負數，夾雜 -0、負數、NaN、無限大與亂值。 */
const priceNum = fc.oneof(
  { weight: 6, arbitrary: fc.double({ min: 0, max: 500, noNaN: true }) },
  { weight: 2, arbitrary: fc.constantFrom(-0, 0, 0.25, 3, 15, 75) },
  { weight: 1, arbitrary: fc.constantFrom(-1, Number.NaN, Infinity, -Infinity, "3", null) },
  { weight: 1, arbitrary: wild },
);
const priceEntryArb = fc.oneof(
  { weight: 5, arbitrary: fc.record({ input: priceNum, output: priceNum, cacheRead: priceNum, cacheWrite: priceNum, cacheWrite1h: priceNum, junk: wild }, { requiredKeys: ["input", "output", "cacheRead", "cacheWrite"] }) },
  { weight: 1, arbitrary: fc.record({ input: priceNum, output: priceNum, cacheRead: priceNum, cacheWrite: priceNum }, { requiredKeys: [] }) },
  { weight: 1, arbitrary: wild },
);
const modelKey = fc.oneof(fc.constantFrom("claude-opus-5-5", "gpt-6", "gemini-4-neon", "__proto__", " "), utf16);

const KEYS = [...ALLOWED_SETTINGS_KEYS];
/** 長得像設定的物件：鍵多半是真的設定鍵，值什麼都有。 */
const settingsLike = fc
  .tuple(
    fc.dictionary(fc.oneof(fc.constantFrom(...KEYS), fc.constantFrom("junk", "constructor", "prototype"), utf16), wild, { maxKeys: 14 }),
    fc.option(fc.dictionary(utf16, prefArb, { maxKeys: 5 }), { nil: undefined }),
    fc.option(fc.dictionary(modelKey, priceEntryArb, { maxKeys: 4 }), { nil: undefined }),
  )
  .map(([base, prefs, prices]) => {
    const out = { ...base };
    if (prefs !== undefined) out.accountPrefs = prefs;
    if (prices !== undefined) out.modelPrices = prices;
    return out;
  });

const anyRaw = fc.oneof(settingsLike, fc.anything(), fc.constantFrom(null, undefined, 0, "", [], "{}"));

// ---------------------------------------------------------------- the contract every output must meet

const INT_RANGES = {
  petSize: [48, 128],
  sleepingThreshold: [0, 90],
  workingThreshold: [1, 99],
  refreshIntervalSecs: [30, 3600],
  uiScale: [80, 125],
  picksCount: [1, 6],
  hudCount: [1, 6],
  panelOpacity: [0, 100],
  claudeMinIntervalSecs: [60, 1800],
  mobilePort: [1024, 65535],
};
const BOOL_KEYS = Object.keys(DEFAULT_SETTINGS).filter((k) => typeof DEFAULT_SETTINGS[k] === "boolean");
const ENUM_KEYS = Object.keys(DEFAULT_SETTINGS).filter((k) => typeof DEFAULT_SETTINGS[k] === "string" && k !== "drawerHotkey");
const ARRAY_KEYS = Object.keys(DEFAULT_SETTINGS).filter((k) => Array.isArray(DEFAULT_SETTINGS[k]));
const WS_EDGE = /^\p{White_Space}|\p{White_Space}$/u;

function everyString(value, visit) {
  if (typeof value === "string") visit(value);
  else if (Array.isArray(value)) value.forEach((v) => everyString(v, visit));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      visit(k);
      everyString(v, visit);
    }
  }
}

function assertValidSettings(s) {
  assert.equal(Object.getPrototypeOf(s), Object.prototype);
  for (const k of Object.keys(s)) assert.ok(ALLOWED_SETTINGS_KEYS.has(k), `不在白名單的鍵：${k}`);
  for (const k of Object.keys(DEFAULT_SETTINGS)) assert.ok(Object.hasOwn(s, k), `缺鍵：${k}`);
  for (const [k, [min, max]] of Object.entries(INT_RANGES)) {
    assert.ok(Number.isInteger(s[k]) && s[k] >= min && s[k] <= max, `${k}=${s[k]} 超出 ${min}..${max}`);
  }
  assert.ok(s.workingThreshold > s.sleepingThreshold, "workingThreshold 一定大於 sleepingThreshold");
  assert.ok(Number.isFinite(s.agyActiveRefreshSecs));
  for (const k of BOOL_KEYS) assert.equal(typeof s[k], "boolean", k);
  for (const k of ENUM_KEYS) assert.ok(typeof s[k] === "string" && s[k].length > 0, k);
  for (const k of ["petX", "petY"]) assert.ok(s[k] === null || Number.isInteger(s[k]), k);
  for (const k of ARRAY_KEYS) {
    assert.ok(Array.isArray(s[k]), k);
    assert.equal(new Set(s[k]).size, s[k].length, `${k} 不該有重複`);
    for (const item of s[k]) assert.ok(typeof item === "string" && item.length > 0 && item === item.trim(), `${k} 的項目要是去過空白的非空字串`);
  }
  for (const [id, pref] of Object.entries(s.accountPrefs)) {
    assert.ok(id.trim().length > 0 && !["__proto__", "constructor", "prototype"].includes(id));
    assert.ok(Object.keys(pref).length > 0, "空的帳號偏好要整筆丟掉");
    if ("alias" in pref) {
      assert.ok(pref.alias.length > 0 && Array.from(pref.alias).length <= 40, "別名 1..40 個字元（Unicode 標量值）");
      assert.ok(!WS_EDGE.test(pref.alias), "別名前後不留空白（含全形空白、NEL）");
    }
    if ("notifyThreshold" in pref) assert.ok(Number.isInteger(pref.notifyThreshold) && pref.notifyThreshold >= 1 && pref.notifyThreshold <= 90);
    if ("hidden" in pref) assert.equal(pref.hidden, true);
    if ("excludeScore" in pref) assert.equal(pref.excludeScore, true);
    if ("avatar" in pref) assert.ok(pref.avatar.startsWith("data:image/") && pref.avatar.length <= 300_000);
  }
  for (const entry of Object.values(s.modelPrices)) {
    for (const f of ["input", "output", "cacheRead", "cacheWrite"]) assert.ok(Number.isFinite(entry[f]) && entry[f] >= 0);
    if ("cacheWrite1h" in entry) assert.ok(Number.isFinite(entry.cacheWrite1h) && entry.cacheWrite1h >= 0);
    for (const f of Object.keys(entry)) assert.ok(["input", "output", "cacheRead", "cacheWrite", "cacheWrite1h"].includes(f), `價格多出欄位：${f}`);
  }
  assert.ok(Array.from(s.drawerHotkey).length <= 64 && s.drawerHotkey === s.drawerHotkey.trim());
  if ("hotkey" in s) assert.ok(Array.from(s.hotkey).length <= 64 && s.hotkey === s.hotkey.trim());
  everyString(s, (str) => assert.ok(str.isWellFormed(), `孤立 surrogate：${JSON.stringify(str)}`));
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s, "寫進 settings.json 再讀回來要一模一樣");
}

// ---------------------------------------------------------------- properties

test("屬性（28efd3e P1-2）：任何輸入清洗後都是完整、型別與範圍都對的設定，而且不會丟例外", () => {
  fc.assert(
    fc.property(anyRaw, anyRaw, (raw, fallback) => {
      assertValidSettings(sanitizeSettings(raw).settings);
      assertValidSettings(sanitizeSettings(raw, fallback).settings);
    }),
    { numRuns: 400 },
  );
});

test("屬性：清洗過的設定再清洗一次不會變，也不會被判成需要修復", () => {
  fc.assert(
    fc.property(anyRaw, (raw) => {
      const once = sanitizeSettings(raw).settings;
      const twice = sanitizeSettings(once);
      assert.deepEqual(twice.settings, once);
      assert.equal(twice.repaired, false);
    }),
    { numRuns: 400 },
  );
});

test("回歸：快捷鍵欄位照字元截到 64 個，不切半 emoji、截完不留尾端空白", () => {
  const emoji = `${"x".repeat(63)}😀tail`;
  const spaced = `${"x".repeat(63)} y`;
  for (const key of ["drawerHotkey", "hotkey"]) {
    const cut = sanitizeSettings({ [key]: emoji }).settings[key];
    assert.equal(cut, `${"x".repeat(63)}😀`);
    assert.ok(cut.isWellFormed());
    const trimmed = sanitizeSettings({ [key]: spaced }).settings[key];
    assert.equal(trimmed, "x".repeat(63));
    assert.equal(sanitizeSettings({ [key]: trimmed }).settings[key], trimmed);
  }
});

test("回歸：孤立 surrogate 進不了 settings.json（陣列項目與物件鍵丟掉，別名與快捷鍵換成替代字元）", () => {
  const lone = "\ud83d";
  const { settings } = applySettingsPatch(
    {},
    {
      accountOrder: ["ok", lone, `a${lone}`],
      picksPinnedIds: [`\udc00x`],
      accountPrefs: { [lone]: { hidden: true }, good: { alias: `Kai${lone}`, avatar: `data:image/png;base64,${lone}` } },
      modelPrices: { [`m${lone}`]: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 } },
    },
    { isLoopback: false },
  );
  assert.deepEqual(settings.accountOrder, ["ok"]);
  assert.deepEqual(settings.picksPinnedIds, []);
  assert.deepEqual(settings.accountPrefs, { good: { alias: "Kai�" } });
  assert.deepEqual(settings.modelPrices, {});
  const local = applySettingsPatch({}, { drawerHotkey: `Alt+${lone}`, customImageWorking: `data:image/png;base64,${lone}` }, { isLoopback: true }).settings;
  assert.equal(local.drawerHotkey, "Alt+�");
  assert.equal(local.customImageWorking, null);
  assert.ok(!JSON.stringify(settings).includes("\\ud83d") && !JSON.stringify(local).includes("\\ud83d"));
});

test("屬性（28efd3e P1-2、401b295）：遠端送什麼都改不到桌機專屬的鍵；本機才改得到", () => {
  fc.assert(
    fc.property(settingsLike, settingsLike, (current, patch) => {
      const before = sanitizeSettings(current).settings;
      for (const apply of [applySettingsPatch, (c, p, o) => ({ settings: mergeSettingsUpdate(c, p, o) })]) {
        const { settings } = apply(current, patch, { isLoopback: false });
        assertValidSettings(settings);
        for (const k of DESKTOP_ONLY_KEYS) {
          assert.equal(Object.hasOwn(settings, k), Object.hasOwn(before, k), `${k} 不該因為遠端請求出現或消失`);
          assert.deepEqual(settings[k], before[k], `${k} 被遠端改掉了`);
        }
      }
    }),
    { numRuns: 300 },
  );
  const local = applySettingsPatch({}, { mobilePort: 9000, hudCount: 4 }, { isLoopback: true }).settings;
  assert.equal(local.mobilePort, 9000);
  assert.equal(local.hudCount, 4);
});

test("屬性：update_settings 的內容不是物件就回 400，是物件就一定不丟例外", () => {
  fc.assert(
    fc.property(settingsLike, fc.anything(), fc.boolean(), (current, patch, isLoopback) => {
      const isObject = patch !== null && typeof patch === "object" && !Array.isArray(patch);
      for (const apply of [applySettingsPatch, mergeSettingsUpdate]) {
        if (isObject) apply(current, patch, { isLoopback });
        else assert.throws(() => apply(current, patch, { isLoopback }), (err) => err.code === 400);
      }
    }),
    { numRuns: 300 },
  );
});

// P2-3：兩個裝置各改各的欄位，先後順序不影響結果，誰也不會把對方剛改的蓋回去。
const LEGAL = {
  petSize: [48, 96, 128],
  scoreMode: ["max_avg", "all_avg"],
  refreshIntervalSecs: [30, 60, 3600],
  notifyEnabled: [true, false],
  uiScale: [80, 100, 125],
  appearance: ["system", "light", "dark"],
  usageDisplay: ["used", "remaining"],
  resetFormat: ["absolute", "relative"],
  paceTick: ["on", "ahead", "off"],
  language: ["system", "en", "zh-TW", "ja"],
  showPicks: [true, false],
  picksStrategy: ["most_left", "risk_first", "pinned"],
  picksScope: ["per_provider", "global"],
  picksProvider: ["all", "claude", "codex"],
  picksCount: [1, 3, 6],
  picksPinActive: [true, false],
  picksPinnedIds: [[], ["a", "b"]],
  accountOrder: [[], ["x"], ["y", "x"]],
  accountSort: ["smart", "manual", "name"],
  accountGroupByProvider: [true, false],
  panelLayout: ["classic", "dense"],
  panelTheme: ["glass", "ios", "default"],
  panelOpacity: [0, 50, 100],
  compactAccounts: [true, false],
  claudeMinIntervalSecs: [60, 600, 1800],
  showForecast: [true, false],
  showUsageStats: [true, false],
  trayStyle: ["number", "ring", "icon"],
  sleepingThreshold: [0, 20, 60],
};
const legalPatch = fc
  .shuffledSubarray(Object.keys(LEGAL), { minLength: 2 })
  .chain((keys) =>
    fc.tuple(
      fc.constant(keys),
      fc.integer({ min: 1, max: keys.length - 1 }),
      fc.tuple(...keys.map((k) => fc.constantFrom(...LEGAL[k]))),
    ),
  )
  .map(([keys, cut, values]) => {
    const entries = keys.map((k, i) => [k, values[i]]);
    return [Object.fromEntries(entries.slice(0, cut)), Object.fromEntries(entries.slice(cut))];
  });

test("屬性（6f9fa76 P2-3）：兩邊各改不同的鍵，先後順序不影響結果，兩邊的改動都留著", () => {
  fc.assert(
    fc.property(legalPatch, fc.boolean(), ([a, b], isLoopback) => {
      const opts = { isLoopback };
      const base = sanitizeSettings({}).settings;
      const ab = applySettingsPatch(applySettingsPatch(base, a, opts).settings, b, opts).settings;
      const ba = applySettingsPatch(applySettingsPatch(base, b, opts).settings, a, opts).settings;
      assert.deepEqual(ab, ba);
      for (const [k, v] of Object.entries({ ...a, ...b })) assert.deepEqual(ab[k], v, `${k} 的改動不見了`);
      const touched = new Set([...Object.keys(a), ...Object.keys(b)]);
      for (const k of Object.keys(base)) {
        // sleepingThreshold 會把 workingThreshold 往上推，這一對另外由「一定大於」的規則管。
        if (!touched.has(k) && k !== "workingThreshold") assert.deepEqual(ab[k], base[k], `${k} 沒人改卻變了`);
      }
    }),
    { numRuns: 300 },
  );
});

test("屬性（6f9fa76 P2-3）：accountPrefs 逐帳號合併，改甲不動乙，null 才是刪除", () => {
  const ids = fc.uniqueArray(fc.constantFrom("claude:a", "claude:b", "codex:main", "ag:x", "ag:y", "帳號 六"), { minLength: 3, maxLength: 6 });
  const pref = fc.constantFrom({ alias: "甲" }, { hidden: true }, { excludeScore: true }, { notifyThreshold: 30 }, { alias: "乙", hidden: true });
  fc.assert(
    fc.property(ids, pref, pref, pref, (list, p0, p1, p2) => {
      const [keep, edit, drop] = list;
      const base = sanitizeSettings({ accountPrefs: { [keep]: p0, [edit]: p0, [drop]: p1 } }).settings;
      const a = { accountPrefs: { [edit]: p2 } };
      const b = { accountPrefs: { [drop]: null } };
      const ab = applySettingsPatch(applySettingsPatch(base, a).settings, b).settings;
      const ba = applySettingsPatch(applySettingsPatch(base, b).settings, a).settings;
      assert.deepEqual(ab, ba);
      assert.deepEqual(ab.accountPrefs, { [keep]: p0, [edit]: p2 });
    }),
    { numRuns: 200 },
  );
});

test("屬性：原型鍵（__proto__、constructor、prototype）不會污染結果，也不會留在設定裡", () => {
  const poison = fc.constantFrom("__proto__", "constructor", "prototype");
  fc.assert(
    fc.property(poison, poison, fc.jsonValue(), (top, nested, value) => {
      const patch = JSON.parse(
        `{${JSON.stringify(top)}:{"polluted":1},"accountPrefs":{${JSON.stringify(nested)}:{"alias":"x","polluted":1}},` +
          `"modelPrices":{${JSON.stringify(nested)}:{"input":1,"output":1,"cacheRead":1,"cacheWrite":1}},"junk":${JSON.stringify(value)}}`,
      );
      for (const settings of [applySettingsPatch({}, patch, { isLoopback: true }).settings, sanitizeSettings(patch).settings]) {
        assertValidSettings(settings);
        assert.deepEqual(settings.accountPrefs, {});
        assert.deepEqual(settings.modelPrices, {});
      }
      assert.equal({}.polluted, undefined);
      assert.equal(Object.prototype.polluted, undefined);
    }),
    { numRuns: 100 },
  );
});

// f0da096 / 9a314f6：別名的空白與長度規則要和 Rust `str::trim()` + `.chars().take(40)` 同一套。
// 下面 25 個就是 Unicode White_Space 屬性的全部字元。
const WHITE_SPACE = [
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
  0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
].map((c) => String.fromCodePoint(c));
const ws = fc.array(fc.constantFrom(...WHITE_SPACE), { maxLength: 4 }).map((a) => a.join(""));
/** 中間可以有空白、頭尾不是空白的非空字串（含 emoji 與中日文）。 */
const core = fc
  .array(fc.constantFrom("a", "Z", "貓", "ｶ", "😀", "👩‍💻", "é", " ", "　", "-"), { minLength: 1, maxLength: 60 })
  .map((a) => a.join("").replace(/^\p{White_Space}+|\p{White_Space}+$/gu, ""))
  .filter((s) => s.length > 0);

test("屬性（f0da096）：別名前後任何 Unicode 空白都會去掉，設定與顯示名稱兩邊結果一致", () => {
  fc.assert(
    fc.property(ws, core, ws, (lead, body, tail) => {
      const raw = `${lead}${body}${tail}`;
      const alias = sanitizeAccountPrefs({ x: { alias: raw } }).x.alias;
      const expected = Array.from(body).slice(0, 40).join("").replace(/\p{White_Space}+$/u, "");
      assert.equal(alias, expected);
      const shown = accountDisplayName({ id: "x", name: "原名" }, { x: { alias: raw } });
      assert.equal(shown, body);
      if (Array.from(body).length <= 40) assert.equal(alias, shown);
    }),
    { numRuns: 300 },
  );
});

test("屬性（f0da096）：只有空白的別名等於沒設，顯示原本的名稱", () => {
  fc.assert(
    fc.property(ws, (blank) => {
      assert.deepEqual(sanitizeAccountPrefs({ x: { alias: blank } }), {});
      assert.equal(accountDisplayName({ id: "x", name: "原名" }, { x: { alias: blank } }), "原名");
    }),
    { numRuns: 100 },
  );
});

test("屬性（9a314f6）：別名照字元數截到 40 個，任何輸入都不會切出半個 emoji", () => {
  fc.assert(
    fc.property(utf16, (raw) => {
      const out = sanitizeAccountPrefs({ x: { alias: raw } });
      if (!out.x) return;
      const alias = out.x.alias;
      assert.ok(alias.isWellFormed());
      assert.ok(Array.from(alias).length <= 40 && alias.length > 0);
      assert.ok(!WS_EDGE.test(alias));
      // 截斷只會拿掉尾巴：結果一定是「去掉前導空白後的原字串」的開頭。
      const head = raw.toWellFormed().replace(/^\p{White_Space}+/u, "");
      assert.ok(head.startsWith(alias));
      assert.deepEqual(sanitizeAccountPrefs(out), out);
    }),
    { numRuns: 400 },
  );
  // 超過 40 個字元、而且第 40 個附近就是 emoji 的長別名：留下的剛好是前 40 個字元。
  const long = fc.array(fc.constantFrom("😀", "a", "貓", "👩‍💻", "é", "🇹🇼"), { minLength: 41, maxLength: 80 }).map((a) => a.join(""));
  fc.assert(
    fc.property(long, (raw) => {
      const alias = sanitizeAccountPrefs({ x: { alias: raw } }).x.alias;
      assert.equal(alias, Array.from(raw).slice(0, 40).join(""));
      assert.equal(Array.from(alias).length, 40);
    }),
    { numRuns: 200 },
  );
});

// ---------------------------------------------------------------- 產生器沒有空轉

test("產生器：真的產生得出留得下來的帳號偏好、頭像與價格（上面的斷言不是空轉）", () => {
  const seen = { prefs: 0, alias: 0, avatar: 0, notify: 0, hidden: 0, prices: 0, price1h: 0 };
  for (const raw of fc.sample(settingsLike, { numRuns: 2000, seed: 20261209 })) {
    const s = sanitizeSettings(raw).settings;
    const prefs = Object.values(s.accountPrefs);
    const prices = Object.values(s.modelPrices);
    if (prefs.length) seen.prefs += 1;
    if (prefs.some((p) => "alias" in p)) seen.alias += 1;
    if (prefs.some((p) => "avatar" in p)) seen.avatar += 1;
    if (prefs.some((p) => "notifyThreshold" in p)) seen.notify += 1;
    if (prefs.some((p) => "hidden" in p)) seen.hidden += 1;
    if (prices.length) seen.prices += 1;
    if (prices.some((p) => "cacheWrite1h" in p)) seen.price1h += 1;
  }
  for (const [what, n] of Object.entries(seen)) assert.ok(n >= 50, `2000 筆裡只有 ${n} 筆留得下 ${what}`);
});

test("回歸：價格是 -0 時存成 0，寫進 settings.json 再讀回來一模一樣", () => {
  const raw = JSON.parse('{"modelPrices":{"m":{"input":-0,"output":1,"cacheRead":-0,"cacheWrite":0,"cacheWrite1h":-0}}}');
  const { settings } = sanitizeSettings(raw);
  assert.deepEqual(settings.modelPrices, { m: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 } });
  for (const v of Object.values(settings.modelPrices.m)) assert.ok(!Object.is(v, -0));
  assert.deepEqual(JSON.parse(JSON.stringify(settings)), settings);
});
