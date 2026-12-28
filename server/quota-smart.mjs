import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

import { resetPlan, describePlan } from "./upcoming-resets.mjs";

export const POLICY = {
  poll: 900, maxAge: 1200, recent: 3600, day: 86400, clockTolerance: 300,
  jump: 15, nearFull: 99, smallJump: 5, reserve: 5, claudeReserve: 10, extraThreshold: 50,
  claudeUntil: Date.parse("2026-12-30T00:00:00+08:00") / 1000,
  gptLimit: 2, gptAccountLimit: 3,
  // Initial estimates in percentage points, independent 5h / weekly budgets.
  estimates: { small: [2, 1], normal: [6, 2], heavy: [15, 5], review: [6, 2] },
  models: {
    small: { antigravity: "gemini-helium low" },
    normal: { antigravity: "gemini-4-neon high" },
    heavy: { claude:"Claude", antigravity: "gemini-4-neon xhigh", codex: "gpt-6.3-astra high" },
    review: { claude:"Claude", antigravity: "gemini-4-neon high", codex: "gpt-6.3-astra high" },
  },
};
const P = POLICY;
const providers = ["antigravity", "codex", "claude"];
const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
const valid = n => Number.isFinite(n) && n >= 0 && n <= 100;
const labels = ["5h", "Wk", "3P 5h", "3P Wk", "Argon 5h", "Argon Wk", "Wk Sonnet", "Wk Opus", "Mo"];

export function sudden(prev, next, provider) {
  if (!prev || !valid(prev.remainingPercent) || !valid(next.remainingPercent) ||
      !(prev.resetAt > next.readAt) || !(next.readAt > prev.readAt) ||
      next.readAt - prev.readAt > P.maxAge || (next.resetAt && next.resetAt <= next.readAt)) return false;
  const gain = next.remainingPercent - prev.remainingPercent;
  const full = next.remainingPercent >= P.nearFull && gain >= P.smallJump;
  const shift = next.resetAt ? next.resetAt - prev.resetAt : 0;
  // A sliding 5h boundary or a Codex window starting on next use is not evidence on its own.
  if (shift < -P.clockTolerance) return true;
  if (next.label.endsWith("5h") && shift > 0 &&
      shift <= next.readAt - prev.readAt + P.clockTolerance) return false;
  return full || gain >= P.jump || (provider !== "codex" && shift > P.clockTolerance);
}

function observe(a, previous, now) {
  const { provider, updatedAt: readAt } = a;
  const accountId = /^(ag|codex|claude):[\w-]{1,120}$/.test(a.id) ? a.id : provider + ":" + digest(a.id);
  const identity = digest([provider, a.id, a.name, a.identity]);
  const old = previous.find(r => r?.identity === identity && r.accountId === accountId);
  const stale = a.status !== "ok" || !Number.isFinite(readAt) || readAt > now || now - readAt > P.maxAge;
  const windows = [], events = [];
  for (const w of [...(a.primaryWindows ?? []), ...(a.extraWindows ?? [])]) {
    if (!labels.includes(w.label) || !valid(w.remainingPercent)) continue;
    const { label, remainingPercent } = w;
    const resetAt = Number.isFinite(w.resetAt) ? w.resetAt : null;
    const next = { label, remainingPercent, resetAt, readAt };
    const prev = old?.windows?.find(x => x.label === label);
    const alreadySeen = old?.recentResets?.some(e => e.label === label && e.oldResetAt === prev?.resetAt &&
      e.to >= readAt - P.poll && e.after >= P.nearFull && remainingPercent >= P.nearFull);
    if (!stale && !old?.stale && prev && !alreadySeen && now - prev.readAt <= P.maxAge && sudden(prev, next, provider)) {
      events.push({ accountId, label, before: prev.remainingPercent, after: remainingPercent,
        from: prev.readAt, to: readAt, detectedAt: now, oldResetAt: prev.resetAt, resetAt });
    }
    windows.push(next);
  }
  const recent = (old?.recentResets ?? []).filter(e => labels.includes(e.label) &&
    e.detectedAt > now - P.day && e.detectedAt <= now).map(e => ({
      accountId, label: e.label, ...Object.fromEntries(["before","after","from","to","detectedAt","oldResetAt","resetAt"]
        .map(k => [k, Number.isFinite(e[k]) ? e[k] : null])),
    }));
  // Never replace a newer baseline with a delayed response.
  const row = { accountId, identity, reminderId:digest([provider,a.id,a.name]), provider, readAt: Number.isFinite(readAt) ? readAt : null,
    stale, windows, recentResets: [...events, ...recent] };
  if (provider === "codex") row.activeGpt = Number.isInteger(a.activeGpt) ? a.activeGpt : null;
  if (old && ((!stale && !old.stale && readAt <= old.readAt) || (stale && !windows.length && ["error","stale","cooldown"].includes(a.status)))) {
    row.readAt = old.readAt;
    row.windows = old.windows.filter(w => labels.includes(w.label) && valid(w.remainingPercent))
      .map(w => ({ label: w.label, remainingPercent: w.remainingPercent, readAt: old.readAt,
        resetAt: Number.isFinite(w.resetAt) ? w.resetAt : null }));
  }
  if (provider === "codex") {
    const empty = row.windows.filter(w => ["5h","Wk"].includes(w.label) && w.remainingPercent === 0);
    const retain = ["error","stale","cooldown"].includes(a.status) &&
      ["工作區點數用完","支出已達上限","用量已達上限"].includes(old?.blockReason);
    const denied = a.dispatchBlock || (retain && old.blockReason);
    const pending = a.awaitingConfirmation === true || stale;
    if (pending || denied || empty.length || row.activeGpt >= P.gptAccountLimit) {
      row.awaitingConfirmation = pending;
      row.blockReason = denied || (empty.length ? empty.map(w=>w.label).join("/") + " 額度用完"
        : pending ? "尚無有效的官方回應"
        : "執行中 " + row.activeGpt + " 件，上限 " + P.gptAccountLimit + " 件");
      row.resumeAt = null;
    }
  }
  return { row, events };
}

const loadPause = count => Number.isSafeInteger(count) && count >= 0 ? "" : "工作負載讀不到，暫停派工";

export function recommend(accounts, { now, runningGpt = null, task = "heavy", author } = {}) {
  if (loadPause(runningGpt)) return [];
  const [five, week] = P.estimates[task];
  const choices = [];
  for (const a of accounts) {
    let model = P.models[task][a.provider];
    if (!model || a.stale || (task === "review" && (!providers.includes(author) || author === a.provider))) continue;
    if (a.provider === "codex" && (a.blockReason ||
        (a.activeGpt ?? runningGpt) >= P.gptAccountLimit)) continue;
    const h = a.windows.find(w => w.label === "5h"), w = a.windows.find(w => w.label === "Wk");
    if (!h || !w || h.remainingPercent < five + P.reserve || w.remainingPercent < week + a.weeklyReserve) continue;
    const known = a.announcedBy;
    const recent = a.recentResets.some(e => ["5h","Wk"].includes(e.label) && now - e.detectedAt < P.recent);
    const deadline = Math.min(...[w.resetAt, known].filter(t => t > now && t <= now + P.day));
    const urgent = task === "heavy" && !recent && Number.isFinite(deadline);
    const headroom = w.remainingPercent - week - a.weeklyReserve;
    if (a.provider==="claude") {
      const models=a.windows.filter(x=>x.label.startsWith("Wk "));
      const available=models.find(x=>x.remainingPercent>=week+a.weeklyReserve && (!x.resetAt || x.resetAt>now));
      if (models.length && !available) continue;
      if (available) model+=" "+available.label.slice(3);
    }
    const extra = a.provider==="codex" && runningGpt>=P.gptLimit;
    if (extra && (!urgent || w.remainingPercent<P.extraThreshold)) continue;
    const reason = extra ? "這個帳號可以加派 1 件" : urgent ? (deadline===known?"24 小時內預告重置":"週額度 24 小時內到期")
      : recent ? "平均分配" : "扣除估算與保留後週額度較多";
    choices.push({accountId:a.accountId,model,reason,urgent,headroom,recent,extra});
  }
  choices.sort((a,b)=>b.urgent-a.urgent || b.headroom-a.headroom || a.accountId.localeCompare(b.accountId));
  // Rotate equally funded accounts each poll, without keeping a dispatch ledger.
  const peers = choices.filter(c => c.recent && c.headroom === choices[0].headroom);
  if (choices[0]?.recent && peers.length > 1) {
    const next = peers[Math.floor(now / P.poll) % peers.length];
    choices.unshift(...choices.splice(choices.indexOf(next), 1));
  }
  return choices;
}

export function gptCount(room, now, instance) {
  const age = now - Date.parse(room?.generated_at) / 1000;
  if (!room?.present || room.stale || room.unsupported_schema || !room.running_complete ||
      room.schema_version !== 2 || !(age >= 0 && age <= P.poll) || !Array.isArray(room.running) ||
      room.running.some(r => !r || typeof r !== "object")) return null;
  return room.running.filter(r => /gpt|codex|\bo[34]\b/i.test(r.model + " " + r.provider_instance_id) &&
    (!instance || !r.provider_instance_id || r.provider_instance_id === instance)).length;
}

export function buildQuota(input, previous, now, runningGpt, sources, allowAlerts = true) {
  const observed = input.map(a => observe(a, previous?.accounts ?? [], now));
  const accounts = observed.map(({row:a}) => ({ ...a,
    weeklyReserve:a.provider === "claude" && now < P.claudeUntil ? P.claudeReserve : P.reserve }));
  const plan = resetPlan(accounts, previous?.knownNextReset, sources, now, previous, P);
  for (const a of accounts) {
    if (a.blockReason) { a.status = a.awaitingConfirmation ? "等確認" : "目前不能派"; continue; }
    const pair = ["5h", "Wk"].map(label => a.windows.find(w => w.label === label));
    a.status = a.stale || pair.some(w => !w || (w.resetAt && w.resetAt <= now)) ? "不明" : "可用";
    if (a.status === "可用" && (pair[0].remainingPercent < P.estimates.heavy[0] + P.reserve ||
      pair[1].remainingPercent < P.estimates.heavy[1] + a.weeklyReserve)) a.status = "重活請換帳號";
  }
  const rank = (task, author) => recommend(accounts.filter(a => a.status !== "不明"), { now, runningGpt, task, author });
  const recommendations = { small: rank("small"), normal: rank("normal"), heavy: rank("heavy"),
    reviewByAuthor: Object.fromEntries(providers.map(p => [p, rank("review", p)])) };
  const doc = { generatedAt: now, maxAgeSeconds: P.maxAge, runningGpt, gptLimit: P.gptLimit, reserve5h: P.reserve,
    dispatchPause: loadPause(runningGpt),
    knownNextReset:plan.knownNextReset, manualResetSeen:plan.manualResetSeen,
    gptAccountLimit:P.gptAccountLimit, estimatedCost5hWeekly: P.estimates, accounts, recommendations, upcoming_resets:plan.upcoming_resets,
    reminders:plan.reminders, sourceStatus:plan.sourceStatus };
  const pick = recommendations.heavy[0];
  const name = id => input[accounts.findIndex(a => a.accountId === id)]?.displayName || id;
  const { alerts, view, reminded } = describePlan({ ...doc, notices:plan.notices }, previous, name, now, allowAlerts);
  doc.reminded = reminded;
  const reset = accounts.filter(a => !a.stale).flatMap(a => {
    const labels = a.recentResets.filter(e => now - e.detectedAt < P.recent).map(e => e.label);
    return labels.length ? [name(a.accountId) + " " + [...new Set(labels)].join("/")] : [];
  });
  const blocked = accounts.find(a => a.blockReason);
  const hold = blocked ? name(blocked.accountId) + " " + blocked.status
    : runningGpt >= P.gptLimit ? "重活暫緩，GPT 已達並行上限" : "重活暫緩，請確認雙窗餘額與 GPT 件數";
  const hint = doc.dispatchPause || (reset.length ? "剛重置 " + reset.join("、") + " · " : "") +
    (pick ? "重活先給 " + name(pick.accountId) + "，" + pick.reason : hold);
  return { doc, hint, alerts, view, events: observed.flatMap(({events}, i) => events.map(e => ({ ...e, id: input[i].id }))) };
}

export function publishQuota(path, input, now, runningGpt, sources, allowAlerts, write = writeFileAtomicSync) {
  let previous;
  try { previous = JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { if (e.code !== "ENOENT") throw e; }
  const result = buildQuota(input, previous, now, runningGpt, sources, allowAlerts);
  write(path, JSON.stringify(result.doc, null, 2));
  return result;
}
