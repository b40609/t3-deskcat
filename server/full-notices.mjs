import { readFileSync } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { uniqueTmpPath, DEFAULT_RETRY_DELAYS_MS, isTransientFsError } from "./atomic-write.mjs";
import { POLICY } from "./quota-smart.mjs";
import { digest, safeAlias, sanitizeNoticeText } from "./discord-full.mjs";

const windows = new Set(["5h", "Wk", "Mo", "3P 5h", "3P Wk", "Argon 5h", "Argon Wk", "Wk Sonnet", "Wk Opus"]);
const delays = [2000, 5000, 15000, 30000, 60000, 300000];

function connectionFailed(error) {
  if (error?.name === "TimeoutError") return true;
  const causes = error?.cause?.errors ?? [error?.cause ?? error];
  return causes.length > 0 && causes.every(e =>
    ["ENOTFOUND","EAI_AGAIN","ECONNREFUSED","ENETUNREACH","EHOSTUNREACH","UND_ERR_CONNECT_TIMEOUT"].includes(e?.code));
}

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
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path);
        break;
      } catch (error) {
        if (!isTransientFsError(error) || attempt >= DEFAULT_RETRY_DELAYS_MS.length) throw error;
        await sleep(DEFAULT_RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

function validJob(j) {
  if (!/^[a-f0-9]{24}$/.test(j?.nonce) || !["phone", "desktop"].includes(j.channel) ||
      !Number.isFinite(j.due) || !Number.isInteger(j.tries)) return false;
  if (j.kind === "notice") {
    return typeof j.title === "string" && typeof j.body === "string" && typeof j.phoneText === "string";
  }
  return j.kind === undefined || j.kind === "full";
}

function load(path, log) {
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (saved.samples && typeof saved.samples === "object" && !Array.isArray(saved.samples) &&
        Array.isArray(saved.jobs) && saved.jobs.every(validJob)) return saved;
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
    // Only the canonical ID identifies the account. Credential timestamps and
    // transient sign-in state change during ordinary renewal.
    const key = digest([a.provider, a.id, a.name, Array.isArray(a.identity) ? a.identity[0] : a.identity]);
    live.add(key);
    if (a.status !== "ok" || a.awaitingConfirmation || !Number.isFinite(a.updatedAt) ||
        a.updatedAt > now || now - a.updatedAt > POLICY.maxAge) continue;
    const baseline = state.samples[key] ??= {};
    let filled = false;
    for (const w of [...(a.primaryWindows ?? []), ...(a.extraWindows ?? [])]) {
      const { label, remainingPercent: value, resetAt } = w;
      if (w.unconfirmedFull || (a.dispatchBlock && value !== 0)) continue;
      if (!windows.has(label) || !Number.isFinite(value) || value < 0 || value > 100 ||
          (resetAt != null && resetAt <= now)) continue;
      const prev = baseline[label];
      if (prev?.readAt >= a.updatedAt) continue;
      const full = value === 100;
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
    if (!live.has(key) && !Object.values(state.samples[key]).some(w => now - w.readAt < 31 * POLICY.day)) {
      delete state.samples[key];
      changed = true;
    }
  }
  return changed;
}

export function createFullNotices({ path, phone, desktop, enabled, alertEnabled = enabled, quiet, log, now = Date.now,
  schedule = setTimeout, cancel = clearTimeout, write = persist }) {
  const state = load(path, log);
  const busy = new Set();
  let timer, writing = Promise.resolve(true), diskError = false, rewriteAt = Infinity;
  const jobEnabled = j => (j.kind === "notice" ? alertEnabled() : enabled());
  const jobPrefix = j => (j.kind === "notice" ? "notice" : "full");
  function save() {
    const json = JSON.stringify(state);
    writing = writing.then(async () => {
      try {
        await write(path, json);
        diskError = false;
        rewriteAt = Infinity;
        return true;
      } catch {
        log("full notification write failed");
        diskError = true;
        rewriteAt = now() + 2000;
        arm();
        return false;
      }
    });
    return writing;
  }
  function enqueue(account, alias, nonce) {
    for (const channel of ["desktop", "phone"]) {
      if (channel === "desktop" ? !desktop : !phone || phone.invalid) continue;
      state.jobs.push({ account, alias, nonce, channel, target: channel === "phone" ? phone.target : undefined,
        tries: 0, due: now() });
    }
  }
  async function enqueueNotice({ title, body, phoneText, nonce } = {}) {
    if (!alertEnabled()) return false;
    const safeTitle = sanitizeNoticeText(title ?? "", { maxLen: 80, multiline: false }) || "AI 對話停住";
    const safeBody = sanitizeNoticeText(body ?? "", { maxLen: 240, multiline: true }) || safeTitle;
    const safePhone = sanitizeNoticeText(phoneText ?? `${safeTitle}\n${safeBody}`, { maxLen: 300, multiline: true }) || safeTitle;
    const id = typeof nonce === "string" && /^[a-f0-9]{24}$/.test(nonce)
      ? nonce
      : digest(["notice", safeTitle, safeBody, safePhone, now()]);
    // Keep a receipt even after both jobs drain, in case the monitor crashed before ack.
    const receipts = state.noticeReceipts ??= {};
    if (Object.hasOwn(receipts, id)) return diskError ? save() : writing;
    let added = false;
    for (const channel of ["desktop", "phone"]) {
      if (channel === "desktop" ? !desktop : !phone || phone.invalid) continue;
      if (state.jobs.some(j => j.channel === channel && j.nonce === id)) continue;
      state.jobs.push({
        kind: "notice",
        title: safeTitle,
        body: safeBody,
        phoneText: safePhone,
        nonce: id,
        channel,
        target: channel === "phone" ? phone.target : undefined,
        tries: 0,
        due: now(),
      });
      added = true;
    }
    if (!added && !state.jobs.some(j => j.nonce === id)) return false;
    for (const [key, time] of Object.entries(receipts)) {
      if (time < now() - 31 * POLICY.day) delete receipts[key];
    }
    receipts[id] = now();
    const committed = await save();
    arm();
    return committed;
  }
  const due = j => {
    if (j.hold) return (j.uncertain ?? j.due) + 86400000;
    if (j.channel !== "phone") return j.due;
    if (phone?.invalid) return Infinity;
    return Math.min(Math.max(j.due, state.rateUntil ?? 0), (j.uncertain ?? Infinity) + 120000);
  };
  function arm() {
    cancel(timer);
    const pending = state.jobs.filter(j => !busy.has(j.channel));
    const delay = Math.max(0, Math.min(rewriteAt, ...pending.map(due)) - now());
    if (!Number.isFinite(delay)) return;
    timer = schedule(tick, Math.min(300000, delay));
    timer.unref();
  }
  function remove(job) {
    state.jobs = state.jobs.filter(j => j !== job);
  }
  async function deliver(job) {
    const { channel } = job;
    const prefix = jobPrefix(job);
    busy.add(channel);
    const previous = job.uncertain;
    try {
      // Only an ambiguous POST is subject to Discord's short nonce window. Explicit
      // rejections and failed connections remain retryable across long outages.
      if (channel === "phone") job.uncertain ??= now();
      if (!await save() || !jobEnabled(job) || quiet() || !state.jobs.includes(job)) {
        job.uncertain = previous;
        job.due = now() + 2000;
        return;
      }
      if (channel === "desktop") {
        const title = job.kind === "notice" ? job.title : "額度重設";
        const body = job.kind === "notice" ? job.body : (safeAlias(job.alias) ? job.alias + " 補滿" : "有帳號補滿");
        await desktop(title, body, { tag: job.nonce.slice(0, 16), silent: job.tries > 0 || job.replayed });
      } else {
        const result = job.kind === "notice"
          ? await phone.sendNotice(job.phoneText, job.nonce)
          : await phone.send(job.alias, job.nonce);
        if (!result.accepted) {
          job.uncertain = previous;
          retry(job, result.status, result.wait);
          return;
        }
      }
      remove(job);
      log(prefix + " " + channel + " accepted");
    } catch (err) {
      if (channel === "desktop" && (err?.toastStatus === "disabled" || err?.toastStatus === "missing" || job.tries >= 3)) {
        remove(job);
        log(prefix + " desktop unavailable");
      } else {
        if (connectionFailed(err))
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
    log(`${jobPrefix(job)} ${job.channel} ${status} retry ${job.tries}`);
  }
  function tick() {
    let changed = false;
    for (const job of state.jobs) {
      if (busy.has(job.channel) || due(job) > now()) continue;
      if (job.hold || !jobEnabled(job) || (job.channel === "phone" ? !phone || job.target !== phone.target : !desktop)) {
        remove(job);
        changed = true;
      } else if (job.uncertain != null && now() - job.uncertain >= 120000) {
        job.hold = true;
        log(`${jobPrefix(job)} phone receipt unknown`);
        changed = true;
      } else if (quiet()) {
        job.due = now() + 60000;
      } else {
        void deliver(job);
      }
    }
    if (changed || rewriteAt <= now()) {
      rewriteAt = Infinity;
      save();
    }
    arm();
  }
  for (const job of state.jobs) if (job.channel === "desktop") job.replayed = true;
  arm();
  return {
    update(accounts, settings, time) {
      if (!enabled()) {
        const hadFull = state.jobs.some(j => j.kind !== "notice");
        if (!hadFull && !Object.keys(state.samples).length) return;
        state.jobs = state.jobs.filter(j => j.kind === "notice");
        state.samples = {};
      } else if (!observe(state, accounts, settings, time, enqueue) && !diskError) return;
      save();
      arm();
    },
    notify: enqueueNotice,
    status() {
      if (diskError) return "通知紀錄寫入失敗，寫入成功後才會傳送";
      if (phone?.invalid) return "手機通知設定不完整，請檢查 Discord 設定";
      return [
        state.jobs.some(j => j.channel === "phone" && !j.hold && j.tries) && "手機通知尚未送達，將自動重試",
        state.jobs.some(j => j.hold) && "手機通知回執待確認，請核對 Discord 頻道",
      ].filter(Boolean).join("；");
    },
    flush: () => writing,
  };
}
