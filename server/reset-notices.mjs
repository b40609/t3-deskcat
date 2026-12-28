import { createHash } from "node:crypto";
import { POLICY } from "./quota-smart.mjs";

const providers = new Map([["codex", "GPT"], ["antigravity", "Gemini"], ["claude", "Claude"]]);
const windows = new Map([
  ["5h", "5 小時"], ["Wk", "每週"], ["Mo", "每月"],
  ["3P 5h", "3P 5 小時"], ["3P Wk", "3P 每週"], ["Argon 5h", "Argon 5 小時"],
  ["Argon Wk", "Argon 每週"], ["Wk Sonnet", "Sonnet 每週"], ["Wk Opus", "Opus 每週"],
]);
export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
const shortAlias = s => typeof s === "string" && /^[\p{L}\p{N} -]{1,20}$/u.test(s) ? s : "";

// Never parse titles, provider text or URLs. Only explicit aliases can leave the machine.
export function collectResets(accounts, settings, ns, now, { events = [], alerts = [], ids = new Map() } = {}) {
  const items = [];
  const pending = ns.pending_resets;
  if (settings.notifyOnReset === false) {
    if (Object.keys(pending).length) {
      ns.pending_resets = {};
      ns.dirty = true;
    }
    return items;
  }
  const prefs = settings.accountPrefs ?? {};
  const visible = new Map(accounts.filter(a => !prefs[a.id]?.hidden).map(a => [a.id, a]));
  const add = (id, provider, label, value, key, kind, stage = null) => {
    if (!providers.has(provider) || (id != null && !visible.has(id))) return;
    const alias = shortAlias(prefs[id]?.alias?.trim());
    items.push({ key: digest(key), kind, provider, label, alias, stage, value: percent(value) ? value : null });
  };
  for (const [, , r] of alerts) {
    if (!r) continue;
    const id = ids.get(r.accountId);
    if (r.accountId != null && id == null) continue;
    add(id, r.provider, r.label, r.percent, ["preview", r.key, r.stage], "preview", r.stage);
  }
  function record(id, label, value, at) {
    const acc = visible.get(id);
    if (!acc || !percent(value) || !windows.has(label)) return;
    add(id, acc.provider, label, value, ["reset", id, label, at], "reset");
    delete pending[id + "|" + label];
    ns.dirty = true;
  }
  for (const e of events) record(e.id, e.label, e.after, e.oldResetAt);

  // sudden() covers early resets only. Check the previous scheduled deadline BEFORE
  // replacing it with the next one. A clock tick or cached sample cannot confirm a refill.
  for (const a of visible.values()) {
    if (a.status !== "ok" || a.awaitingConfirmation || !(a.updatedAt <= now) || now - a.updatedAt > POLICY.maxAge) continue;
    for (const w of a.primaryWindows ?? []) {
      const { label, remainingPercent: value, resetAt } = w;
      if (!windows.has(label) || !percent(value)) continue;
      const key = a.id + "|" + label;
      const [at, , , readAt] = pending[key] ?? [];
      if (readAt >= a.updatedAt) continue;
      if (at <= now) {
        if (a.updatedAt < at || (resetAt != null && resetAt <= now)) continue;
        record(a.id, label, value, at);
      }
      if (value < 100 && Number.isFinite(resetAt) && resetAt > now) {
        if (at !== resetAt || readAt !== a.updatedAt) {
          pending[key] = [resetAt, a.id, label, a.updatedAt];
          ns.dirty = true;
        }
      } else if (pending[key] && value === 100) {
        // Even a small gain (e.g. 98 → 100) can be a real early refill.
        record(a.id, label, value, at);
      }
    }
  }
  return items;
}

export function formatResets(items, aliases) {
  const groups = new Map();
  for (const item of items) {
    const provider = providers.get(item.provider);
    if (!provider) continue;
    const alias = shortAlias(item.alias);
    const name = alias && (!aliases || aliases.has(alias)) ? alias : "帳號";
    const preview = item.kind === "preview";
    const stage = Number.isInteger(item.stage) && item.stage > 0 && item.stage <= 168 ? item.stage : null;
    const title = provider + (preview ? (stage ? ` 重置預告（${stage} 小時內）` : " 重置預告")
      : item.value === 100 ? " 補滿" : " 額度重置");
    const detail = [windows.get(item.label), percent(item.value) ? item.value + "%" : ""].filter(Boolean).join(" ");
    if (!groups.has(title)) groups.set(title, new Map());
    const details = groups.get(title);
    if (!details.has(detail)) details.set(detail, []);
    details.get(detail).push(name);
  }
  const lines = [];
  for (const [title, details] of groups) {
    const entries = Array.from(details, ([detail, names]) =>
      detail ? names.join("、") + "（" + detail + "）" : "時間待確認");
    lines.push(title + "：" + entries.join("，"));
  }
  const message = lines.join("\n");
  return message.length <= 1900 ? message : message.slice(0, 1890) + "…";
}
