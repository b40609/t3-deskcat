// The relay card's polling (src/relay.ts), run in a bare VM with a fake bridge: answers that land
// out of order, a server that is away when the page opens, and a switch racing a poll.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import vm from "node:vm";

const ts = createRequire(join(process.cwd(), "package.json"))("typescript");
const source = readFileSync(new URL("../src/relay.ts", import.meta.url), "utf8");
const built = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

const STATUS = { configured: true, recentEvents: [], executors: [], lastScanAt: null, lastError: null };
const flush = () => new Promise((r) => setImmediate(r));

/** Load the card with `call` answering through `answer(cmd, args, n)`. */
function load(answer) {
  const root = { hidden: true, innerHTML: "", handlers: {}, addEventListener(type, fn) { this.handlers[type] = fn; } };
  const intervals = [];
  const visibility = [];
  let n = 0;
  const exports = {};
  vm.runInNewContext(built, {
    exports,
    document: { hidden: false, addEventListener(type, fn) { if (type === "visibilitychange") visibility.push(fn); } },
    window: { setInterval: (fn) => intervals.push(fn) },
    localStorage: { getItem: () => null, setItem() {} },
    require(name) {
      if (name === "./i18n") return { t: (x) => x };
      assert.equal(name, "./bridge");
      return { isTauri: false, call: async (cmd, args) => answer(cmd, args, ++n) };
    },
  });
  const checked = () => / checked/.test(root.innerHTML);
  return { exports, root, intervals, visibility, checked };
}

test("a server that is away when the page opens shows the card once it answers", async () => {
  const card = load((cmd, args, n) => {
    if (n === 1) throw new Error("server restarting");
    return { ...STATUS, enabled: true };
  });
  await card.exports.setupRelay(card.root);
  assert.equal(card.root.hidden, true);
  assert.equal(card.intervals.length, 1);
  await card.intervals[0]();
  await flush();
  assert.equal(card.root.hidden, false);
  assert.equal(card.checked(), true);
});

test("an older poll answer never paints over a newer one", async () => {
  let releaseOld;
  const card = load((cmd, args, n) => {
    if (n === 2) return new Promise((r) => { releaseOld = () => r({ ...STATUS, enabled: true }); });
    if (n === 3) return { ...STATUS, enabled: false };
    return { ...STATUS, enabled: true };
  });
  await card.exports.setupRelay(card.root);
  const older = card.intervals[0]();
  await card.visibility[0]();
  await flush();
  assert.equal(card.checked(), false);
  releaseOld();
  await older;
  await flush();
  assert.equal(card.checked(), false);
});

test("a poll that left before a switch never paints the old state back", async () => {
  let releaseOld;
  let enabled = true;
  const card = load((cmd, args, n) => {
    if (cmd === "set_auto_relay_enabled") {
      enabled = args.enabled;
      return { ...STATUS, enabled };
    }
    if (n === 2) {
      const snapshot = enabled;
      return new Promise((r) => { releaseOld = () => r({ ...STATUS, enabled: snapshot }); });
    }
    return { ...STATUS, enabled };
  });
  await card.exports.setupRelay(card.root);
  const older = card.intervals[0]();
  await card.root.handlers.change({ target: { classList: { contains: () => true }, checked: false, disabled: false } });
  assert.equal(card.checked(), false);
  releaseOld();
  await older;
  await flush();
  assert.equal(card.checked(), false);
});
