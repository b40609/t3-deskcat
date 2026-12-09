import type { AccountQuota } from "../src/types";

export interface QuotaRowWindow {
  /** DeskCat 的視窗標籤（"5h"、"Wk"…）；null 表示採集器沒標是哪個視窗。 */
  label: string | null;
  /** 0–100 的整數；null 表示沒有可信的百分比（沒資料，或已過重設時間待更新）。 */
  remainingPercent: number | null;
  resetAt: number | null;
  pending: boolean;
}

export interface QuotaRowView {
  source: "deskcat" | "collector";
  observedAt: number | null;
  windows: QuotaRowWindow[];
}

export function quotaRowView(
  summary: { provider?: string; instance?: string; used_pct?: number | null; resets_at?: string | null },
  deskAccounts: readonly AccountQuota[] | null | undefined,
  nowSec: number,
): QuotaRowView;

export function tightestWindow(view: QuotaRowView): QuotaRowWindow | null;
