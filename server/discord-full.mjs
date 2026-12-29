import { createHash, randomBytes } from "node:crypto";

export const digest = value => createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 24);
export const safeAlias = value => typeof value === "string" && /^[\p{L}\p{N} -]{1,20}$/u.test(value.trim()) ? value.trim() : "";

export function discordReceiver(env, request = fetch) {
  if (env.DESKCAT_PHONE_ENABLED !== "1") return null;
  const channel = env.DESKCAT_DISCORD_CHANNEL;
  const token = env.DESKCAT_DISCORD_TOKEN;
  if (!/^\d{17,20}$/.test(channel) || !token?.trim()) throw new Error("invalid phone configuration");
  const aliases = new Set((env.DESKCAT_PHONE_ALIASES ?? "").split(",").map(safeAlias));
  async function post(content, nonce) {
    const res = await request("https://discord.com/api/v10/channels/" + channel + "/messages", {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(5000),
      headers: { Authorization: "Bot " + token, "Content-Type": "application/json" },
      body: JSON.stringify({ content, nonce, enforce_nonce: true, allowed_mentions: { parse: [] } }),
    });
    if (!res.ok) {
      let wait = 0;
      if (res.status === 429) {
        const body = await res.json().catch(() => null);
        const seconds = [res.headers.get("retry-after"), body?.retry_after].map(Number).filter(Number.isFinite);
        wait = Math.ceil(Math.max(0, ...seconds) * 1000);
      }
      return { status: res.status, wait };
    }
    if (!/^\d{17,20}$/.test((await res.json())?.id)) throw new Error("invalid receipt");
    return { accepted: true };
  }
  return {
    target: digest(channel),
    send(alias, nonce) {
      const name = safeAlias(alias);
      return post(name && aliases.has(name) ? name + " 補滿" : "有帳號補滿", nonce);
    },
    test: () => post("桌寵手機測試通知", randomBytes(12).toString("hex")),
  };
}

export async function testPhone(phone) {
  if (!phone) return "手機通知未啟用或設定不完整";
  try {
    const result = await phone.test();
    if (result.accepted) return "Discord 已接收，請在 iPhone 確認是否收到";
    return "Discord 拒絕測試通知（" + result.status + "）";
  } catch {
    return "未收到 Discord 回覆，請先檢查頻道與網路";
  }
}
