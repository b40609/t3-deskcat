import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { discoverAccounts } from "./discovery.mjs";

test("secondary T3 Codex instance without auth.json is excluded without shadowing primary, and appears once signed in", () => {
  const dir = mkdtempSync(join(tmpdir(), "dc-codex-anne-"));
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

    const env = { T3CODE_HOME: t3Home, CODEX_HOME: primaryCodex };
    const before = discoverAccounts([], { home: dir, env, includeAgy: false });
    assert.deepEqual(
      before.map((a) => [a.id, a.name]),
      [["codex:codex", "Kai"]],
    );

    // Once Anne signs in with her own auth.json, she appears alongside Kai without colliding.
    writeFileSync(join(anneCodex, "auth.json"), JSON.stringify({ tokens: { access_token: "tok-anne" } }));
    const after = discoverAccounts([], { home: dir, env, includeAgy: false });
    const anne = after.find((a) => a.id === "codex:codex_anne");
    const kai = after.find((a) => a.id === "codex:codex");
    assert.ok(kai, "primary Codex account should remain discovered");
    assert.ok(anne, "secondary Codex account should appear once authenticated");
    assert.equal(anne.name, "Anne");
    assert.equal(anne.filePath, join(anneCodex, "auth.json"));
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  }
});
