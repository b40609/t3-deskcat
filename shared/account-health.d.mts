import type {
  AccountPref,
  AccountQuota,
  AccountSortMode,
  Forecast,
  UsageSummary,
} from "../src/types";

export type AccountHealth = "usable" | "low" | "local" | "exhausted" | "error";

export const ACCOUNT_HEALTH_TIER: Readonly<Record<AccountHealth, number>>;
export const FORECAST_URGENT_SECS: number;
export const LOCAL_TOKENS_BUCKET: number;

export interface AccountHealthContext {
  forecasts?: Record<string, Forecast>;
  accountPrefs?: Record<string, AccountPref>;
  sleepingThreshold?: number;
  nowSec?: number;
}

export interface OrderAccountsOptions extends AccountHealthContext {
  mode?: AccountSortMode;
  groupByProvider?: boolean;
  usageSummary?: Record<string, UsageSummary>;
  frozenOrder?: readonly string[] | null;
  getDisplayName?: (a: AccountQuota) => string;
  locale?: string;
}

export function hasQuotaWindows(a: AccountQuota | null | undefined): boolean;
export function isLocalUsageOnly(a: AccountQuota | null | undefined): boolean;
export function isExpiredWithLastKnown(a: AccountQuota | null | undefined): boolean;
export function isUsableAccount(a: AccountQuota | null | undefined): boolean;
export function isBrokenAccount(a: AccountQuota | null | undefined): boolean;
export function classifyAccountHealth(a: AccountQuota, ctx?: AccountHealthContext): AccountHealth;
export function accountHealthTier(a: AccountQuota, ctx?: AccountHealthContext): number;
export function riskKey(
  acc: AccountQuota,
  forecasts: Record<string, Forecast> | undefined,
  nowSec: number,
): [number, number, number];
export function compareRiskDesc(
  a: AccountQuota,
  b: AccountQuota,
  forecasts: Record<string, Forecast> | undefined,
  nowSec: number,
): number;
export function recoverAt(a: AccountQuota): number;
export function soonestResetAt(a: AccountQuota, nowSec: number): number;
export function orderAccounts(list: AccountQuota[], opts?: OrderAccountsOptions): AccountQuota[];
