// Crash-safe JSON/text file replacement for Windows, where antivirus scanners and other readers
// briefly hold files open (EPERM / EBUSY / EACCES on rename).
//
// - Every write uses its own temp file (`<file>.<pid>.<random>.tmp`), so two writers never share
//   (and clobber) one temp path.
// - The temp file is fsync'd before the rename, so a successful return means the bytes are on disk.
// - Transient lock errors are retried a bounded number of times; the final failure is thrown
//   (callers decide whether that is fatal) and the temp file is always cleaned up.

import { randomBytes } from "node:crypto";
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";

export const TRANSIENT_FS_CODES = Object.freeze(new Set(["EPERM", "EBUSY", "EACCES", "EAGAIN"]));
/** ~1.3 s worst case before giving up (AV scans normally release within a few hundred ms). */
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([20, 40, 80, 160, 320, 640]);
/** Lockfiles older than this are treated as stale (left behind by a crashed writer). */
export const DEFAULT_STALE_LOCK_MS = 10_000;

const realFs = { closeSync, fsyncSync, mkdirSync, openSync, renameSync, statSync, unlinkSync, writeSync };

export function isTransientFsError(err) {
  return Boolean(err && TRANSIENT_FS_CODES.has(err.code));
}

export function uniqueTmpPath(filePath) {
  return `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
}

function writeDurable(fs, path, text) {
  const fd = fs.openSync(path, "w");
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

const sleepAsync = (ms) => new Promise((r) => setTimeout(r, ms));

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

function cleanup(fs, tmp) {
  try {
    fs.unlinkSync(tmp);
  } catch {}
}

/**
 * Atomically replaces `filePath` with `text`, retrying transient Windows lock errors.
 * Resolves only after the new content is durably renamed into place; rejects with the last
 * error otherwise (`err.attempts` = tries made). The previous file content is left untouched.
 */
export async function writeFileAtomic(
  filePath,
  text,
  { delays = DEFAULT_RETRY_DELAYS_MS, fs = realFs, sleep = sleepAsync, beforeRename = null } = {},
) {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = uniqueTmpPath(filePath);
  let attempts = 0;
  try {
    for (;;) {
      attempts += 1;
      try {
        writeDurable(fs, tmp, text);
        if (beforeRename) beforeRename();
        fs.renameSync(tmp, filePath);
        return { attempts };
      } catch (err) {
        if (!isTransientFsError(err) || attempts > delays.length) throw Object.assign(err, { attempts });
        await sleep(delays[attempts - 1]);
      }
    }
  } catch (err) {
    cleanup(fs, tmp);
    throw err;
  }
}

/**
 * Cross-process advisory lockfile (`O_CREAT | O_EXCL` / `"wx"`), shared by Node and Rust Tauri so
 * concurrent settings writers never interleave read-merge-write and overwrite each other (P2-3).
 * Retries bounded delays when held, reclaims locks older than `staleMs`, and always unlinks on exit.
 */
export async function withFileLock(
  lockPath,
  fn,
  { delays = DEFAULT_RETRY_DELAYS_MS, staleMs = DEFAULT_STALE_LOCK_MS, fs = realFs, sleep = sleepAsync, now = Date.now } = {},
) {
  fs.mkdirSync(dirname(lockPath), { recursive: true });
  const reclaimPath = `${lockPath}.reclaim`;
  const createLock = (path) => {
    const fd = fs.openSync(path, "wx");
    try {
      const body = Buffer.from(JSON.stringify({ pid: process.pid, ts: now() }), "utf8");
      fs.writeSync(fd, body, 0, body.length);
    } finally {
      fs.closeSync(fd);
    }
  };
  let attempts = 0;
  let acquired = false;
  for (;;) {
    attempts += 1;
    try {
      createLock(lockPath);
      acquired = true;
      break;
    } catch (err) {
      if (err?.code === "EEXIST") {
        let sawStale = false;
        try {
          const st = fs.statSync(lockPath);
          if (now() - st.mtimeMs >= staleMs) sawStale = true;
        } catch {
          // Lock vanished between open and stat: retry immediately.
          continue;
        }
        if (sawStale) {
          // Serialize stale-lock reclamation through a dedicated reclaim lockfile so two concurrent
          // reclaimers can never both unlink and enter the critical section (R3-3).
          let gotReclaim = false;
          try {
            createLock(reclaimPath);
            gotReclaim = true;
          } catch (rErr) {
            if (rErr?.code === "EEXIST") {
              try {
                const rst = fs.statSync(reclaimPath);
                if (now() - rst.mtimeMs >= Math.max(staleMs * 2, 1000)) {
                  cleanup(fs, reclaimPath);
                }
              } catch {}
            }
          }
          if (gotReclaim) {
            try {
              // Re-check staleness inside the reclaim lock: if another writer already replaced it
              // with a fresh lock, leave that fresh lock untouched.
              let stillStale = false;
              try {
                const st2 = fs.statSync(lockPath);
                stillStale = now() - st2.mtimeMs >= staleMs;
              } catch {
                stillStale = false;
              }
              if (stillStale) {
                fs.unlinkSync(lockPath);
                try {
                  createLock(lockPath);
                  acquired = true;
                } catch {}
              }
            } finally {
              cleanup(fs, reclaimPath);
            }
            if (acquired) break;
          }
        }
        if (attempts > delays.length) {
          throw Object.assign(new Error(`lock busy: ${lockPath}`), { code: "EBUSY", attempts });
        }
        await sleep(delays[attempts - 1]);
        continue;
      }
      if (!isTransientFsError(err) || attempts > delays.length) throw Object.assign(err, { attempts });
      await sleep(delays[attempts - 1]);
    }
  }
  try {
    return await fn();
  } finally {
    if (acquired) cleanup(fs, lockPath);
  }
}

/** Synchronous variant for best-effort caches; shorter retry budget so the event loop never stalls long. */
export function writeFileAtomicSync(filePath, text, { delays = [15, 45], fs = realFs, sleep = sleepSync } = {}) {
  fs.mkdirSync(dirname(filePath), { recursive: true });
  const tmp = uniqueTmpPath(filePath);
  let attempts = 0;
  try {
    for (;;) {
      attempts += 1;
      try {
        writeDurable(fs, tmp, text);
        fs.renameSync(tmp, filePath);
        return { attempts };
      } catch (err) {
        if (!isTransientFsError(err) || attempts > delays.length) throw Object.assign(err, { attempts });
        sleep(delays[attempts - 1]);
      }
    }
  } catch (err) {
    cleanup(fs, tmp);
    throw err;
  }
}

/**
 * Last step of a hand-rolled `write temp, then rename` for callers that build their own temp file.
 * Renames `tmp` over `filePath`, riding out transient Windows locks (an antivirus scan holding the
 * destination for a few ms used to abort a whole auto-relay scan with EPERM). When the budget runs out
 * the temp file is removed and the last error is thrown (`err.attempts`); `filePath` keeps its old content.
 * Worst case blocks ~180 ms, and only while the destination is actually locked.
 */
export function commitTmpSync(tmp, filePath, { delays = [15, 45, 120], rename = (a, b) => renameSync(a, b), sleep = sleepSync } = {}) {
  let attempts = 0;
  for (;;) {
    attempts += 1;
    try {
      rename(tmp, filePath);
      return { attempts };
    } catch (err) {
      if (isTransientFsError(err) && attempts <= delays.length) {
        sleep(delays[attempts - 1]);
        continue;
      }
      cleanup(realFs, tmp);
      throw Object.assign(err, { attempts });
    }
  }
}
