// 指揮台「帳號額度」的 Claude／Codex 列要顯示什麼（純函式，前端與測試共用）。
//
// 12-02 跨功能驗收「額度取值混桶」：OmniKit 採集器對同一帳號的各個視窗取最大使用率，只留一個
// used_pct 與 resets_at，畫面用 100 減掉它，看不出是 5 小時還是週、何時觀測、是否已過重設。
// DeskCat 自己的面板快照有逐視窗資料：對得上帳號就逐視窗顯示；對不上才退回採集器的數字並標明
// 「視窗未標示」。任何已過重設時間的舊觀測一律不給百分比（待更新），不拿過期數字當現況。

const clampPct = (n) => Math.max(0, Math.min(100, Math.round(n)));
const finite = (n) => typeof n === "number" && Number.isFinite(n);

function isoToSec(iso) {
  if (typeof iso !== "string" || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

/**
 * @param summary 採集器 accounts_summary 的一列：{ provider, instance, used_pct, resets_at }
 * @param deskAccounts DeskCat 面板快照的 accounts
 * @param nowSec 現在（Unix 秒）
 */
export function quotaRowView(summary, deskAccounts, nowSec) {
  const provider = typeof summary?.provider === "string" ? summary.provider : "";
  const instance = typeof summary?.instance === "string" && summary.instance ? summary.instance : "default";
  const desk =
    provider === "claude" || provider === "codex"
      ? (Array.isArray(deskAccounts) ? deskAccounts : []).find(
          (a) =>
            a &&
            a.id === `${provider}:${instance}` &&
            a.status !== "expired" &&
            !a.t3Disabled &&
            Array.isArray(a.primaryWindows) &&
            a.primaryWindows.length > 0,
        )
      : null;

  if (desk) {
    const observedAt = finite(desk.updatedAt) && desk.updatedAt > 0 ? desk.updatedAt : null;
    const windows = desk.primaryWindows.map((w) => {
      const resetAt = finite(w?.resetAt) && w.resetAt > 0 ? w.resetAt : null;
      // 觀測在重設之前、而重設時間已過：這個百分比是上一個視窗的，不能當現況。
      const pending = resetAt != null && resetAt <= nowSec && (observedAt == null || observedAt < resetAt);
      return {
        label: typeof w?.label === "string" ? w.label : "",
        remainingPercent: !pending && finite(w?.remainingPercent) ? clampPct(w.remainingPercent) : null,
        resetAt,
        pending,
      };
    });
    return { source: "deskcat", observedAt, windows };
  }

  const resetAt = isoToSec(summary?.resets_at);
  // 採集器沒給觀測時間：只要重設時間已過，就無法確認數字是重設前還是重設後的。
  const pending = resetAt != null && resetAt <= nowSec;
  return {
    source: "collector",
    observedAt: null,
    windows: [
      {
        label: null, // 視窗未標示
        remainingPercent: !pending && finite(summary?.used_pct) ? 100 - clampPct(summary.used_pct) : null,
        resetAt,
        pending,
      },
    ],
  };
}

/** 最吃緊（剩最少）且有百分比的視窗；沒有就回 null。 */
export function tightestWindow(view) {
  let best = null;
  for (const w of view.windows) {
    if (w.remainingPercent == null) continue;
    if (!best || w.remainingPercent < best.remainingPercent) best = w;
  }
  return best;
}
