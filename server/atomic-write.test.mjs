// P2-4: settings / cache writes must never share a temp path, must retry transient Windows locks a
// bounded number of times, and must surface the final failure (the caller then answers 503/500
// instead of a fake 200) while leaving the previous file and no stray temp files behind.
import assert from "node:assert/strict";
import * as realFs from "node:fs";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import fc from "fast-check";

import {
  commitTmpSync,
  DEFAULT_RETRY_DELAYS_MS,
  isTransientFsError,
  uniqueTmpPath,
  withFileLock,
  writeFileAtomic,
  writeFileAtomicSync,
} from "./atomic-write.mjs";

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "deskcat-atomic-"));
  const file = join(dir, "settings.json");
  writeFileSync(file, '{"v":"old"}');
  return { dir, file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

/** Real fs whose renameSync fails with `code` for the first `failures` calls. */
function flakyFs(code, failures) {
  const calls = { rename: 0, tmpPaths: [] };
  const fs = {
    ...realFs,
    openSync(path, flags) {
      calls.tmpPaths.push(path);
      return realFs.openSync(path, flags);
    },
    renameSync(from, to) {
      calls.rename += 1;
      if (calls.rename <= failures) throw Object.assign(new Error(`${code}: simulated lock`), { code });
      return realFs.renameSync(from, to);
    },
  };
  return { fs, calls };
}

const noSleep = async () => {};
const strays = (dir) => readdirSync(dir).filter((f) => f.endsWith(".tmp"));

test("temp paths are unique per write (pid + random suffix), never the shared `<file>.tmp`", () => {
  const seen = new Set();
  for (let i = 0; i < 200; i += 1) {
    const p = uniqueTmpPath("C:/x/settings.json");
    assert.match(p, new RegExp(`^C:/x/settings\\.json\\.${process.pid}\\.[0-9a-f]{12}\\.tmp$`));
    seen.add(p);
  }
  assert.equal(seen.size, 200);
});

test("transient codes are exactly the Windows lock family", () => {
  for (const code of ["EPERM", "EBUSY", "EACCES", "EAGAIN"]) assert.equal(isTransientFsError({ code }), true, code);
  for (const code of ["ENOSPC", "ENOENT", "EROFS", undefined]) assert.equal(isTransientFsError({ code }), false, String(code));
  assert.equal(isTransientFsError(null), false);
});

test("EPERM/EBUSY on rename is retried and then succeeds; content lands, no temp left", async () => {
  for (const code of ["EPERM", "EBUSY"]) {
    const { dir, file, cleanup } = sandbox();
    try {
      const { fs, calls } = flakyFs(code, 3);
      const slept = [];
      const out = await writeFileAtomic(file, '{"v":"new"}', { fs, sleep: async (ms) => slept.push(ms) });
      assert.equal(out.attempts, 4);
      assert.deepEqual(slept, DEFAULT_RETRY_DELAYS_MS.slice(0, 3));
      assert.equal(readFileSync(file, "utf8"), '{"v":"new"}');
      assert.equal(new Set(calls.tmpPaths).size, 1, "one temp file per write, rewritten on retry");
      assert.deepEqual(strays(dir), []);
    } finally {
      cleanup();
    }
  }
});

test("a lock that outlasts the retry budget throws (with attempts), keeps the old file and cleans the temp", async () => {
  const { dir, file, cleanup } = sandbox();
  try {
    const { fs, calls } = flakyFs("EPERM", 1000);
    await assert.rejects(
      writeFileAtomic(file, '{"v":"new"}', { fs, sleep: noSleep }),
      (e) => e.code === "EPERM" && e.attempts === DEFAULT_RETRY_DELAYS_MS.length + 1,
    );
    assert.equal(calls.rename, DEFAULT_RETRY_DELAYS_MS.length + 1, "bounded: no infinite retry");
    assert.equal(readFileSync(file, "utf8"), '{"v":"old"}');
    assert.deepEqual(strays(dir), []);
  } finally {
    cleanup();
  }
});

test("non-transient errors fail immediately without retry", async () => {
  const { dir, file, cleanup } = sandbox();
  try {
    const { fs, calls } = flakyFs("ENOSPC", 1);
    let slept = 0;
    await assert.rejects(
      writeFileAtomic(file, "x", { fs, sleep: async () => { slept += 1; } }),
      (e) => e.code === "ENOSPC" && e.attempts === 1,
    );
    assert.equal(calls.rename, 1);
    assert.equal(slept, 0);
    assert.equal(readFileSync(file, "utf8"), '{"v":"old"}');
    assert.deepEqual(strays(dir), []);
  } finally {
    cleanup();
  }
});

test("concurrent async writers never collide on a temp file and the last rename wins whole", async () => {
  const { dir, file, cleanup } = sandbox();
  try {
    const bodies = Array.from({ length: 20 }, (_, i) => JSON.stringify({ v: i, pad: "x".repeat(4000) }));
    await Promise.all(bodies.map((b) => writeFileAtomic(file, b)));
    const final = readFileSync(file, "utf8");
    assert.ok(bodies.includes(final), "file holds exactly one writer's full payload");
    assert.deepEqual(strays(dir), []);
  } finally {
    cleanup();
  }
});

test("sync variant: short bounded retry, then throws and cleans up", () => {
  const { dir, file, cleanup } = sandbox();
  try {
    const ok = flakyFs("EBUSY", 1);
    const slept = [];
    assert.equal(writeFileAtomicSync(file, "A", { fs: ok.fs, sleep: (ms) => slept.push(ms) }).attempts, 2);
    assert.deepEqual(slept, [15]);
    assert.equal(readFileSync(file, "utf8"), "A");

    const bad = flakyFs("EACCES", 1000);
    assert.throws(() => writeFileAtomicSync(file, "B", { fs: bad.fs, sleep: () => {} }), (e) => e.code === "EACCES" && e.attempts === 3);
    assert.equal(readFileSync(file, "utf8"), "A");
    assert.deepEqual(strays(dir), []);
  } finally {
    cleanup();
  }
});

test("beforeRename hook can abort and trigger retry (cleaning up temp on failure)", async () => {
  const { dir, file, cleanup } = sandbox();
  try {
    let checks = 0;
    const out = await writeFileAtomic(file, '{"v":"merged"}', {
      sleep: noSleep,
      beforeRename() {
        checks += 1;
        if (checks === 1) throw Object.assign(new Error("stale"), { code: "EAGAIN" });
      },
    });
    assert.equal(checks, 2);
    assert.equal(out.attempts, 2);
    assert.equal(readFileSync(file, "utf8"), '{"v":"merged"}');
    assert.deepEqual(strays(dir), []);

    // With delays: [] (single-attempt mode used by updateSettingsAtomically), beforeRename throws immediately and cleans up.
    await assert.rejects(
      writeFileAtomic(file, '{"v":"never"}', {
        delays: [],
        beforeRename() {
          throw Object.assign(new Error("concurrent edit"), { code: "EAGAIN" });
        },
      }),
      (e) => e.code === "EAGAIN" && e.attempts === 1,
    );
    assert.equal(readFileSync(file, "utf8"), '{"v":"merged"}');
    assert.deepEqual(strays(dir), []);
  } finally {
    cleanup();
  }
});

test("withFileLock serializes cross-process writers, reclaims stale locks, and fails EBUSY on timeout", async () => {
  const { dir, file, cleanup } = sandbox();
  const lockPath = `${file}.lock`;
  try {
    // Active lock held by another writer -> concurrent caller waits and proceeds after release.
    const order = [];
    let releaseFirst;
    const firstDone = withFileLock(lockPath, async () => {
      order.push("first-in");
      await new Promise((r) => { releaseFirst = r; });
      order.push("first-out");
    });
    const secondDone = withFileLock(
      lockPath,
      async () => {
        order.push("second-in");
      },
      { delays: [15, 30, 60] },
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.deepEqual(order, ["first-in"], "second writer must wait while lockfile exists");
    releaseFirst();
    await Promise.all([firstDone, secondDone]);
    assert.deepEqual(order, ["first-in", "first-out", "second-in"]);
    assert.equal(readdirSync(dir).includes("settings.json.lock"), false, "lockfile cleaned up");

    // Lock held past retry budget throws EBUSY without deleting the active holder's lockfile.
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, ts: Date.now() }));
    await assert.rejects(
      withFileLock(lockPath, async () => {}, { delays: [5, 5], staleMs: 60_000 }),
      (e) => e.code === "EBUSY" && e.attempts === 3,
    );
    assert.equal(readdirSync(dir).includes("settings.json.lock"), true);

    // Stale lockfile (older than staleMs) is reclaimed automatically.
    let ran = false;
    await withFileLock(lockPath, async () => { ran = true; }, { delays: [5], staleMs: 0 });
    assert.equal(ran, true);
    assert.equal(readdirSync(dir).includes("settings.json.lock"), false);
    assert.equal(readdirSync(dir).includes("settings.json.lock.reclaim"), false);
  } finally {
    cleanup();
  }
});

test("R3-3: two concurrent stale-lock reclaimers never enter the critical section simultaneously", async () => {
  const { DEFAULT_STALE_LOCK_MS } = await import("./atomic-write.mjs");
  const now = () => DEFAULT_STALE_LOCK_MS + 1;
  const lock = "mock/settings.json.lock";
  const files = new Map([[lock, { owner: "crashed", mtimeMs: 0 }]]);
  let bPromise;
  let releaseB;
  let inside = 0;
  let highWater = 0;
  let preempted = false;
  const busy = () => Object.assign(new Error("exists"), { code: "EEXIST" });
  const noent = () => Object.assign(new Error("missing"), { code: "ENOENT" });

  function fsFor(owner) {
    return {
      mkdirSync() {},
      closeSync() {},
      writeSync() {},
      openSync(path, flags) {
        assert.equal(flags, "wx");
        if (files.has(path)) throw busy();
        files.set(path, { owner, mtimeMs: now() });
        return 0;
      },
      statSync(path) {
        if (!files.has(path)) throw noent();
        const entry = files.get(path);
        // Preempt A right after its initial stale check so B runs reclaim + acquires fresh lock.
        if (owner === "A" && path === lock && entry.owner === "crashed" && !preempted) {
          preempted = true;
          bPromise = withFileLock(
            lock,
            async () => {
              highWater = Math.max(highWater, ++inside);
              await new Promise((resolve) => { releaseB = resolve; });
              --inside;
            },
            { fs: fsFor("B"), now, delays: [1, 1], sleep: async () => {} },
          );
        }
        return { mtimeMs: entry.mtimeMs };
      },
      unlinkSync(path) {
        files.delete(path);
      },
    };
  }

  const aPromise = withFileLock(
    lock,
    async () => {
      highWater = Math.max(highWater, ++inside);
      --inside;
    },
    {
      fs: fsFor("A"),
      now,
      delays: [1, 1, 1],
      sleep: async () => {
        if (releaseB) {
          const r = releaseB;
          releaseB = null;
          r();
          await bPromise;
        }
      },
    },
  );
  await Promise.all([aPromise, bPromise]);
  assert.equal(highWater, 1, "at most one writer may hold the lock at any time");
  assert.equal(files.size, 0, "both lock and reclaim lock cleaned up");
});

test("index.mjs persists settings through cross-process lock + read-merge-write atomic retries", () => {
  const src = readFileSync(new URL("./index.mjs", import.meta.url), "utf8");
  const at = src.indexOf("async function updateSettingsAtomically(");
  assert.ok(at > 0, "updateSettingsAtomically exists");
  const body = src.slice(at, src.indexOf("\n}\n", at));
  const lock = body.indexOf("withFileLock(SETTINGS_LOCK_PATH");
  const read = body.indexOf("readSettingsForWrite()");
  const write = body.indexOf("await writeFileAtomic(");
  const adopt = body.indexOf("state.settings = ");
  assert.ok(lock > 0 && read > lock && write > read && adopt > write, "locks cross-process, re-reads disk, writes atomically, then adopts state.settings");
  assert.ok(body.includes("beforeRename:"), "verifies disk did not change before rename");
  assert.ok(body.includes("code: locked ? 503 : 500"), "locked file -> 503, other failures -> 500");
  // No path may still write settings.json through the old shared `.tmp` helper.
  assert.doesNotMatch(src, /`\$\{[a-zA-Z]+\}\.tmp`/);
  for (const cmd of ["update_settings", "set_panel_pinned", "clear_custom_images"]) {
    const c = src.indexOf(`cmd === "${cmd}"`);
    assert.ok(c > 0, `${cmd} wired`);
    assert.match(src.slice(c, c + 1600), /updateSettingsAtomically\(/, `${cmd} runs serialized read-merge-write`);
  }
});

// 自動接力掃描曾因防毒掃描讓一次 rename 回 EPERM 而整輪中斷（auto-relay-hardening 的 260 筆測試偶發只送出 99～236 筆）。
// 自己寫暫存檔再改名的六處（auto-relay、dispositions、usage、agy-activity-refresh、agy-observation、antigravity-cli）
// 現在都走 commitTmpSync。
test("屬性：commitTmpSync 在重試額度內的暫時鎖定一定成功；超過額度或非暫時錯誤就丟出，舊檔原封不動、暫存檔不留", () => {
  const delays = [1, 2, 3];
  const transient = fc.constantFrom("EPERM", "EBUSY", "EACCES", "EAGAIN");
  const fatal = fc.constantFrom("ENOSPC", "EROFS", "EINVAL");
  fc.assert(
    fc.property(fc.array(transient, { maxLength: 6 }), fc.option(fatal, { nil: null }), (locks, fatalCode) => {
      const box = sandbox();
      try {
        const tmp = `${box.file}.test.tmp`;
        writeFileSync(tmp, '{"v":"new"}');
        // 先依序丟 locks 裡的暫時錯誤；之後若有 fatalCode 就丟它，否則真的改名
        const errors = fatalCode ? [...locks, fatalCode] : [...locks];
        let calls = 0;
        const slept = [];
        const rename = (a, b) => {
          calls += 1;
          const code = errors[calls - 1];
          if (code) throw Object.assign(new Error(`${code}: simulated`), { code });
          return realFs.renameSync(a, b);
        };
        const budget = delays.length + 1; // 最多嘗試幾次
        const fatalReached = fatalCode != null && locks.length < budget;
        const shouldSucceed = !fatalReached && locks.length < budget;
        let thrown = null;
        let result = null;
        try {
          result = commitTmpSync(tmp, box.file, { delays, rename, sleep: (ms) => slept.push(ms) });
        } catch (err) {
          thrown = err;
        }
        if (shouldSucceed) {
          assert.equal(thrown, null);
          assert.equal(result.attempts, locks.length + 1);
          assert.equal(readFileSync(box.file, "utf8"), '{"v":"new"}');
        } else {
          assert.ok(thrown, "應該丟出錯誤");
          const expectedAttempts = fatalReached ? locks.length + 1 : budget;
          assert.equal(thrown.attempts, expectedAttempts);
          assert.equal(thrown.code, fatalReached ? fatalCode : locks[budget - 1]);
          assert.equal(readFileSync(box.file, "utf8"), '{"v":"old"}');
        }
        // 每次重試前都照額度等，而且不會多等
        assert.deepEqual(slept, delays.slice(0, Math.min(locks.length, delays.length)));
        assert.deepEqual(strays(box.dir), []);
      } finally {
        box.cleanup();
      }
    }),
    { numRuns: 150 },
  );
});
