import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";
import { digest, formatResets } from "./reset-notices.mjs";

const FIRST = 5_000, WAVE = 90_000, DAY = 86_400_000;
const RETRY = [2_000, 5_000, 15_000];
const snowflake = s => typeof s === "string" && /^\d{17,20}$/.test(s);
const validJob = job => job == null || (Number.isFinite(job.due) &&
  Number.isInteger(job.tries) && job.tries >= 0 && job.tries <= RETRY.length &&
  (job.first == null || Number.isFinite(job.first)));
const validWave = w => w && /^[a-f0-9]{24}$/.test(w.nonce) && Number.isFinite(w.start) &&
  Array.isArray(w.items) && w.items.every(i => i?.key) && validJob(w.phone) && validJob(w.desktop);

export function discordReceiver(env, request = fetch) {
  if (env.DESKCAT_PHONE_ENABLED !== "1") return null;
  const channel = env.DESKCAT_DISCORD_CHANNEL;
  const token = env.DESKCAT_DISCORD_TOKEN;
  if (!snowflake(channel) || !token?.trim()) throw new Error("missing Discord configuration");
  const aliases = new Set((env.DESKCAT_PHONE_ALIASES ?? "").split(",").map(s => s.trim()));
  return {
    target: digest(channel),
    async send(items, nonce, id) {
      if (id && !snowflake(id)) throw new Error("invalid message id");
      const body = { content: formatResets(items, aliases), allowed_mentions: { parse: [] } };
      if (!id) Object.assign(body, { nonce, enforce_nonce: true });
      const res = await request(`https://discord.com/api/v10/channels/${channel}/messages` + (id ? "/" + id : ""), {
        method: id ? "PATCH" : "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const wait = Number(res.headers.get("retry-after"));
        return { status: res.status, wait: Number.isFinite(wait) && wait > 0 ? wait * 1000 : 0 };
      }
      const message = await res.json();
      if (!snowflake(message.id) || (id && id !== message.id)) throw new Error("invalid receipt");
      return { id: message.id, outdated: message.content !== body.content };
    },
  };
}

// Persist a wave before the first attempt. Discord enforces the same nonce for a few
// minutes, so never replay an ambiguous create outside our shorter retry window.
export function createResetDelivery({ path, log, desktop, phone, quiet, enabled,
  now = Date.now, schedule = setTimeout, cancel = clearTimeout }) {
  let state = { seen: {}, waves: [] };
  let timer;
  const active = new Set();
  try {
    const saved = JSON.parse(readFileSync(path, "utf8"));
    if (!saved.seen || typeof saved.seen !== "object" || Array.isArray(saved.seen) ||
        !Array.isArray(saved.waves) || !saved.waves.every(validWave)) throw new Error("invalid queue");
    state = saved;
  } catch (e) {
    if (e.code !== "ENOENT") log("reset queue unreadable");
  }

  function save() {
    try {
      writeFileAtomicSync(path, JSON.stringify(state), { delays: [] });
      return true;
    } catch {
      log("reset queue write failed");
      return false;
    }
  }

  function arm() {
    cancel(timer);
    const times = state.waves.flatMap(w => ["desktop", "phone"].map(k => w[k]))
      .filter(job => job && !active.has(job)).map(job => job.due);
    if (times.length) timer = schedule(tick, Math.min(60_000, Math.max(0, Math.min(...times) - now()))).unref();
  }

  function enqueue(items) {
    const time = now();
    let changed = false;
    for (const item of items) {
      if (state.seen[item.key] > time) continue;
      changed = true;
      state.seen[item.key] = time + 2 * DAY;
      let wave = state.waves.find(w => w.kind === item.kind && time >= w.start && time - w.start <= WAVE);
      if (!wave) {
        wave = { kind: item.kind, start: time, nonce: randomBytes(12).toString("hex"),
          target: phone?.target, items: [] };
        state.waves.push(wave);
      }
      wave.items.push(item);
      const due = Math.max(time, wave.start + FIRST);
      if (desktop) wave.desktop ??= { due, tries: 0 };
      if (phone && wave.target === phone.target && !wave.failed) wave.phone ??= { due, tries: 0 };
    }
    if (changed) {
      for (const [key, expiry] of Object.entries(state.seen)) if (expiry <= time) delete state.seen[key];
      state.waves = state.waves.filter(w => w.desktop || w.phone || time - w.start <= WAVE);
      save();
      arm();
    }
  }

  async function deliver(wave, key, job) {
    active.add(job);
    const items = wave.items.slice();
    let failure;
    try {
      if (key === "desktop") {
        await desktop(wave.kind === "preview" ? "額度重置預告" : "額度更新", formatResets(items),
          { tag: wave.nonce.slice(0, 16), silent: !!wave.shown });
        wave.shown = true;
      } else {
        const result = await phone.send(items, wave.nonce, wave.messageId);
        if (!result.id) failure = result;
        else {
          const created = !wave.messageId;
          wave.messageId = result.id;
          // A lost POST reply followed by a nonce hit may return the older content.
          if (created && result.outdated) wave.phone = { due: now(), tries: 0 };
        }
      }
    } catch {
      failure = { status: "transport" };
    }
    active.delete(job);
    if (failure) {
      const retryable = failure.status === "transport" || failure.status === 429 || failure.status >= 500;
      const wait = Math.max(RETRY[job.tries] ?? 0, failure.wait ?? 0);
      if (retryable && job.tries < RETRY.length && now() + wait < job.first + WAVE) {
        job.tries++;
        job.due = now() + wait;
        log(`reset ${key} ${failure.status} retry ${job.tries}`);
      } else {
        log(`reset ${key} ${failure.status} stopped`);
        if (key === "phone") wave.failed = true;
        delete wave[key];
      }
    } else {
      log(`reset ${key} accepted`);
      if (wave.items.length > items.length) wave[key] = { due: now(), tries: 0 };
      else if (wave[key] === job) delete wave[key];
    }
    save();
    arm();
  }

  function tick() {
    const time = now();
    const ready = [];
    for (const w of state.waves) {
      for (const key of ["desktop", "phone"]) {
        const job = w[key];
        if (!job || active.has(job) || job.due > time) continue;
        if (!enabled() || (key === "phone" && (!phone || phone.target !== w.target)) ||
            (key === "desktop" && !desktop) || time - w.start > DAY ||
            (job.first != null && time - job.first >= WAVE)) {
          delete w[key];
          log(`reset ${key} cancelled or expired`);
        } else if (quiet()) {
          job.due = time + 60_000;
        } else {
          job.first ??= time;
          ready.push([w, key, job]);
        }
      }
    }
    const durable = save();
    for (const [w, key, job] of ready) {
      if (!durable && key === "phone") {
        job.due = time + 5_000;
        continue;
      }
      void deliver(w, key, job);
    }
    arm();
  }

  arm();
  return enqueue;
}
