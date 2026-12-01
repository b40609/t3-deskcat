// Pure "should this account go to the network this round?" policy, shared by the web
// server scheduler and its unit tests (mirrors Rust `probe_gate` / `effective_cred_changed`
// / `account_min_interval` in src-tauri/src/lib.rs).

export const INTERVALS = {
  claude: { active: 300, idle: 900, triggered: 120, manual: 45 },
  antigravity: { active: 180, idle: 600, triggered: 90, manual: 45 },
  antigravity_cli: { active: 300, idle: 900, triggered: 180, manual: 60 },
  antigravity_profile: { active: 300, idle: 1800, triggered: 180, manual: 60 },
  codex: { active: 120, idle: 600, triggered: 45, manual: 15 },
};

/**
 * Credential-file changes only fast-track Claude / Codex. For Antigravity a credential
 * rewrite (e.g. T3 "refresh model list" touching every instance) is not a usage signal.
 */
export function effectiveCredChanged(provider, credChanged) {
  return Boolean(credChanged) && provider !== "antigravity";
}

/**
 * "proceed" | "skip-inactive" | "skip-t3-disabled".
 * T3 Antigravity only probes accounts with real use in the last ACTIVE_WINDOW_SECS;
 * standalone `agy` CLI and user-signed-in DeskCat `agy` profile homes proceed on their
 * own gentle intervals (5m active / 15-30m idle).
 */
export function probeGate({ provider, active, t3Disabled, standaloneCli = false, profileCli = false }) {
  if (provider !== "antigravity") return "proceed";
  if (t3Disabled) return "skip-t3-disabled";
  if (standaloneCli || profileCli) return "proceed";
  return active ? "proceed" : "skip-inactive";
}

/** Minimum seconds since the last network attempt before probing again. */
export function minIntervalFor({
  provider,
  reason,
  active,
  credChanged,
  resetPassed,
  claudeMinIntervalSecs,
  standaloneCli = false,
  profileCli = false,
}) {
  const changed = effectiveCredChanged(provider, credChanged);
  const key =
    provider === "antigravity" && profileCli
      ? "antigravity_profile"
      : provider === "antigravity" && standaloneCli
        ? "antigravity_cli"
        : provider;
  const cfg = INTERVALS[key] ?? INTERVALS.codex;
  let minInterval;
  if (changed) {
    minInterval = 0;
  } else if (reason === "manual") {
    minInterval = cfg.manual;
  } else if (resetPassed) {
    minInterval = cfg.triggered ?? cfg.active;
  } else {
    minInterval = active ? cfg.active : cfg.idle;
  }
  if (!changed && provider === "claude" && claudeMinIntervalSecs) {
    minInterval = Math.max(minInterval, Number(claudeMinIntervalSecs));
  }
  return minInterval;
}

/** Instance ids with `providerInstances.<id>.enabled === false` in a parsed T3 settings.json. */
export function t3DisabledInstanceIdsFrom(json) {
  const out = new Set();
  const instances = json?.providerInstances;
  if (!instances || typeof instances !== "object") return out;
  for (const [id, cfg] of Object.entries(instances)) {
    if (cfg && typeof cfg === "object" && cfg.enabled === false) out.add(id);
  }
  return out;
}
