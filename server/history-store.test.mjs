import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { HistoryStore, QUARANTINE_TTL_SECS } from "./history-store.mjs";
import { writeFileAtomicSync } from "./atomic-write.mjs";

function makeTempDir(prefix = "deskcat-hist-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

function writeJson(p, obj) {
  writeFileAtomicSync(p, JSON.stringify(obj));
}

test("設定短暫失讀／登出會將歷史隔離於 quarantined，跨重啟保留且同身分回來合併復原", () => {
  const dir = makeTempDir();
  const path = join(dir, "history.json");
  const t0 = 1_700_000_000;
  try {
    const h1 = new HistoryStore({ path, write: writeJson });
    h1.reconcileAccounts(new Map([["ag:a", "antigravity:path:aaa"]]), t0);
    h1.record("ag:a", t0, 80);
    h1.record("ag:a|5h", t0, 75);
    h1.save();

    // 設定短暫讀不到 -> live 集合為空，樣本移出 samples 進入 quarantined。
    const h2 = new HistoryStore({ path, write: writeJson });
    h2.reconcileAccounts(new Map(), t0 + 100);
    assert.equal("ag:a" in h2.samples, false);
    assert.equal("ag:a|5h" in h2.samples, false);
    assert.equal(h2.quarantined["ag:a"].quarantinedAt, t0 + 100);
    assert.equal(h2.quarantined["ag:a"].canonicalId, "antigravity:path:aaa");
    h2.save();

    // 重啟後仍維持隔離，未暴露在 samples。
    const disk = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(disk.samples, {});
    assert.equal(disk.identities, undefined);
    assert.equal(disk.quarantined["ag:a"].quarantinedAt, t0 + 100);

    const h3 = new HistoryStore({ path, write: writeJson });
    assert.deepEqual(h3.samples, {});
    assert.deepEqual(h3.quarantined["ag:a"].samples["ag:a"], [[t0, 80]]);

    // 同一身分有效回來並合併新樣本（跨 bucket 保留兩筆；同 bucket 新值覆蓋）。
    h3.record("ag:a", t0 + 600, 55);
    h3.record("ag:a|5h", t0 + 120, 68);
    h3.reconcileAccounts(new Map([["ag:a", "antigravity:path:aaa"]]), t0 + 600);
    assert.equal("ag:a" in h3.quarantined, false);
    assert.deepEqual(h3.samples["ag:a"], [
      [t0, 80],
      [t0 + 600, 55],
    ]);
    assert.deepEqual(h3.samples["ag:a|5h"], [[t0, 68]]);
    h3.save();

    const disk2 = JSON.parse(readFileSync(path, "utf8"));
    assert.equal(disk2.quarantined, undefined);
    assert.equal(disk2.identities["ag:a"], "antigravity:path:aaa");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("不同 canonicalId 以相同 accountId 回來或熱切換時，拒絕復原並清除舊歷史", () => {
  const dir = makeTempDir();
  const path = join(dir, "history.json");
  const t0 = 1_700_000_000;
  try {
    const h = new HistoryStore({ path, write: writeJson });
    h.reconcileAccounts(new Map([["claude:kai", "claude:path:old"]]), t0);
    h.record("claude:kai", t0, 90);
    h.reconcileAccounts(new Map(), t0 + 60);
    assert.ok(h.quarantined["claude:kai"]);

    // 呼叫端未提供 canonicalId 時，無法確認與已知舊身分相同 -> 不復原。
    h.reconcileAccounts(new Map([["claude:kai", null]]), t0 + 80);
    assert.equal("claude:kai" in h.samples, false);
    assert.equal("claude:kai" in h.quarantined, false);

    // 重新記錄並隔離後，以不同 canonicalId 回來 -> 拒絕復原並更新 identities。
    h.reconcileAccounts(new Map([["claude:kai", "claude:path:old"]]), t0 + 100);
    h.record("claude:kai", t0 + 100, 85);
    h.reconcileAccounts(new Map(), t0 + 120);
    h.reconcileAccounts(new Map([["claude:kai", "claude:path:new"]]), t0 + 180);
    assert.equal("claude:kai" in h.samples, false);
    assert.equal("claude:kai" in h.quarantined, false);
    assert.equal(h.identities["claude:kai"], "claude:path:new");

    // 熱切換（未離線）也清掉舊身分的樣本。
    h.record("claude:kai", t0 + 180, 40);
    h.reconcileAccounts(new Map([["claude:kai", "claude:path:third"]]), t0 + 240);
    assert.equal("claude:kai" in h.samples, false);
    assert.equal(h.identities["claude:kai"], "claude:path:third");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("24h TTL：重複離線不延長 quarantinedAt，邊界內保留、逾時永久清除，異常未來時間會夾回", () => {
  const dir = makeTempDir();
  const path = join(dir, "history.json");
  const t0 = 1_700_000_000;
  try {
    const h = new HistoryStore({ path, write: writeJson });
    h.reconcileAccounts(new Map([["ag:a", "antigravity:path:aaa"]]), t0);
    const qAt = t0 + 10;
    h.record("ag:a", qAt, 80);
    h.reconcileAccounts(new Map(), qAt);
    assert.equal(h.quarantined["ag:a"].quarantinedAt, qAt);

    // 多次離線刷新不可延長 quarantinedAt，也不應設 dirty 重寫磁碟。
    h.save();
    const changed = h.reconcileAccounts(new Map(), qAt + 3600);
    assert.equal(changed, false);
    assert.equal(h.quarantined["ag:a"].quarantinedAt, qAt);

    // 恰好滿 24h 保留。
    h.reconcileAccounts(new Map(), qAt + QUARANTINE_TTL_SECS);
    assert.ok(h.quarantined["ag:a"]);

    // 超過 24h + 1 秒永久清除，之後同身分回來亦不復原。
    h.reconcileAccounts(new Map(), qAt + QUARANTINE_TTL_SECS + 1);
    assert.equal("ag:a" in h.quarantined, false);
    h.reconcileAccounts(new Map([["ag:a", "antigravity:path:aaa"]]), qAt + QUARANTINE_TTL_SECS + 2);
    assert.equal("ag:a" in h.samples, false);

    // 異常未來 quarantinedAt 會被夾回 now，避免永不過期。
    h.quarantined["ag:b"] = {
      quarantinedAt: t0 + 9_999_999,
      canonicalId: "antigravity:path:bbb",
      samples: { "ag:b": [[t0, 60]] },
    };
    h.reconcileAccounts(new Map(), t0 + 50);
    assert.equal(h.quarantined["ag:b"].quarantinedAt, t0 + 50);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("相容舊版 history.json（無 quarantined/identities）並清洗損毀項目", () => {
  const dir = makeTempDir();
  const path = join(dir, "history.json");
  const t0 = 1_700_000_000;
  try {
    writeFileSync(
      path,
      JSON.stringify({
        samples: {
          "claude:kai": [[t0, 50], ["bad", 10]],
          "empty:acc": [],
        },
        quarantined: {
          "broken:neg": { quarantinedAt: -1, samples: { "broken:neg": [[t0, 10]] } },
          "broken:empty": { quarantinedAt: t0, samples: {} },
        },
      }),
    );
    const h = new HistoryStore({ path, write: writeJson });
    assert.deepEqual(h.samples, { "claude:kai": [[t0, 50]] });
    assert.deepEqual(h.quarantined, {});

    // 舊檔未記錄過 canonicalId 時，首啟離線後同 accountId 有效回來可復原並補記 canonicalId。
    h.reconcileAccounts(new Map(), t0 + 30);
    assert.equal(h.quarantined["claude:kai"].canonicalId, undefined);
    h.reconcileAccounts(new Map([["claude:kai", "claude:path:k1"]]), t0 + 60);
    assert.deepEqual(h.samples["claude:kai"], [[t0, 50]]);
    assert.equal(h.identities["claude:kai"], "claude:path:k1");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
