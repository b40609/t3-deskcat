import { readFileSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { uniqueTmpPath } from "./atomic-write.mjs";
import { POLICY } from "./quota-smart.mjs";
import { digest, safeAlias } from "./discord-full.mjs";

const windows = new Set(["5h", "Wk", "Mo", "3P 5h", "3P Wk", "Argon 5h", "Argon Wk", "Wk Sonnet", "Wk Opus"]);
const delays = [2000, 5000, 15000, 30000, 60000, 300000];

// Store the confirmed baseline and the resulting jobs in the same atomic replacement.
// A crash can replay a pending job but cannot advance the baseline without the job.
async function persist(path, json) {
  const tmp = uniqueTmpPath(path);
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(json);
      await file.sync();
    } finally { await file.close(); }
    await rename(tmp, path);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function load(path, log) {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.samples && typeof saved.samples === "object" && !Array.isArray(saved.samples) &&
        Array.isArray(saved.jobs) && saved.jobs.every(j => /^[a-f0-9]{24}$/.test(j?.nonce) &&
          ["phone", "desktop"].includes(j.channel) && Number.isFinite(j.due) && Number.isInteger(j.tries))) return saved;
    log("full notification state invalid");
  } catch (err) {
    if (err.code !== "ENOENT") log("full notification state unreadable");
  }
  return { samples: {}, jobs: [] };
}

// Detect transitions using confirmed samples only. A deadline by itself is not evidence.
// All windows of one account observed together produce at most one event.
function observe(state, accounts, settings, now, enqueue) {
  let changed = false;
  const live = new Set();
  for (const a of accounts) {
    const pref = settings.accountPrefs?.[a.id];
    if (pref?.hidden) continue;
    const key = digest([a.provider, a.id, a.name, a.identity]);
    live.add(key);
    if (a.status !== "ok" || a.awaitingConfirmation || a.dispatchBlock || !Number.isFinite(a.updatedAt) ||
        a.updatedAt > now || now - a.updatedAt > POLICY.maxAge) continue;
    const baseline = state.samples[key] ??= {};
    let filled = false;
    for (const w of [...(a.primaryWindows ?? []), ...(a.extraWindows ?? [])]) {
      const { label, remainingPercent: value, resetAt } = w;
      if (!windows.has(label) || !Number.isFinite(value) || value < 0 || value > 100 ||
          (resetAt != null && resetAt <= now)) continue;
      const prev = baseline[label];
      if (prev?.readAt >= a.updatedAt) continue;
      const full = value === 100 && !w.unconfirmedFull;
      const next = { readAt: a.updatedAt, full, resetAt, notified: prev?.notified };
      if (full && prev?.full === false && (prev.resetAt == null || prev.notified !== prev.resetAt)) {
        filled = true;
        next.notified = prev.resetAt;
      }
      baseline[label] = next;
      changed = true;
    }
    if (filled) enqueue(key, safeAlias(pref?.alias), digest([key, a.updatedAt]));
  }
  for (const key of Object.keys(state.samples)) {
    if (!live.has(key)) {
      delete state.samples[key];
      changed = true;
    }
  }
  return changed;
}

export function createFullNotices({ path, phone, desktop, enabled, quiet, log, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, write = persist }) {
  const state = load(path, log);
  const busy = new Set();
  let timer, writing = Promise.resolve(true), diskError = false;
  function save() {
    const json = JSON.stringify(state);
    writing = writing.then(async () => {
      try {
        await write(path, json);
        diskError = false;
        return true;
      } catch {
        log("full notification write failed");
        diskError = true;
        return false;
      }
    });
    return writing;
  }
  function enqueue(account, alias, nonce) {
    for (const channel of ["desktop", "phone"]) {
      if (channel === "desktop" ? !desktop : !phone) continue;
      state.jobs.push({ account, alias, nonce, channel, target: channel === "phone" ? phone.target : undefined,
        tries: 0, due: now() });
    }
  }
  const due = j => j.channel === "phone" ? Math.max(j.due, state.rateUntil ?? 0) : j.due;
  function arm() {
    cancel(timer);
    const pending = state.jobs.filter(j => !busy.has(j.channel) && !j.hold);
    if (!pending.length) return;
    const delay = Math.max(0, Math.min(...pending.map(due)) - now());
    timer = schedule(tick, Math.min(300000, delay));
    timer.unref();
  }
  function remove(job) {
    state.jobs = state.jobs.filter(j => j !== job);
  }
  async function deliver(job) {
    const { channel } = job;
    busy.add(channel);
    const previous = job.uncertain;
    try {
      // Only an ambiguous POST is subject to Discord's short nonce window. Explicit
      // rejections and failed connections remain retryable across long outages.
      if (channel === "phone" && previous != null && now() - previous >= 120000) {
        job.hold = true;
        log("full phone receipt unknown");
        return;
      }
      if (channel === "phone") job.uncertain ??= now();
      if (!await save() || !enabled() || quiet() || !state.jobs.includes(job)) {
        job.uncertain = previous;
        job.due = now() + 2000;
        return;
      }
      if (channel === "desktop") {
        await desktop("額度重設", safeAlias(job.alias) ? job.alias + " 補滿" : "有帳號補滿",
          { tag: job.nonce.slice(0,16), silent: job.tries > 0 });
      } else {
        const result = await phone.send(job.alias, job.nonce);
        if (!result.accepted) {
          job.uncertain = previous;
          retry(job, result.status, result.wait);
          return;
        }
      }
      remove(job);
      log("full " + channel + " accepted");
    } catch (err) {
      if (channel === "desktop" && (err?.toastStatus === "disabled" || err?.toastStatus === "missing" || job.tries >= 3)) {
        remove(job);
        log("full desktop unavailable");
      } else {
        if (["ENOTFOUND","EAI_AGAIN","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","UND_ERR_CONNECT_TIMEOUT"].includes(err?.cause?.code))
          job.uncertain = previous;
        retry(job, "transport");
      }
    } finally {
      await save();
      busy.delete(channel);
      arm();
    }
  }
  function retry(job, status, wait = 0) {
    const delay = status >= 400 && status < 500 && status !== 429 ? 300000 : delays[Math.min(job.tries, delays.length - 1)];
    job.due = now() + Math.max(delay, wait);
    job.tries++;
    if (status === 429) state.rateUntil = job.due;
    log(`full ${job.channel} ${status} retry ${job.tries}`);
  }
  function tick() {
    let changed = false;
    for (const job of state.jobs) {
      if (busy.has(job.channel) || job.hold || due(job) > now()) continue;
      if (!enabled() || (job.channel === "phone" ? !phone || job.target !== phone.target : !desktop)) {
        remove(job);
        changed = true;
      } else if (quiet()) {
        job.due = now() + 60000;
      } else {
        void deliver(job);
      }
    }
    if (changed) save();
    arm();
  }
  arm();
  return {
    update(accounts, settings, time) {
      if (!enabled()) {
        if (!state.jobs.length && !Object.keys(state.samples).length) return;
        state.jobs = [];
        state.samples = {};
      } else if (!observe(state, accounts, settings, time, enqueue) && !diskError) return;
      save();
      arm();
    },
    status() {
      if (diskError) return "通知紀錄寫入失敗，寫入成功後才會傳送";
      if (state.jobs.some(j => j.hold)) return "手機通知回執待確認，請核對 Discord 頻道";
      return state.jobs.some(j => j.channel === "phone" && j.tries) ? "手機通知尚未送達，將自動重試" : "";
    },
    flush: () => writing,
  };
}
