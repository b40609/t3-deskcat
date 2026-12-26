import { readFileSync } from "node:fs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

export const handles = { codex: "thsottiaux", antigravity: "_mohansolo" };

// Each visit uses a disposable browser, with no profile or storage imported.
export async function publicPosts(provider) {
  const { chromium } = await import("playwright");
  const handle = handles[provider];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ locale: "en-US", acceptDownloads: false, serviceWorkers:"block" });
    await page.route("**/*", route => {
      const req = route.request(), host = new URL(req.url()).hostname;
      return /(^|\.)(x\.com|twimg\.com)$/.test(host) && !["image","media","font"].includes(req.resourceType())
        ? route.continue() : route.abort();
    });
    const response = await page.goto("https://x.com/" + handle, { waitUntil:"domcontentloaded", timeout:18000 });
    if (!response?.ok()) throw Error("HTTP " + response?.status());
    const wall = '[data-testid="LoginForm_Login_Button"], input[autocomplete="username"], iframe[src*="captcha"], [role="dialog"], [data-testid="error-detail"]';
    await page.locator(wall + ',article time').first().waitFor({timeout:12000}).catch(()=>{});
    if (await page.locator(wall).count() || page.url().includes("/login")) throw Error("wall");
    const posts = await page.locator("article").evaluateAll((articles, handle) => articles.flatMap(article => {
      const time = article.querySelector("time"), path = time?.closest("a")?.getAttribute("href");
      if (!path?.startsWith("/" + handle + "/status/") || !/^\d+$/.test(path.split("/").pop())) return [];
      const text = article.querySelector('[data-testid="tweetText"]')?.innerText;
      return text ? [{ text, url:"https://x.com"+path, posted:time.dateTime }] : [];
    }), handle);
    if (!posts.length) throw Error("no visible posts");
    return posts;
  } finally { await browser.close(); }
}

export const backupUrl = "https://gpt-resets.com/api/v1/status";
const day = 86400;
const epoch = s => Date.parse(s) / 1000;
export function original(url, provider) {
  return typeof url === "string" && url.startsWith("https://x.com/" + handles[provider] + "/status/") &&
    /^https:\/\/x\.com\/\w+\/status\/\d{15,22}$/.test(url) ? url : null;
}

// Resolve the calendar day at the author's stated offset, never at the reader's local date.
export function deadline(text, posted) {
  const match = /\b(today|tomorrow)\s+by\s+(\d{1,2})(?::([0-5]\d))?\s*(am|pm)\s+(PST|PDT)\b/i.exec(text);
  if (!match || !Number.isFinite(posted) || +match[2] < 1 || +match[2] > 12 ||
      /\b(?:maybe|might|possibly|if|not|rumor|or)\b|\?/i.test(text)) return null;
  const offset = (/PDT/i.test(match[5]) ? 7 : 8) * 3600;
  const localDay = Math.floor((posted - offset) / day) + Number(/^tomorrow$/i.test(match[1]));
  const hour = +match[2] % 12 + (/pm/i.test(match[4]) ? 12 : 0);
  const by = localDay * day + offset + hour * 3600 + Number(match[3] || 0) * 60;
  return by > posted ? by : null;
}

function announcement(provider, text, url, posted, level, supplied) {
  if (!original(url,provider) || typeof text !== "string" || !Number.isFinite(posted)) throw Error("invalid source");
  if (/\b(?:cancelled|canceled|banked|redeem|withdrawn)\b/i.test(text)) return null;
  const parsed = /\b(?:delayed|postponed|rescheduled)\b/i.test(text) ? null : deadline(text,posted);
  const latest_by = level === "backup" && parsed !== supplied ? null : parsed;
  return { source_level:level, source_url:url, posted, latest_by,
    confidence:latest_by ? "最晚時間" : "待確認", text:text.slice(0,500) };
}

export function fromBackup(data) {
  if (!data || !Object.hasOwn(data,"scheduled_reset")) throw Error("missing scheduled_reset");
  const s = data.scheduled_reset;
  if (s === null || ["cancelled","canceled","expired","completed","confirmed"].includes(s?.status) ||
      s?.reset_type === "banked") return null;
  if (s?.status !== "pending" || !original(s.tweet_url,"codex")) throw Error("unknown status");
  // X post IDs encode publication time. observed_at can be on the following day.
  const posted = Number((BigInt(s.tweet_url.split("/").pop()) >> 22n) + 1288834974657n) / 1000;
  return announcement("codex", s.text, s.tweet_url, posted, "backup", epoch(s.scheduled_for));
}

export async function backup() {
  const res = await fetch(backupUrl, { signal:AbortSignal.timeout(10000), redirect:"error", credentials:"omit" });
  if (!res.ok) throw Error("backup HTTP " + res.status);
  return fromBackup((await res.json()).data);
}

export function fromPosts(provider, posts, now) {
  const recent = posts.filter(p => epoch(p.posted) <= now && epoch(p.posted) > now - 3 * day)
    .sort((a,b)=>epoch(b.posted)-epoch(a.posted));
  if (!recent.length) throw Error("stale timeline");
  const post = recent.find(p => /\breset(?:s|ting)?\b/i.test(p.text) &&
    /\b(today|tomorrow|by|landing|planned|scheduled|postponed|delayed|cancell?ed|rescheduled|will)\b/i.test(p.text));
  return post ? announcement(provider,post.text,post.url,epoch(post.posted),"primary") : undefined;
}

// Persist the last result and independent retry clocks. A failed source never means no announcement.
export class ResetSources {
  constructor(path, read = publicPosts, fallback = backup) {
    this.path = path;
    this.read = read;
    this.fallback = fallback;
    this.cache = {};
    try { if (path) this.cache = JSON.parse(readFileSync(path,"utf8")) ?? {}; } catch {}
  }
  async check(key, now, query) {
    const old = this.cache[key];
    if (old?.next > now) return old;
    try {
      const item = await query();
      return this.cache[key] = { next:now+1200, item:item ?? null, empty:item === undefined, failures:0 };
    } catch {
      const failures = Math.min(5, (old?.failures || 0)+1);
      return this.cache[key] = { next:now+Math.min(21600,1200*2**failures), failures, item:old?.item ?? null };
    }
  }
  async refresh(providers, now) {
    if (this.busy) return;
    this.busy = true;
    const before = JSON.stringify(this.cache);
    try {
      for (const p of Object.keys(handles)) {
        if (!providers.has(p)) continue;
        const primary = await this.check(p,now,async()=>fromPosts(p,await this.read(p),now));
        if (p === "codex" && (primary.failures || primary.empty)) await this.check("backup",now,this.fallback);
      }
      const after = JSON.stringify(this.cache);
      if (this.path && before !== after) writeFileAtomicSync(this.path, after);
    } finally { this.busy = false; }
  }
  view(now) {
    const out = {};
    for (const p of Object.keys(handles)) {
      const first = this.cache[p];
      const source = p === "codex" && (first?.failures || first?.empty) ? this.cache.backup : first;
      const item = source?.item;
      const active = item && original(item.source_url,p) && (item.latest_by ?? item.posted+2*day) > now;
      out[p] = { status:!source ? "查詢中" : source.failures || source.next < now ? "讀不到" : "ok",
        item:active ? item : null };
    }
    return out;
  }
}
