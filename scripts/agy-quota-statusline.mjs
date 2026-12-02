// Google Antigravity statusLine.command hook. It only receives official CLI session state.
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { observationPath, statusLineObservation } from "../server/agy-observation.mjs";

// Explicit account binding avoids assigning one Google account's quota to another profile.
const [accountId = process.env.DESKCAT_AGY_OBSERVATION_ID ?? "", expectedEmail = process.env.DESKCAT_AGY_OBSERVATION_EMAIL ?? "",
  configDir = process.env.DESKCAT_AGY_OBSERVATION_DIR ?? join(process.env.APPDATA ?? join(homedir(), ".config"), "t3-deskcat")] = process.argv.slice(2);
const isolatedSession = process.env.DESKCAT_AGY_OBSERVATION_ID === accountId && Boolean(process.env.DESKCAT_AGY_OBSERVATION_DIR);
const path = expectedEmail.includes("@") || isolatedSession ? observationPath(configDir, accountId) : null;

function matchesBinding(path, email, expected) {
  const normalized = email.trim().toLowerCase();
  if (expected && normalized !== expected.trim().toLowerCase()) return false;
  const digest = createHash("sha256").update(normalized).digest("hex");
  const binding = path.replace(/\.json$/, ".binding.json");
  try {
    writeFileSync(binding, JSON.stringify({ sha256: digest }), { encoding: "utf8", mode: 0o600, flag: "wx" });
    return true;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    return JSON.parse(readFileSync(binding, "utf8")).sha256 === digest;
  }
}

if (path) {
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 1024 * 1024) break;
    chunks.push(chunk);
  }
  if (size <= 1024 * 1024) {
    try {
      const payload = JSON.parse(Buffer.concat(chunks));
      const email = payload?.email;
      const observation = typeof email === "string" && email.includes("@") ? statusLineObservation(payload, email) : null;
      if (observation) {
        mkdirSync(dirname(path), { recursive: true });
        if (!matchesBinding(path, email, expectedEmail)) {
          process.stdout.write("連結的 Google 帳號不符，已保留原有額度。\n");
          process.exit(0);
        }
        let previous = null;
        try { previous = JSON.parse(readFileSync(path, "utf8"))?.usageLimits; } catch {}
        const current = observation.usageLimits.incomplete && previous?.windows?.length
          ? { ...previous, incomplete: true }
          : observation.usageLimits;
        const withinMinute = previous && Date.parse(current.checkedAt) - Date.parse(previous.checkedAt) < 60_000;
        if (!withinMinute || previous.incomplete !== current.incomplete ||
            JSON.stringify(previous.windows) !== JSON.stringify(current.windows)) {
          const temporary = `${path}.${randomUUID()}.tmp`;
          try {
            writeFileSync(temporary, JSON.stringify({ usageLimits: current }), { encoding: "utf8", mode: 0o600 });
            renameSync(temporary, path);
          } finally {
            try { unlinkSync(temporary); } catch {}
          }
        }
      }
    } catch {
      // A temporarily unavailable or unexpected payload leaves the previous snapshot intact.
    }
  }
}
