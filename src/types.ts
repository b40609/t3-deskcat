export type ProviderKind = "claude" | "antigravity" | "codex";
export type AccountStatus = "ok" | "stale" | "cooldown" | "expired" | "idle" | "error";
export type AccountHealth = "usable" | "low" | "local" | "exhausted" | "error";
export type ScoreMode = "max_avg" | "all_avg";
export type CatMood = "working" | "sweating" | "sleeping";

export interface QuotaWindow {
  label: string;
  remainingPercent: number;
  resetAt: number | null;
}

export interface AccountQuota {
  dispatchStatus?: string;
  id: string;
  provider: ProviderKind;
  name: string;
  plan: string | null;
  effectiveRemaining: number;
  primaryWindows: QuotaWindow[];
  extraWindows: QuotaWindow[];
  status: AccountStatus;
  error: string | null;
  updatedAt: number;
  /** Antigravity only (web server): where the observation came from (`agy_statusline`, `t3_cache`, ...). */
  quotaSource?: string;
  t3Disabled?: boolean;
}

export type RankStrategy =
  | "most_left"
  | "use_before_reset_weekly"
  | "use_before_reset_5h"
  | "risk_first"
  | "soonest_reset"
  | "pinned";
export type RankScope = "per_provider" | "global";
export type PicksProvider = "all" | "antigravity" | "claude" | "codex";
export type HudLayout = "vertical" | "horizontal";
export type AccountSortMode =
  | "smart"
  | "manual"
  | "remaining_desc"
  | "remaining_asc"
  | "soonest_reset"
  | "name";

export interface SmartPick {
  provider: ProviderKind;
  accountId: string;
  accountName: string;
  effectiveRemaining: number;
  reason: string;
  /** Short semantic badge explaining why this account was surfaced. */
  tag?: string;
  /** Reset of the account's tightest limit. */
  resetAt?: number | null;
  /** Tightest limit resets soon with quota left: use it first. */
  useBeforeReset?: boolean;
  note?: string | null;
}

/** The limit runs out before it resets, at the current pace. */
export interface Forecast {
  label: string;
  exhaustAt: number;
  resetAt: number | null;
  ratePerHour: number;
}

export interface UsageToday {
  accountId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  requests: number;
  /** Equivalent API list price (Claude only). */
  costUsd: number | null;
}

export interface UsageSummary {
  accountId: string;
  tokens5h: number;
  requests5h: number;
  tokensToday: number;
  requestsToday: number;
  tokensWeek: number;
  requestsWeek: number;
  costWeekUsd: number | null;
  lastActiveAt: number | null;
}

export type TrayStyle = "number" | "ring" | "icon";

export interface AccountPref {
  alias?: string | null;
  hidden?: boolean;
  excludeScore?: boolean;
  /** Per-account low-quota alert line; null = use the global one. */
  notifyThreshold?: number | null;
  /** Custom avatar (data URL); null = provider letter. */
  avatar?: string | null;
}

export type PanelPosition = "pet" | "remember" | "top_right" | "bottom_right" | "top_left" | "bottom_left" | "center";
export type PanelLayout = "classic" | "dense";
export type PanelTheme = "glass" | "ios" | "default";

export type PetTheme = "hud_gauge" | "custom";

export interface AppSettings {
  modelPrices?: Record<string, Price>;
  petSize: number;
  workingThreshold: number;
  sleepingThreshold: number;
  scoreMode: ScoreMode;
  refreshIntervalSecs: number;
  notifyEnabled: boolean;
  showAntigravityExtra: boolean;
  launchAtStartup: boolean;
  showPet?: boolean;
  petX: number | null;
  petY: number | null;
  petTheme?: PetTheme;
  customImageWorking?: string | null;
  customImageSweating?: string | null;
  customImageSleeping?: string | null;
  uiScale?: number;
  appearance?: "system" | "light" | "dark";
  usageDisplay?: "used" | "remaining";
  resetFormat?: "absolute" | "relative";
  /** Time tick on the bars. */
  paceTick?: "on" | "ahead" | "off";
  /** UI language; "system" follows Windows. */
  language?: "system" | "en" | "zh-TW" | "zh-CN" | "ja" | "ko";
  showPicks?: boolean;
  picksStrategy?: RankStrategy;
  picksScope?: RankScope;
  picksProvider?: PicksProvider;
  picksCount?: number;
  picksPinActive?: boolean;
  picksPinnedIds?: string[];
  hudCount?: number;
  hudLayout?: HudLayout;
  hudStrategy?: RankStrategy;
  hudScope?: RankScope;
  hudPinActive?: boolean;
  hudPinnedIds?: string[];
  petEffects?: boolean;
  // accounts
  accountPrefs?: Record<string, AccountPref>;
  accountOrder?: string[];
  /** Default sorting for the dashboard account list. */
  accountSort?: AccountSortMode;
  /** Keep providers grouped together before applying accountSort (default true). */
  accountGroupByProvider?: boolean;
  /** Account IDs ignored/removed from DeskCat without deleting local credential files. */
  ignoredAccounts?: string[];
  // notifications
  notifyOnReset?: boolean;
  quietHoursEnabled?: boolean;
  quietStartMin?: number;
  quietEndMin?: number;
  // pet
  petAnimSpeed?: "slow" | "normal" | "fast";
  petOpacity?: number;
  petIdleFade?: boolean;
  petClickAction?: "single" | "double";
  petSnapEdge?: boolean;
  // panel
  panelPosition?: PanelPosition;
  panelLayout?: PanelLayout;
  panelTheme?: PanelTheme;
  panelOpacity?: number;
  panelPinned?: boolean;
  panelX?: number | null;
  panelY?: number | null;
  panelWidth?: number | null;
  panelHeight?: number | null;
  hotkey?: string;
  drawerHotkey?: string;
  petPrivacyMask?: boolean;
  compactAccounts?: boolean;
  // data
  claudeMinIntervalSecs?: number;
  agyActiveRefreshSecs?: number;
  // forecast / stats / tray
  showForecast?: boolean;
  showUsageStats?: boolean;
  trayStyle?: TrayStyle;
  // phone
  mobileEnabled?: boolean;
  mobilePort?: number;
  /** Extra folders scanned for accounts (CLAUDE_CONFIG_DIR / CODEX_HOME / Antigravity token). */
  extraAccountDirs?: string[];
}

export interface DashboardSnapshot {
  dispatchPause?: string;
  windowsWarning?: string;
  phoneWarning?: string;
  quotaHint?: string;
  upcoming?: { summary: string; notices: {text:string;url:string|null}[]; errors:string; fixed:string[]; blocked?:string[] };
  accounts: AccountQuota[];
  picks: SmartPick[];
  overallScore: number;
  mood: CatMood;
  tooltipText: string;
  lastRefreshedAt: number;
  settings: AppSettings;
  /** No visible account returned fresh data (network down / all expired). */
  offline?: boolean;
  forecasts?: Record<string, Forecast>;
  usageToday?: Record<string, UsageToday>;
  usageSummary?: Record<string, UsageSummary>;
  agyProfileSignedIn?: Record<string, boolean>;
  buildId?: string | null;
  /** Web server only: bumps on every saved settings change; lets panels drop older answers (P2-3). */
  settingsRev?: number;
  /** Current pace of each account's shortest window, % per hour. */
  burnRates?: Record<string, number>;
  /** Transient local flag when a password input is focused. */
  petPrivacyShield?: boolean;
  /** True for desktop loopback or a paired mobile client allowed to trigger official Antigravity quota probes. */
  canRefreshOfficialAgy?: boolean;
}

/** What the coding agents are doing, from their local session logs. */
export interface AgentActivity {
  state: "working" | "done" | "error" | "idle" | "unknown";
  accountId: string | null;
  lastWrite: number;
}

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface Cost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheSavings: number;
}

export interface ReportRow {
  t: number;
  accountId: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  requests: number;
  cost: Cost | null;
}

export interface UsageReport {
  period: "day" | "week" | "month" | "quarter";
  from: number;
  to: number;
  slot: "hour" | "day";
  rows: ReportRow[];
  models: { model: string; price: Price | null; custom: boolean }[];
  backfilling: boolean;
}
