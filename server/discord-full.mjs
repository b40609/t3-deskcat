import { createHash, randomBytes } from "node:crypto";
import { channel as diagnostics } from "node:diagnostics_channel";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
export const safeAlias = value => typeof value === "string" && /^[\p{L}\p{N} -]{1,20}$/u.test(value.trim()) ? value.trim() : "";

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/gi,
  /(?:\b(?:[\w-]*?(?:token|secret|password|passwd|pwd|key)|api key|private key|authorization)|密碼|金鑰|權杖)["']?\s*[:=：]\s*(?:(?:Bearer|Basic|Bot)\s+)?(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\s,;，；]+)/gi,
  /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|AIza)[\w-]+/gi,
  /\b[A-Za-z0-9_-]{18,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{18,}\b/g,
  /\b(?:Bearer|Bot|Basic|token|password|passwd|api[_-]?key)\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?=[A-Za-z0-9_-]*[A-Za-z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}\b/g,
];

const PATH_AND_URL_PATTERNS = [
  /\b(?:https?|wss?|file|t3|t3-thread):\/\/[^\n"<>|｜]+/gi,
  // Unquoted paths may contain spaces. Drop through the next field delimiter.
  /(?:[A-Za-z]:[\\/]|\\\\|[.~]{1,2}[\\/]|\/(?=\S)|[\w.-]+\\)[^\n"<>|｜，；」』]*/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
];

/**
 * Strips secrets, tokens, URLs, emails, and filesystem paths before text leaves the machine
 * (or reaches a Windows toast). Preserves line breaks when `multiline` is true.
 */
export function sanitizeNoticeText(raw, { maxLen = 300, multiline = true } = {}) {
  if (typeof raw !== "string") return "";
  let text = raw.toWellFormed().replace(/\r\n?/g, "\n");
  text = text.replace(multiline ? /[\u0000-\u0009\u000b-\u001f\u007f]/g : /[\u0000-\u001f\u007f]/g, " ");
  for (const re of SECRET_PATTERNS) text = text.replace(re, "");
  for (const re of PATH_AND_URL_PATTERNS) text = text.replace(re, "");
  const lines = text
    .split("\n")
    .map(line => line.replace(/[ \t]{2,}/g, " ").trim())
    .filter(Boolean);
  const joined = multiline ? lines.join("\n") : lines.join(" ");
  const chars = Array.from(joined);
  return (chars.length > maxLen ? chars.slice(0, Math.max(0, maxLen - 1)).join("").trimEnd() + "…" : joined).trim();
}

export function discordReceiver(env, request = fetch, { apiBase = "https://discord.com" } = {}) {
  if (env.DESKCAT_PHONE_ENABLED !== "1") return null;
  const channel = env.DESKCAT_DISCORD_CHANNEL?.trim();
  const token = env.DESKCAT_DISCORD_TOKEN?.trim();
  if (!/^\d{17,20}$/.test(channel) || !token || !/^[!-~]+$/.test(token)) return { invalid:true };
  const origin = new URL(apiBase).origin;
  const aliases = new Set((env.DESKCAT_PHONE_ALIASES ?? "").split(",").map(safeAlias));
  async function post(content, nonce) {
    const path = "/api/v10/channels/" + channel + "/messages";
    const sending = diagnostics("undici:client:sendHeaders");
    // A timeout before Undici sends headers is safe to retry. Once headers
    // leave the process we cannot tell whether Discord stored the message.
    let sent = false;
    function onSend(event) {
      if (event.request.origin === origin && event.request.path === path) sent = true;
    }
    const body = JSON.stringify({ content, nonce, enforce_nonce: true, allowed_mentions: { parse: [] } });
    sending.subscribe(onSend);
    let res;
    try {
      res = await request(origin + path, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
        body,
      });
    } catch (err) {
      if (sent && err.name === "TimeoutError") throw new Error("unknown receipt");
      throw err;
    } finally { sending.unsubscribe(onSend); }
    if (!res.ok) {
      let wait = 0;
      if (res.status === 429) {
        const body = await res.json().catch(() => null);
        const seconds = [res.headers.get("retry-after"), body?.retry_after].map(Number).filter(Number.isFinite);
        wait = Math.ceil(Math.max(0, ...seconds) * 1000);
      }
      return { status: res.status, wait };
    }
    const receipt = await res.json().catch(() => null);
    if (!/^\d{17,20}$/.test(receipt?.id)) throw new Error("invalid receipt");
    return { accepted: true };
  }
  return {
    target: digest(channel),
    send(alias, nonce) {
      const name = safeAlias(alias);
      return post(name && aliases.has(name) ? name + " 補滿" : "有帳號補滿", nonce);
    },
    sendNotice(content, nonce) {
      const safe = sanitizeNoticeText(content, { maxLen: 300, multiline: true }) || "AI 對話停住通知";
      return post(safe, nonce);
    },
    test: () => post("桌寵手機測試通知", randomBytes(12).toString("hex")),
  };
}

export async function testPhone(phone) {
  if (!phone || phone.invalid) return "手機通知未啟用或設定不完整";
  try {
    const result = await phone.test();
    if (result.accepted) return "Discord 已接收，請在 iPhone 確認是否收到";
    return "Discord 拒絕測試通知（" + result.status + "）";
  } catch {
    return "未收到 Discord 回覆，請先檢查頻道與網路";
  }
}
