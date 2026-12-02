import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { buildIsolatedEnv, findAgy, hasProfileSignin, profileHomeForAccount } from "./antigravity-cli.mjs";

export function googleLoginLink(value) {
  try {
    const url = new URL(value);
    if (url.origin !== "https://accounts.google.com" || url.username || url.password || url.hash ||
        !["/o/oauth2/auth", "/o/oauth2/v2/auth"].includes(url.pathname) ||
        url.searchParams.get("response_type") !== "code" || !url.searchParams.get("state")) return null;
    if (["response_type", "state", "redirect_uri"].some((key) => url.searchParams.getAll(key).length !== 1)) return null;
    const callback = new URL(url.searchParams.get("redirect_uri"));
    if (callback.href === "https://antigravity.google/oauth-callback") return { url: url.href, method: "code" };
    if (callback.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(callback.hostname) &&
        callback.port && !callback.username && !callback.password) return { url: url.href, method: "automatic" };
  } catch {}
  return null;
}

export function createAgyConnect({
  executable = findAgy, alreadyConnected = hasProfileSignin, profile = profileHomeForAccount,
  spawnLogin = spawn, timeoutMs = 120_000, signinPollMs = 1_000,
} = {}) {
  let active = null;
  const finish = (flow, phase, exited = false) => {
    if (flow.phase !== "waiting" && flow.phase !== "submitting") return;
    clearTimeout(flow.timeout);
    clearInterval(flow.signinPoll);
    flow.phase = phase;
    flow.link = null;
    flow.child.stdin.destroy();
    if (!exited) flow.child.kill();
  };
  const view = (flow) => ({
    id: flow.id, phase: flow.phase, url: flow.link?.url ?? null, method: flow.link?.method ?? null,
  });

  return {
    start(accountId) {
      if (active?.accountId === accountId && ["waiting", "submitting"].includes(active.phase)) return view(active);
      if (active && ["waiting", "submitting"].includes(active.phase)) throw new Error("請先完成目前的 Google 連結");
      if (alreadyConnected(accountId)) return { id: null, phase: "connected", url: null, method: null };
      const home = profile(accountId);
      const exe = executable();
      if (!home || !exe) throw new Error("請先安裝官方 Antigravity CLI");
      const env = buildIsolatedEnv(home);
      // ACP and the normal CLI must stay inside this dedicated DeskCat profile.
      env.NO_BROWSER = "true";
      delete env.DISPLAY;
      delete env.WAYLAND_DISPLAY;
      mkdirSync(join(home, "AppData", "Roaming"), { recursive: true });
      mkdirSync(join(home, "AppData", "Local"), { recursive: true });
      const child = spawnLogin(exe, ["acp", "--login"], { cwd: home, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
      const flow = { id: randomUUID(), accountId, phase: "waiting", link: null, child, timeout: null, signinPoll: null };
      active = flow;
      const signinPhase = (fallback) => alreadyConnected(accountId) ? "connected" : fallback;
      flow.timeout = setTimeout(() => finish(flow, signinPhase("expired")), timeoutMs);
      flow.timeout.unref();
      flow.signinPoll = setInterval(() => {
        if (alreadyConnected(accountId)) finish(flow, "connected");
      }, signinPollMs);
      flow.signinPoll.unref();
      for (const output of [child.stdout, child.stderr]) {
        let buffer = "";
        output.setEncoding("utf8");
        output.on("data", (text) => {
          if (flow.phase !== "waiting" || flow.link) return;
          buffer = (buffer + text).slice(-16_384);
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop();
          for (const line of lines) {
            const candidate = line.match(/https:\/\/accounts\.google\.com\/[^\s]+/)?.[0];
            if (candidate) flow.link = googleLoginLink(candidate);
            if (flow.link) break;
          }
        });
      }
      child.stdin.on("error", () => finish(flow, signinPhase("failed")));
      child.on("error", () => finish(flow, signinPhase("failed")));
      child.on("close", () => {
        finish(flow, signinPhase("failed"), true);
      });
      return view(flow);
    },
    update(id, action, code) {
      if (typeof id !== "string" || active?.id !== id) throw new Error("登入已過期，請重新連結");
      if (action === "cancel") finish(active, "cancelled");
      if (action === "complete") {
        if (active.phase !== "waiting" || active.link?.method !== "code" || typeof code !== "string" ||
            !/^[a-zA-Z0-9._~/\-]{8,2048}$/.test(code.trim())) throw new Error("請貼上 Google 顯示的授權碼");
        active.phase = "submitting";
        active.child.stdin.end(`${code.trim()}\n`);
      }
      return view(active);
    },
  };
}
