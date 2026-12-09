// 對話紀錄檔的一次性非同步掃描。
//
// 用量帳本（usage.mjs）與活躍帳號偵測（discovery.mjs 的 recentActivityTs）原本各自用 readdirSync 走訪同一棵
// `projects/` 目錄樹，而且每 30 秒的排程刷新裡每個帳號要走 2–3 次。2026-12-09 實測單一 Claude 帳號
// 1,623 個目錄、2,126 個 .jsonl：readdirSync 走一次 1.4–2.3 秒，整個 server 在這段時間無法回應任何請求。
// 這裡改成每次刷新只走一次、用 fs/promises 平行走訪（同一棵樹 0.4 秒、事件迴圈延遲 2 ms），
// 掃描結果同時供用量掃描與活躍偵測使用。規則必須和兩個同步版本逐項相同（transcript-scan.test.mjs 鎖住）。

import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";

/** usage.mjs collectJsonl 的深度上限：Claude `projects/` 6 層、Codex `sessions/` 4 層。 */
export const CLAUDE_USAGE_LEVELS = 6;
export const CODEX_USAGE_LEVELS = 4;
/** discovery.mjs recentActivityTs 只看 `projects/` 下 3 層（快速判斷活躍用）。 */
export const CLAUDE_ACTIVITY_LEVELS = 3;

async function walkJsonl(dir, level, maxLevel, out) {
  if (level > maxLevel) return;
  let ents;
  try {
    ents = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    ents.map(async (e) => {
      const p = join(dir, e.name);
      if (e.isDirectory()) return walkJsonl(p, level + 1, maxLevel, out);
      if (!e.name.endsWith(".jsonl")) return;
      try {
        const s = await stat(p);
        out.push({ path: p, mtimeMs: s.mtimeMs, level });
      } catch {}
    }),
  );
}

async function walkAgTranscripts(brainDir, out) {
  let ents;
  try {
    ents = await readdir(brainDir, { withFileTypes: true });
  } catch {
    return;
  }
  await Promise.all(
    ents.map(async (e) => {
      if (!e.isDirectory()) return;
      const p = join(brainDir, e.name, ".system_generated", "logs", "transcript.jsonl");
      try {
        const s = await stat(p);
        out.push({ path: p, mtimeMs: s.mtimeMs, level: 1 });
      } catch {}
    }),
  );
}

/** 帳號 → 用量來源（和 `UsageLedger.computeSnapshot` 吃的 `sources` 同一個形狀）。 */
export function usageSourceOf(acc) {
  if (acc.provider === "claude") return { kind: "claude", accountId: acc.id, configDir: acc.configDir };
  if (acc.provider === "codex") return { kind: "codex", accountId: acc.id, configDir: acc.configDir };
  const brainDirs =
    acc.kind === "antigravity_cli"
      ? [join(acc.configDir, "brain"), join(dirname(acc.configDir), "antigravity", "brain")]
      : [join(acc.configDir, "brain")];
  return { kind: "antigravity", accountId: acc.id, brainDirs };
}

/** 一個來源的身分：帳號＋它讀的目錄。同一個帳號可以有多個來源（各算各的，和同步版逐一走訪一致）。 */
function sourceKey(src) {
  const where = src.kind === "antigravity" ? (src.brainDirs ?? []).join("|") : src.configDir;
  return `${src.accountId}\u0000${src.kind}\u0000${where}`;
}

export class TranscriptScan {
  /** @param entries 依 `sources` 原順序排好的 `{ key, accountId, kind, files }` */
  constructor(entries) {
    this.bySource = new Map();
    this.byAccount = new Map();
    for (const e of entries) {
      this.bySource.set(e.key, e);
      if (!this.byAccount.has(e.accountId)) this.byAccount.set(e.accountId, []);
      this.byAccount.get(e.accountId).push(e);
    }
  }

  has(accountId) {
    return this.byAccount.has(accountId);
  }

  /** 等同 usage.mjs `filesOf(src, sinceMs)`：這個來源在 `sinceMs` 之後有動過的紀錄檔。 */
  usageFiles(src, sinceMs) {
    return (this.bySource.get(sourceKey(src))?.files ?? []).filter((f) => f.mtimeMs >= sinceMs).map((f) => f.path);
  }

  /**
   * 最新一筆紀錄的修改時間（秒）。Claude／Antigravity 等同 discovery.mjs `recentActivityTs(acc)`。
   * Codex 取 `sessions/` 下最新的紀錄檔：Rust 端（activity.rs `scan`）一直把 Codex 寫入算作活躍，
   * Node 端原本漏了這個分支，Codex 帳號永遠被當閒置（600 秒才查一次額度，而不是使用中的 120 秒）。
   */
  activityTs(accountId) {
    let latest = 0;
    for (const entry of this.byAccount.get(accountId) ?? []) {
      for (const f of entry.files) {
        if (entry.kind === "claude" && f.level > CLAUDE_ACTIVITY_LEVELS) continue;
        const t = Math.floor(f.mtimeMs / 1000);
        if (t > latest) latest = t;
      }
    }
    return latest;
  }
}

/**
 * @param sources `usageSourceOf()` 的陣列。結果只跟 `sources` 的內容有關，和各來源走訪完成的先後無關；
 * 同一個 accountId 有多個來源時各自保留（`usageFiles(src)` 回該來源的檔案，`activityTs` 取全部裡最新的）。
 */
export async function scanTranscripts(sources) {
  const entries = await Promise.all(
    sources.map(async (src) => {
      const files = [];
      if (src.kind === "claude") await walkJsonl(join(src.configDir, "projects"), 1, CLAUDE_USAGE_LEVELS, files);
      else if (src.kind === "codex") await walkJsonl(join(src.configDir, "sessions"), 1, CODEX_USAGE_LEVELS, files);
      else if (src.kind === "antigravity") await Promise.all(src.brainDirs.map((bd) => walkAgTranscripts(bd, files)));
      files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)); // 平行走訪的完成順序不固定
      return { key: sourceKey(src), accountId: src.accountId, kind: src.kind, files };
    }),
  );
  return new TranscriptScan(entries);
}
