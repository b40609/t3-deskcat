// Shared account lifecycle helpers (used by server/index.mjs, server/cockpit.mjs, and tests).
// Pure functions only: zero I/O, never mutate inputs.

/**
 * Returns accounts eligible to appear in DeskCat snapshots, APIs, and `quota_v1.json`.
 * Excludes accounts that are missing, disabled in T3, or expired/logged-out/revoked.
 */
export function filterLiveAccounts(results, discovered) {
  const out = [];
  for (const acc of Array.isArray(discovered) ? discovered : []) {
    const entry = results instanceof Map ? results.get(acc.id) : results?.[acc.id];
    if (!entry) continue;
    if (entry.t3Disabled === true) continue;
    if (entry.status === "expired") continue;
    out.push(entry);
  }
  return out;
}

/**
 * Normalizes a provider + instance pair into the lookup key used by `filterCockpitAccountsSummary`.
 * OmniKit's collector emits `provider: "agy"` while DeskCat uses `ag:<instance>`.
 */
function cockpitKey(provider, instance) {
  const rawProv = String(provider ?? "").trim().toLowerCase();
  const inst = String(instance ?? "").trim();
  if (!rawProv || !inst) return null;
  const normProv = rawProv === "ag" || rawProv === "antigravity" ? "agy" : rawProv;
  return `${normProv}:${inst}`;
}

/**
 * Builds the set of excluded cockpit `provider:instance` keys and raw T3 disabled instance ids
 * from DeskCat's lifecycle state (T3 disabled instances, ignored accounts, and inactive/expired ids).
 */
export function buildCockpitExclusions({ t3Disabled, inactiveIds, ignoredIds } = {}) {
  const keys = new Set();
  const instances = new Set();
  for (const id of t3Disabled ?? []) {
    const inst = String(id ?? "").trim();
    if (inst) instances.add(inst);
  }
  for (const source of [inactiveIds, ignoredIds]) {
    for (const rawId of source ?? []) {
      const s = String(rawId ?? "").trim();
      const idx = s.indexOf(":");
      if (idx <= 0 || idx === s.length - 1) continue;
      const key = cockpitKey(s.slice(0, idx), s.slice(idx + 1));
      if (key) keys.add(key);
    }
  }
  return { keys, instances };
}

/**
 * Returns a copy of a cockpit snapshot view with disabled / ignored / inactive accounts dropped
 * from `b2.accounts_summary.accounts`. Leaves unknown providers (e.g. cursor/kiro/muse) and the
 * underlying on-disk OmniKit snapshot untouched.
 */
export function filterCockpitAccountsSummary(view, exclusions) {
  if (!view || typeof view !== "object" || !exclusions) return view;
  const keys = exclusions.keys instanceof Set ? exclusions.keys : new Set();
  const instances = exclusions.instances instanceof Set ? exclusions.instances : new Set();
  if (keys.size === 0 && instances.size === 0) return view;

  const summary = view.b2?.accounts_summary;
  if (!summary || typeof summary !== "object" || !Array.isArray(summary.accounts)) return view;

  const filtered = summary.accounts.filter((row) => {
    if (!row || typeof row !== "object") return false;
    const prov = String(row.provider ?? "").trim().toLowerCase();
    if (prov !== "claude" && prov !== "codex" && prov !== "agy" && prov !== "antigravity" && prov !== "ag") {
      return true;
    }
    const inst = typeof row.instance === "string" && row.instance.trim() ? row.instance.trim() : "default";
    if (instances.has(inst)) return false;
    const key = cockpitKey(prov, inst);
    return !key || !keys.has(key);
  });

  if (filtered.length === summary.accounts.length) return view;
  return {
    ...view,
    b2: {
      ...view.b2,
      accounts_summary: {
        ...summary,
        accounts: filtered,
      },
    },
  };
}
