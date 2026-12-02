#!/usr/bin/env node
// Manage the auto-relay executor chain in %APPDATA%\t3-deskcat\auto-relay.json.
// Webhook URLs carry their hook's secret: they are read from stdin and never printed.
//
//   node scripts/relay-executors.mjs list
//   node scripts/relay-executors.mjs add <id> <label> [--first] [--thread <threadId>]   (webhook URL on stdin)
//   node scripts/relay-executors.mjs thread <id> <threadId>          (the executor's own T3 thread)
//   node scripts/relay-executors.mjs remove <id>
//   node scripts/relay-executors.mjs migrate <id> <label>           (move legacy webhookUrl into the chain)
//   node scripts/relay-executors.mjs order <id> [<id> ...]           (put these first, in this order)
//
// DeskCat hands an event on to the next executor only once the current executor's own thread is
// idle, so every executor in a chain needs its thread id.
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { isAllowedWebhookUrl } from "../server/auto-relay.mjs";

const configDir = process.env.DESKCAT_CONFIG_DIR
  || join(process.env.APPDATA || join(homedir(), "AppData", "Roaming"), "t3-deskcat");
const configPath = join(configDir, "auto-relay.json");

function load() {
  if (!existsSync(configPath)) throw new Error(`missing ${configPath}`);
  return JSON.parse(readFileSync(configPath, "utf8").replace(/^﻿/, ""));
}

function save(cfg) {
  const tmp = `${configPath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  renameSync(tmp, configPath);
}

function describe(cfg) {
  const list = Array.isArray(cfg.executors) ? cfg.executors : [];
  const rows = list.map((ex, i) => {
    let host = "?";
    try { host = new URL(ex.webhookUrl).host; } catch { /* invalid */ }
    const thread = ex.threadId ? "thread set" : "NO THREAD (never handed on)";
    return `${i + 1}. ${ex.id} | ${ex.label || ""} | ${host} | ${isAllowedWebhookUrl(ex.webhookUrl) ? "ok" : "INVALID"} | ${thread}`;
  });
  if (typeof cfg.webhookUrl === "string") rows.push(`legacy webhookUrl present (${isAllowedWebhookUrl(cfg.webhookUrl) ? "ok" : "INVALID"})`);
  return rows.length ? rows.join("\n") : "(no executors)";
}

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

/**
 * Read, change and write the config in one go, right after any waiting is over: the panel may
 * flip the switch at any time, and a copy read earlier would write the old switch back.
 */
function update(change) {
  const cfg = load();
  cfg.executors = Array.isArray(cfg.executors) ? cfg.executors : [];
  change(cfg);
  save(cfg);
  return cfg;
}

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "list") {
  console.log(describe(load()));
} else if (cmd === "add") {
  const [id, label, ...flags] = rest;
  if (!id || !label) throw new Error("usage: add <id> <label> [--first] [--thread <threadId>]  (URL on stdin)");
  const ti = flags.indexOf("--thread");
  const threadId = ti >= 0 ? flags[ti + 1] : undefined;
  if (ti >= 0 && !threadId) throw new Error("--thread needs a thread id");
  const url = await readStdin();
  if (!isAllowedWebhookUrl(url)) throw new Error("stdin is not an allowed T3 webhook URL");
  const cfg = update((c) => {
    c.executors = c.executors.filter((ex) => ex.id !== id && ex.webhookUrl !== url);
    const entry = { id, label, webhookUrl: url, ...(threadId ? { threadId } : {}) };
    if (flags.includes("--first")) c.executors.unshift(entry); else c.executors.push(entry);
  });
  console.log(describe(cfg));
} else if (cmd === "thread") {
  const [id, threadId] = rest;
  if (!id || !threadId) throw new Error("usage: thread <id> <threadId>");
  const cfg = update((c) => {
    const ex = c.executors.find((e) => e.id === id);
    if (!ex) throw new Error(`no executor ${id}`);
    ex.threadId = threadId;
  });
  console.log(describe(cfg));
} else if (cmd === "remove") {
  const [id] = rest;
  console.log(describe(update((c) => { c.executors = c.executors.filter((ex) => ex.id !== id); })));
} else if (cmd === "migrate") {
  const [id, label] = rest;
  if (!id || !label) throw new Error("usage: migrate <id> <label>");
  console.log(describe(update((c) => {
    if (typeof c.webhookUrl === "string" && isAllowedWebhookUrl(c.webhookUrl)) {
      if (!c.executors.some((ex) => ex.webhookUrl === c.webhookUrl)) {
        c.executors.push({ id, label, webhookUrl: c.webhookUrl });
      }
      delete c.webhookUrl;
    }
  })));
} else if (cmd === "order") {
  console.log(describe(update((c) => {
    const first = rest.map((id) => c.executors.find((ex) => ex.id === id)).filter(Boolean);
    c.executors = [...first, ...c.executors.filter((ex) => !rest.includes(ex.id))];
  })));
} else {
  console.log("commands: list | add <id> <label> [--first] [--thread <threadId>] | thread <id> <threadId> | remove <id> | migrate <id> <label> | order <id>...");
  process.exitCode = cmd ? 1 : 0;
}
