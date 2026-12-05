import type { AccountPref, AccountQuota, AppSettings, Forecast, ProviderKind, QuotaWindow, RankStrategy } from "../src/types";

export type PickKind = "live" | "good" | "waste" | "risk" | "reset" | "pin" | "local";

export interface PickReason {
  /** zh-TW i18n key; `{when}` is filled from `whenAt`, other `{name}`s from `params`. */
  key: string;
  params: Record<string, string | number>;
  whenAt?: number;
  /** True for the plain "windows summary / 剩餘 N% / 本機統計" fallback text. */
  isDefault?: boolean;
}

export interface PickDescription {
  tag: string;
  kind: PickKind;
  reason: PickReason;
  resetAt: number | null;
  useBeforeReset: boolean;
  note: string | null;
}

export interface RankedEntry {
  acc: AccountQuota;
  strategy: RankStrategy;
  isActive: boolean;
}

export interface RankSelectConfig {
  strategy?: string;
  scope?: string;
  count?: number;
  pinActive?: boolean;
  activeId?: string | null;
  pinnedIds?: readonly string[];
  providerFilter?: ProviderKind | "all" | string | null;
}

export const STRATEGIES: readonly RankStrategy[];
export const PROVIDER_ORDER: readonly ProviderKind[];
export const LOCAL_ONLY_TAG: string;
export const LOCAL_ONLY_REASON: string;

export function accountDisplayName(acc: AccountQuota, accountPrefs?: Record<string, AccountPref>): string;
export function prepareRankableAccounts(
  accounts: readonly AccountQuota[],
  settings?: Partial<Pick<AppSettings, "accountPrefs">>,
): AccountQuota[];
export function normalizeStrategy(raw: string | null | undefined): RankStrategy;
export function windowDurationSecs(label: string): number | null;
export function bindingWindow(acc: AccountQuota): QuotaWindow | null;
export function compareMostLeft(a: AccountQuota, b: AccountQuota): number;
export function evalResetWindow(
  acc: AccountQuota,
  isWeekly: boolean,
  now: number,
): {
  hasWindow: boolean;
  imminent: boolean;
  urgency: number;
  resetAt: number | null;
  leftSecs: number;
  windowPct: number;
  spendablePct: number;
};
export function compareResetStrategy(a: AccountQuota, b: AccountQuota, isWeekly: boolean, now: number): number;
export function soonestResetTs(acc: AccountQuota, now: number): number | null;
export function rankPool(
  pool: readonly AccountQuota[],
  strategy: string,
  forecasts: Record<string, Forecast> | undefined,
  now: number,
): AccountQuota[];
export function eligibleForStrategy(acc: AccountQuota, strategy: string): boolean;
export function preferLive(pool: AccountQuota[], strategy: string): AccountQuota[];
export function selectRankedPicks(
  accounts: readonly AccountQuota[],
  forecasts: Record<string, Forecast> | undefined,
  cfg?: RankSelectConfig,
  now?: number,
): RankedEntry[];
export function selectHudPicks(
  accounts: readonly AccountQuota[],
  forecasts: Record<string, Forecast> | undefined,
  cfg?: RankSelectConfig,
  now?: number,
): RankedEntry[];
export function defaultReason(acc: AccountQuota): PickReason;
export function describePick(
  acc: AccountQuota,
  strategy: string,
  isActive: boolean,
  forecasts: Record<string, Forecast> | undefined,
  now: number,
): PickDescription;
export function formatCountdown(secs: number): string;
export function formatReason(
  reason: PickReason | null | undefined,
  opts?: { now?: number; translate?: (key: string) => string; when?: (ts: number) => string },
): string;
