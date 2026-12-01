import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fetchCodexQuota } from "./providers.mjs";
import { discoverAccounts } from "./discovery.mjs";

test("secondary T3 Codex instance with custom homePath but missing auth.json is still discovered as unauthenticated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-codex-anne-"));
  const prevT3 = process.env.T3CODE_HOME;
  const prevCodex = process.env.CODEX_HOME;
  try {
    // Primary ~/.codex signed in + secondary ~/.codex-anne exists without auth.json
    const primaryCodex = join(dir, ".codex");
    const anneCodex = join(dir, ".codex-anne");
    const t3Home = join(dir, ".t3");
    mkdirSync(primaryCodex, { recursive: true });
    mkdirSync(anneCodex, { recursive: true });
    mkdirSync(join(t3Home, "userdata"), { recursive: true });
    writeFileSync(join(primaryCodex, "auth.json"), JSON.stringify({ tokens: { access_token: "tok" } }));
    writeFileSync(
      join(t3Home, "userdata", "settings.json"),
      JSON.stringify({
        providerInstances: {
          codex: { driver: "codex", displayName: "Kai", enabled: true, config: {} },
          codex_anne: {
            driver: "codex",
            displayName: "Anne",
            enabled: true,
            config: { homePath: anneCodex },
          },
        },
      }),
    );

    process.env.T3CODE_HOME = t3Home;
    process.env.CODEX_HOME = primaryCodex;
    const found = discoverAccounts([], { includeAgy: false });
    const anne = found.find((a) => a.id === "codex:codex_anne");
    const kai = found.find((a) => a.id === "codex:codex");
    assert.ok(kai, "primary Codex account should be discovered");
    assert.ok(anne, "secondary Codex account with existing homePath should not collide with primary");
    assert.equal(anne.name, "Anne");
    assert.equal(anne.filePath, join(anneCodex, "auth.json"));

    const res = await fetchCodexQuota(anne);
    assert.equal(res.networkHit, false);
    assert.equal(res.quota.status, "expired");
    assert.equal(res.quota.error, "尚未登入 Codex / ChatGPT");
  } finally {
    if (prevT3 === undefined) delete process.env.T3CODE_HOME;
    else process.env.T3CODE_HOME = prevT3;
    if (prevCodex === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodex;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});
