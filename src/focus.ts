import {
  accountDisplayName,
  describePick,
  formatReason,
  LOCAL_ONLY_REASON,
  normalizeStrategy as normalizeSharedStrategy,
  prepareRankableAccounts,
  selectHudPicks,
  type PickDescription,
  type RankedEntry,
} from "../shared/ranking.mjs";
import { locale, t, weekday } from "./i18n";
import type {
  AccountQuota,
  AppSettings,
  DashboardSnapshot,
  Forecast,
  ProviderKind,
  QuotaWindow,
  RankStrategy,
} from "./types";

/**
 * Desktop HUD widget helpers. Account selection is NOT implemented here: it comes from the shared
 * engine `shared/ranking.mjs` (mirrored by Rust `src-tauri/src/ranking.rs`), so HUD, panel
 * recommendations, the web server, and `quota_v1.json` follow one transparent model.
 */

export type Tone = "good" | "warn" | "bad";
export type HudTagKind = "live" | "good" | "waste" | "risk" | "reset" | "pin" | "local";

export interface Focus {
  acc: AccountQuota;
  name: string;
  /** Session window (5h). */
  short: QuotaWindow | null;
  /** Weekly window. */
  long: QuotaWindow | null;
  /** The tighter of the two. */
  tight: QuotaWindow | null;
  stale: boolean;
}

export interface HudItem {
  focus: Focus;
  /** Short badge key (localized via i18n in HUD). */
  tagKey: string;
  tagKind: HudTagKind;
  /** Human-readable explanation shown in hover bubble. */
  reason: string;
}

export function windowSeconds(label: string): number | null {
  if (/(^|\s)5h(\s|$)/.test(label)) return 5 * 3600;
  if (/(^|\s)(Wk|週)(\s|$)/.test(label)) return 7 * 86400;
  if (/(^|\s)Mo(\s|$)/.test(label)) return 30 * 86400;
  const m = label.match(/(^|\s)(\d+)([hd])(\s|$)/);
  if (m) return Number(m[2]) * (m[3] === "h" ? 3600 : 86400);
  return null;
}

/** Share of the window's time already gone (0–1), or null when unknown. */
export function elapsedShare(w: QuotaWindow): number | null {
  const len = windowSeconds(w.label);
  if (!len || !w.resetAt) return null;
  const left = w.resetAt - Date.now() / 1000;
  if (left <= 0 || left > len) return null;
  return 1 - left / len;
}

export function displayName(acc: AccountQuota, s: AppSettings): string {
  return accountDisplayName(acc, s.accountPrefs);
}

export function providerShort(p: ProviderKind): string {
  return p === "claude" ? "Claude" : p === "antigravity" ? "Gemini" : "ChatGPT";
}

export function toneOf(pct: number, s: AppSettings, accId?: string): Tone {
  const danger = (accId && s.accountPrefs?.[accId]?.notifyThreshold) || s.sleepingThreshold;
  if (pct < danger) return "bad";
  if (pct < s.workingThreshold) return "warn";
  return "good";
}

/** Session and weekly windows. Model- or pool-specific windows ("Wk Sonnet",
 * "Argon 5h") count only when the account has no plain one of that length; then
 * the lowest of them is used. */
export function mainWindows(acc: AccountQuota): { short: QuotaWindow | null; long: QuotaWindow | null } {
  const pick = (test: (len: number) => boolean) => {
    const ws = acc.primaryWindows.filter((w) => {
      const len = windowSeconds(w.label);
      return len != null && test(len);
    });
    const plain = ws.filter((w) => !w.label.includes(" "));
    const pool = plain.length ? plain : ws;
    return pool.length ? pool.reduce((a, b) => (b.remainingPercent < a.remainingPercent ? b : a)) : null;
  };
  return { short: pick((l) => l < 2 * 86400), long: pick((l) => l >= 2 * 86400) };
}

function buildFocus(acc: AccountQuota, s: AppSettings): Focus {
  const { short, long } = mainWindows(acc);
  const tight =
    short && long ? (long.remainingPercent < short.remainingPercent ? long : short) : (short ?? long);
  const ageSec = acc.updatedAt > 0 ? Math.floor(Date.now() / 1000) - acc.updatedAt : 0;
  const stale =
    acc.status === "expired" ||
    acc.status === "error" ||
    acc.status === "cooldown" ||
    (acc.status === "stale" && (!!acc.error || ageSec >= 15 * 60));
  return { acc, name: displayName(acc, s), short, long, tight, stale };
}

/** Normalize legacy strategy strings (`use_before_reset` -> `use_before_reset_weekly`). */
export function normalizeStrategy(raw: string | undefined): RankStrategy {
  return normalizeSharedStrategy(raw);
}

/** HUD hover text: plain cases keep the HUD's own wording; the rest share the panel's reasons. */
function hudReason(d: PickDescription): string {
  if (d.reason.isDefault && d.reason.key !== LOCAL_ONLY_REASON) {
    if (d.tag === "使用中") return t("目前正在使用中的帳號");
    if (d.tag === "固定") return t("於設定中固定顯示");
    if (d.tag === "最快重設") return t("最快恢復額度");
    return t("目前剩餘額度最多");
  }
  return formatReason(d.reason, { translate: (k) => t(k), when: whenText });
}

function makeHudItem(
  entry: RankedEntry,
  s: AppSettings,
  forecasts: Record<string, Forecast> | undefined,
  nowSec: number,
): HudItem {
  const d = describePick(entry.acc, entry.strategy, entry.isActive, forecasts, nowSec);
  return { focus: buildFocus(entry.acc, s), tagKey: d.tag, tagKind: d.kind, reason: hudReason(d) };
}

/**
 * HUD slots. Selection, order, and tags come from `shared/ranking.mjs` (`selectHudPicks`), the
 * same engine the web server uses for `get_hud_data` and its panel picks, mirrored by Rust
 * `ranking.rs` (P2-6).
 */
export function selectHudItems(snap: DashboardSnapshot | null, activeId: string | null): HudItem[] {
  if (!snap) return [];
  const s = snap.settings;
  const visible = prepareRankableAccounts(snap.accounts, s);
  if (visible.length === 0) return [];
  const nowSec = Math.floor(Date.now() / 1000);
  const entries = selectHudPicks(
    visible,
    snap.forecasts,
    {
      strategy: s.hudStrategy,
      scope: s.hudScope,
      count: s.hudCount ?? 1,
      pinActive: s.hudPinActive !== false,
      activeId,
      pinnedIds: s.hudPinnedIds ?? [],
    },
    nowSec,
  );
  return entries.map((e) => makeHudItem(e, s, snap.forecasts, nowSec));
}

export function focusOf(snap: DashboardSnapshot | null, activeId: string | null): Focus | null {
  return selectHudItems(snap, activeId)[0]?.focus ?? null;
}

/** Localized short time ("19:40", "明天 09:10", "週四 10:00", "11/28 09:10"). */
export function whenText(ts: number): string {
  const d = new Date(ts * 1000);
  const now = new Date();
  const hm = d.toLocaleTimeString(locale(), { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === now.toDateString()) return hm;
  const tmr = new Date(now);
  tmr.setDate(now.getDate() + 1);
  if (d.toDateString() === tmr.toDateString()) return t("明天 {time}", { time: hm });
  if (d.getTime() - now.getTime() < 6.5 * 86400 * 1000) return `${weekday(d)} ${hm}`;
  const md = d.toLocaleDateString(locale(), { month: "short", day: "numeric" });
  return `${md} ${hm}`;
}

/** "5 小時" or "每週". */
export function windowWord(w: QuotaWindow): string {
  const len = windowSeconds(w.label);
  if (len == null) return w.label;
  return len >= 2 * 86400 ? t("每週") : t("{h} 小時", { h: Math.round(len / 3600) });
}
