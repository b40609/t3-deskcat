import { createHash, randomBytes } from "node:crypto";
import { channel as diagnostics } from "node:diagnostics_channel";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
export const safeAlias = value => typeof value === "string" && /^[\p{L}\p{N} -]{1,20}$/u.test(value.trim()) ? value.trim() : "";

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
    sendNotice: post,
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
