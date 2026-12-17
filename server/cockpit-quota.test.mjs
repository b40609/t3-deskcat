// 指揮台 Claude／Codex 額度列的顯示規則（12-02 跨功能驗收「額度取值混桶」的回歸）。
import test from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { quotaRowView, tightestWindow } from "../shared/cockpit-quota.mjs";

const NOW = 1_800_000_000;
const iso = (sec) => new Date(sec * 1000).toISOString();

const windowArb = fc.record({
  label: fc.constantFrom("5h", "Wk", "Wk Opus", "Mo"),
  remainingPercent: fc.oneof(fc.double({ min: -50, max: 150, noNaN: true }), fc.constant(Number.NaN)),
  resetAt: fc.oneof(fc.constant(null), fc.integer({ min: NOW - 10 * 86_400, max: NOW + 10 * 86_400 })),
});
const deskArb = fc.record({
  id: fc.constantFrom("claude:cl_a", "codex:main", "claude:default", "ag:x"),
  status: fc.constantFrom("ok", "stale", "idle", "expired", "error"),
  t3Disabled: fc.boolean(),
  primaryWindows: fc.array(windowArb, { maxLength: 4 }),
  updatedAt: fc.oneof(fc.constant(0), fc.integer({ min: NOW - 10 * 86_400, max: NOW })),
});
const summaryArb = fc.record({
  provider: fc.constantFrom("claude", "codex", "agy", ""),
  instance: fc.constantFrom("cl_a", "main", "", "default"),
  used_pct: fc.oneof(fc.constant(null), fc.double({ min: -50, max: 150, noNaN: true })),
  resets_at: fc.oneof(
    fc.constant(null),
    fc.constant("not a date"),
    fc.integer({ min: NOW - 10 * 86_400, max: NOW + 10 * 86_400 }).map(iso),
  ),
});

test("屬性：百分比一定是 0–100 的整數或 null；已過重設的舊觀測一律不給百分比", () => {
  fc.assert(
    fc.property(summaryArb, fc.array(deskArb, { maxLength: 4 }), (summary, desk) => {
      const view = quotaRowView(summary, desk, NOW);
      assert.ok(view.windows.length >= 1);
      for (const w of view.windows) {
        if (w.remainingPercent != null) {
          assert.ok(Number.isInteger(w.remainingPercent) && w.remainingPercent >= 0 && w.remainingPercent <= 100);
          // 有百分比 ⇒ 不是待更新；而且重設時間（若有）還沒到，或觀測晚於重設
          assert.equal(w.pending, false);
          if (w.resetAt != null && w.resetAt <= NOW) {
            assert.equal(view.source, "deskcat");
            assert.ok(view.observedAt != null && view.observedAt >= w.resetAt);
          }
        }
        if (w.pending) assert.equal(w.remainingPercent, null);
      }
      const tight = tightestWindow(view);
      const shown = view.windows.filter((w) => w.remainingPercent != null);
      assert.equal(tight == null, shown.length === 0);
      if (tight) assert.equal(tight.remainingPercent, Math.min(...shown.map((w) => w.remainingPercent)));
    }),
    { numRuns: 300 },
  );
});

test("屬性：對得上 DeskCat 帳號就逐視窗顯示（數量與標籤不變），對不上只有一個未標示視窗", () => {
  fc.assert(
    fc.property(summaryArb, fc.array(deskArb, { maxLength: 4 }), (summary, desk) => {
      const view = quotaRowView(summary, desk, NOW);
      const id = `${summary.provider}:${summary.instance || "default"}`;
      const match =
        summary.provider === "claude" || summary.provider === "codex"
          ? desk.find((a) => a.id === id && a.status !== "expired" && !a.t3Disabled && a.primaryWindows.length > 0)
          : undefined;
      if (match) {
        assert.equal(view.source, "deskcat");
        assert.deepEqual(view.windows.map((w) => w.label), match.primaryWindows.map((w) => w.label));
      } else {
        assert.equal(view.source, "collector");
        assert.equal(view.windows.length, 1);
        assert.equal(view.windows[0].label, null);
        assert.equal(view.observedAt, null);
      }
    }),
    { numRuns: 300 },
  );
});

test("例子：採集器把 5 小時 22%、週 78% 混成一個數字時，改用 DeskCat 的逐視窗資料", () => {
  const desk = [
    {
      id: "claude:cl_a",
      updatedAt: NOW - 60,
      primaryWindows: [
        { label: "5h", remainingPercent: 78, resetAt: NOW + 3600 },
        { label: "Wk", remainingPercent: 22.4, resetAt: NOW + 4 * 86_400 },
      ],
    },
  ];
  const view = quotaRowView({ provider: "claude", instance: "cl_a", used_pct: 78, resets_at: iso(NOW + 3600) }, desk, NOW);
  assert.deepEqual(view, {
    source: "deskcat",
    observedAt: NOW - 60,
    windows: [
      { label: "5h", remainingPercent: 78, resetAt: NOW + 3600, pending: false },
      { label: "Wk", remainingPercent: 22, resetAt: NOW + 4 * 86_400, pending: false },
    ],
  });
  assert.equal(tightestWindow(view).label, "Wk");
});

test("例子：過了重設時間的舊數字顯示待更新；重設後才觀測到的數字照常顯示", () => {
  // 採集器：重設時間已過，沒有觀測時間可判斷 → 待更新
  const stale = quotaRowView({ provider: "codex", instance: "main", used_pct: 14, resets_at: iso(NOW - 3 * 86_400) }, [], NOW);
  assert.deepEqual(stale.windows, [{ label: null, remainingPercent: null, resetAt: NOW - 3 * 86_400, pending: true }]);
  assert.equal(tightestWindow(stale), null);

  // 採集器：還沒到重設 → 照常（100 − 已用）
  const live = quotaRowView({ provider: "codex", instance: "main", used_pct: 14, resets_at: iso(NOW + 60) }, [], NOW);
  assert.deepEqual(live.windows, [{ label: null, remainingPercent: 86, resetAt: NOW + 60, pending: false }]);

  // DeskCat：5 小時視窗的觀測早於重設（待更新），週視窗照常
  const desk = [
    {
      id: "codex:main",
      updatedAt: NOW - 7200,
      primaryWindows: [
        { label: "5h", remainingPercent: 3, resetAt: NOW - 600 },
        { label: "Wk", remainingPercent: 40, resetAt: NOW + 86_400 },
      ],
    },
  ];
  const mixed = quotaRowView({ provider: "codex", instance: "main", used_pct: 97 }, desk, NOW);
  assert.deepEqual(mixed.windows.map((w) => [w.label, w.remainingPercent, w.pending]), [["5h", null, true], ["Wk", 40, false]]);

  // DeskCat：重設後才觀測到的數字是新視窗的，照常顯示
  desk[0].updatedAt = NOW - 60;
  const fresh = quotaRowView({ provider: "codex", instance: "main" }, desk, NOW);
  assert.deepEqual(fresh.windows.map((w) => [w.label, w.remainingPercent, w.pending]), [["5h", 3, false], ["Wk", 40, false]]);
});

test("例子：沒有 instance 的帳號對到 default；Antigravity 與壞輸入不會丟例外", () => {
  const desk = [{ id: "claude:default", updatedAt: NOW, primaryWindows: [{ label: "5h", remainingPercent: 50, resetAt: null }] }];
  assert.equal(quotaRowView({ provider: "claude" }, desk, NOW).source, "deskcat");
  assert.equal(quotaRowView({ provider: "agy", instance: "default" }, desk, NOW).source, "collector");
  for (const bad of [null, undefined, {}, { provider: 3, instance: {} }]) {
    const view = quotaRowView(bad, null, NOW);
    assert.deepEqual(view.windows, [{ label: null, remainingPercent: null, resetAt: null, pending: false }]);
  }
});
