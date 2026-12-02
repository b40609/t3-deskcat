#!/usr/bin/env node
// Manage the auto-relay executor chain in %APPDATA%\t3-deskcat\auto-relay.json.
// Webhook URLs carry their hook's secret: they are read from stdin and never printed.
//
//   node scripts/relay-executors.mjs list
//   node scripts/relay-executors.mjs add <id> <label> [--first]   (webhook URL on stdin)
//   node scripts/relay-executors.mjs remove <id>
//   node scripts/relay-executors.mjs migrate <id> <label>           (move legacy webhookUrl into the chain)
//   node scripts/relay-executors.mjs order <id> [<id> ...]           (put these first, in this order)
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
    return `${i + 1}. ${ex.id} | ${ex.label || ""} | ${host} | ${isAllowedWebhookUrl(ex.webhookUrl) ? "ok" : "INVALID"}`;
  });
  if (typeof cfg.webhookUrl === "string") rows.push(`legacy webhookUrl present (${isAllowedWebhookUrl(cfg.webhookUrl) ? "ok" : "INVALID"})`);
  return rows.length ? rows.join("\n") : "(no executors)";
}

async function readStdin() {
  let s = "";
  for await (const chunk of process.stdin) s += chunk;
  return s.trim();
}

const [cmd, ...rest] = process.argv.slice(2);
const cfg = load();
cfg.executors = Array.isArray(cfg.executors) ? cfg.executors : [];

if (cmd === "list") {
  console.log(describe(cfg));
} else if (cmd === "add") {
  const [id, label, flag] = rest;
  if (!id || !label) throw new Error("usage: add <id> <label> [--first]  (URL on stdin)");
  const url = await readStdin();
  if (!isAllowedWebhookUrl(url)) throw new Error("stdin is not an allowed T3 webhook URL");
  cfg.executors = cfg.executors.filter((ex) => ex.id !== id && ex.webhookUrl !== url);
  const entry = { id, label, webhookUrl: url };
  if (flag === "--first") cfg.executors.unshift(entry); else cfg.executors.push(entry);
  save(cfg);
  console.log(describe(cfg));
} else if (cmd === "remove") {
  const [id] = rest;
  cfg.executors = cfg.executors.filter((ex) => ex.id !== id);
  save(cfg);
  console.log(describe(cfg));
} else if (cmd === "migrate") {
  const [id, label] = rest;
  if (!id || !label) throw new Error("usage: migrate <id> <label>");
  if (typeof cfg.webhookUrl === "string" && isAllowedWebhookUrl(cfg.webhookUrl)) {
    if (!cfg.executors.some((ex) => ex.webhookUrl === cfg.webhookUrl)) {
      cfg.executors.push({ id, label, webhookUrl: cfg.webhookUrl });
    }
    delete cfg.webhookUrl;
    save(cfg);
  }
  console.log(describe(cfg));
} else if (cmd === "order") {
  const first = rest.map((id) => cfg.executors.find((ex) => ex.id === id)).filter(Boolean);
  cfg.executors = [...first, ...cfg.executors.filter((ex) => !rest.includes(ex.id))];
  save(cfg);
  console.log(describe(cfg));
} else {
  console.log("commands: list | add <id> <label> [--first] | remove <id> | migrate <id> <label> | order <id>...");
  process.exitCode = cmd ? 1 : 0;
}
