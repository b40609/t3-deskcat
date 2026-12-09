// OmniKit 指揮台待決項目處置紀錄（認領／標為待跟進）與手機配對的單一動作授權。
//
// 語意邊界（顯示給使用者看的 DISPOSITION_EFFECT 也照這段）：
// 1. 只寫 DeskCat 自己的處置紀錄檔，桌機與手機讀同一份；不改 T3 對話、不改 NOW.md、不派工、不動額度。
// 2. 寫入授權：loopback（桌機本人）直接可寫；Tailscale 遠端必須帶桌機核發的配對 token，
//    token 只放行 scope 內已核准的動作：`set_omnikit_disposition`、`refresh_official_agy_quota`、
//    `set_auto_relay_enabled`（開關自動接力，P2-1）；其他 loopback 限定指令一律照舊 403。
//    相容：PR #12 之前核發、scope 只有 `set_omnikit_disposition` 的舊 token 仍可查官方額度（唯讀探測），
//    但不能開關自動接力（會對執行器 webhook 派工），必須在桌機重新產生配對連結。
// 3. 冪等：同一個 request_id 重送只回原回執（replayed: true），不再生效；對同一項目重複送同一狀態回 changed: false。
// 4. 只能處置「當下快照 attention_queue 裡真的存在」的項目，不能寫任意鍵。

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { commitTmpSync } from "./atomic-write.mjs";
import { dirname } from "node:path";
import { dispositionKey } from "../shared/disposition-key.mjs";

export const ACTION_TOKEN_HEADER = "x-deskcat-action-token";
export const ACTION_SCOPE = "set_omnikit_disposition";
export const QUOTA_REFRESH_SCOPE = "refresh_official_agy_quota";
export const AUTO_RELAY_SCOPE = "set_auto_relay_enabled";
export const PAIRING_SCOPES = Object.freeze([ACTION_SCOPE, QUOTA_REFRESH_SCOPE, AUTO_RELAY_SCOPE]);
export const DISPOSITION_STATES = Object.freeze({ claim: "已認領", follow_up: "待跟進" });
export const DISPOSITION_EFFECT =
  "只記在 DeskCat 指揮台的處置紀錄（桌機與手機同步顯示）；不改 T3 對話狀態、不改 NOW.md、不派工。";
export const PAIRING_TTL_MS = 30 * 24 * 3600 * 1000;

const REQUEST_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const KIND_SET = new Set(["needs_me", "harvestable", "sick"]);
const MAX_RECEIPTS = 500;
const MAX_FIELD = 300;

const httpError = (message, code) => Object.assign(new Error(message), { code });
const sha256 = (s) => createHash("sha256").update(String(s), "utf8").digest("hex");

function readJson(path, fallback) {
  try {
    const doc = JSON.parse(readFileSync(path, "utf8"));
    if (doc && typeof doc === "object" && !Array.isArray(doc)) return doc;
  } catch (err) {
    if (err.code === "ENOENT") return fallback;
  }
  throw httpError("處置資料檔讀取失敗，已保留原檔", 500);
}

function writeJsonAtomic(path, obj) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  commitTmpSync(tmp, path);
}

export { dispositionKey };

/** Receipts carry this once their `key` is in the escaped form; older receipts have no marker. */
const RECEIPT_KEY_VERSION = 2;

/** The key as it was built before "%" and "|" were escaped. Only used to recognise old receipts. */
function legacyDispositionKey(kind, projectId, threadId) {
  return `${kind}|${projectId}|${threadId}`;
}

/** True when the record's own fields are enough to recompute its key (what apply() always writes). */
function hasItemFields(rec) {
  return Boolean(rec) && typeof rec === "object" && !Array.isArray(rec)
    && typeof rec.kind === "string"
    && typeof rec.project_id === "string" && rec.project_id !== ""
    && typeof rec.thread_id === "string";
}

function revOf(rec) {
  return Number.isInteger(rec?.rev) ? rec.rev : 0;
}

/** Which of two entries that land on the same key is kept. */
function outranks(a, b) {
  if (a.complete !== b.complete) return a.complete;
  const ra = revOf(a.rec);
  const rb = revOf(b.rec);
  if (ra !== rb) return ra > rb;
  return a.home && !b.home;
}

/**
 * Re-files every record under the key its own fields give today. Records written before "%" and "|"
 * were escaped sit under the old key; without this they could no longer be found or cleared.
 *
 * Entries without the item fields (hand-edited or damaged) stay under the key they have. When two
 * entries land on one key, a complete record beats an incomplete entry, then the higher `rev` wins,
 * then the one that was already filed under that key — so a record is never replaced by an older copy.
 */
function rekeyRecords(records) {
  const byKey = new Map();
  for (const [oldKey, rec] of Object.entries(records)) {
    const complete = hasItemFields(rec);
    const key = complete ? dispositionKey(rec.kind, rec.project_id, rec.thread_id) : oldKey;
    const entry = { complete, home: key === oldKey, rec: complete && rec.key !== key ? { ...rec, key } : rec };
    const kept = byKey.get(key);
    if (!kept || outranks(entry, kept)) byKey.set(key, entry);
  }
  // Object.fromEntries defines plain data properties, so a hand-edited "__proto__" key stays a key.
  return Object.fromEntries([...byKey].map(([key, entry]) => [key, entry.rec]));
}

function cleanField(v) {
  return typeof v === "string" ? v.trim().slice(0, MAX_FIELD) : "";
}

function headerValue(headers, name) {
  const h = headers || {};
  const raw = h[name] ?? h[name.toLowerCase()];
  return Array.isArray(raw) ? String(raw[0] ?? "") : String(raw ?? "");
}

export class DispositionStore {
  constructor({ path, pairingPath, now = () => Date.now() }) {
    this.path = path;
    this.pairingPath = pairingPath;
    this.now = now;
  }

  load() {
    const doc = readJson(this.path, null);
    if (doc && (doc.version !== 1 || !Number.isInteger(doc.seq) || !Array.isArray(doc.receipts)
      || !doc.records || typeof doc.records !== "object" || Array.isArray(doc.records))) {
      throw httpError("處置紀錄格式異常，已保留原檔", 500);
    }
    return {
      version: 1,
      seq: Number.isInteger(doc?.seq) ? doc.seq : 0,
      records: doc?.records && typeof doc.records === "object" ? rekeyRecords(doc.records) : {},
      receipts: Array.isArray(doc?.receipts) ? doc.receipts : [],
    };
  }

  // ---------------------------------------------------------------- pairing (desktop-issued, single action)

  pairingStatus() {
    const p = readJson(this.pairingPath, null);
    const active = Boolean(p?.token_sha256) && Number(p?.expires_at_ms) > this.now();
    return {
      paired: active,
      scope: active ? p.scope : null,
      created_at: active ? p.created_at : null,
      expires_at: active ? p.expires_at : null,
    };
  }

  createPairing() {
    const token = randomBytes(32).toString("base64url");
    const nowMs = this.now();
    const doc = {
      token_sha256: sha256(token),
      scope: [...PAIRING_SCOPES],
      created_at: new Date(nowMs).toISOString(),
      expires_at: new Date(nowMs + PAIRING_TTL_MS).toISOString(),
      expires_at_ms: nowMs + PAIRING_TTL_MS,
    };
    writeJsonAtomic(this.pairingPath, doc);
    return { token, scope: doc.scope, created_at: doc.created_at, expires_at: doc.expires_at };
  }

  revokePairing() {
    writeJsonAtomic(this.pairingPath, { revoked_at: new Date(this.now()).toISOString() });
    return this.pairingStatus();
  }

  /** True when the presented token matches the active, unexpired pairing for `scope`. */
  tokenAllows(token, scope = ACTION_SCOPE) {
    const t = String(token ?? "").trim();
    if (!TOKEN_RE.test(t)) return false;
    const p = readJson(this.pairingPath, null);
    if (!p?.token_sha256 || !(Number(p.expires_at_ms) > this.now())) return false;
    if (!Array.isArray(p.scope) || !p.scope.includes(scope)) return false;
    const a = Buffer.from(sha256(t), "hex");
    const b = Buffer.from(String(p.token_sha256), "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  }

  /** Returns the actor label or throws 403. Loopback = desktop; remote needs the paired token. */
  authorizeWrite({ isLoopback, headers }) {
    if (isLoopback) return "desktop";
    const token = headerValue(headers, ACTION_TOKEN_HEADER);
    if (!token) throw httpError("未配對：手機處置要先在桌機指揮台產生配對連結", 403);
    if (!this.tokenAllows(token)) throw httpError("配對無效或已過期：請在桌機重新產生配對連結", 403);
    return "phone";
  }

  canWrite({ isLoopback, headers }) {
    if (isLoopback) return true;
    return this.tokenAllows(headerValue(headers, ACTION_TOKEN_HEADER));
  }

  /** True when the caller may trigger official Antigravity quota refresh (loopback or paired phone). */
  canRefreshQuota({ isLoopback, headers }) {
    if (isLoopback) return true;
    const token = headerValue(headers, ACTION_TOKEN_HEADER);
    return this.tokenAllows(token, QUOTA_REFRESH_SCOPE) || this.tokenAllows(token, ACTION_SCOPE);
  }

  /** Returns the actor label or throws 403 for official Antigravity quota refresh. */
  authorizeQuotaRefresh({ isLoopback, headers }) {
    if (isLoopback) return "desktop";
    const token = headerValue(headers, ACTION_TOKEN_HEADER);
    if (!token) throw httpError("未配對：手機查詢官方額度要先在桌機產生配對連結", 403);
    if (!this.tokenAllows(token, QUOTA_REFRESH_SCOPE) && !this.tokenAllows(token, ACTION_SCOPE)) {
      throw httpError("配對無效或已過期：請在桌機重新產生配對連結", 403);
    }
    return "phone";
  }

  /** True when the caller may switch auto-relay on/off (loopback, or a phone paired with that scope). */
  canToggleAutoRelay({ isLoopback, headers }) {
    if (isLoopback) return true;
    return this.tokenAllows(headerValue(headers, ACTION_TOKEN_HEADER), AUTO_RELAY_SCOPE);
  }

  /** Returns the actor label or throws 403 for `set_auto_relay_enabled` (no legacy-token fallback). */
  authorizeAutoRelayToggle({ isLoopback, headers }) {
    if (isLoopback) return "desktop";
    const token = headerValue(headers, ACTION_TOKEN_HEADER);
    if (!token) throw httpError("未配對：手機開關自動接力要先在桌機指揮台產生配對連結", 403);
    if (!this.tokenAllows(token, AUTO_RELAY_SCOPE)) {
      throw httpError("配對無效、已過期或未授權自動接力：請在桌機重新產生配對連結", 403);
    }
    return "phone";
  }

  // ---------------------------------------------------------------- read / write

  list({ isLoopback = false, headers = {} } = {}) {
    const doc = this.load();
    return {
      effect: DISPOSITION_EFFECT,
      can_write: this.canWrite({ isLoopback, headers }),
      seq: doc.seq,
      records: Object.values(doc.records),
    };
  }

  apply(args, { isLoopback = false, headers = {}, attentionQueue = [] } = {}) {
    const by = this.authorizeWrite({ isLoopback, headers });
    const requestId = cleanField(args?.requestId);
    if (!REQUEST_ID_RE.test(requestId)) throw httpError("缺少或格式錯誤的 requestId", 400);

    const doc = this.load();
    const prior = doc.receipts.find((r) => r.request_id === requestId);

    const action = cleanField(args?.action);
    if (action !== "clear" && !Object.prototype.hasOwnProperty.call(DISPOSITION_STATES, action)) {
      throw httpError("action 只接受 claim、follow_up、clear", 400);
    }
    const kind = cleanField(args?.kind);
    const projectId = cleanField(args?.projectId);
    const threadId = cleanField(args?.threadId);
    if (!KIND_SET.has(kind) || !projectId) throw httpError("缺少待決項目識別（kind、projectId）", 400);
    const key = dispositionKey(kind, projectId, threadId);
    if (prior) {
      // A receipt written before the key was escaped holds the old form of the key, so it is compared
      // with the old form only; comparing it with the new form would match a different item
      // (an old receipt for "a%7Cb" against a new request for "a|b").
      const sameItem = prior.key_v === RECEIPT_KEY_VERSION
        ? prior.key === key
        : prior.key === legacyDispositionKey(kind, projectId, threadId);
      if (!sameItem || prior.action !== action || prior.by !== by) {
        throw httpError("這個 requestId 已用於其他處置", 409);
      }
      return { ...prior, key, replayed: true };
    }
    const live = (Array.isArray(attentionQueue) ? attentionQueue : []).find(
      (it) => it && it.kind === kind && String(it.project_id ?? "") === projectId && String(it.thread_id ?? "") === threadId,
    );
    const existing = doc.records[key] ?? null;
    if (!live && !(action === "clear" && existing)) {
      throw httpError("這個項目已不在目前的待決清單，請重新整理後再試", 400);
    }

    const nowMs = this.now();
    const at = new Date(nowMs).toISOString();
    let changed;
    let record;
    if (action === "clear") {
      changed = Boolean(existing);
      record = null;
      if (existing) delete doc.records[key];
    } else {
      changed = existing?.state !== action;
      record = changed
        ? {
            key,
            kind,
            project_id: projectId,
            thread_id: threadId,
            title: cleanField(live?.title) || existing?.title || "",
            state: action,
            state_label: DISPOSITION_STATES[action],
            rev: (existing?.rev ?? 0) + 1,
            updated_at: at,
            by,
          }
        : existing;
      if (changed) doc.records[key] = record;
    }
    doc.seq += 1;
    const receipt = {
      ok: true,
      receipt_id: `R${String(doc.seq).padStart(5, "0")}-${requestId.slice(0, 8)}`,
      request_id: requestId,
      key,
      key_v: RECEIPT_KEY_VERSION,
      action,
      state: record?.state ?? null,
      state_label: record ? DISPOSITION_STATES[record.state] : "已撤銷",
      rev: record?.rev ?? (existing?.rev ?? 0),
      changed,
      at,
      by,
      effect: DISPOSITION_EFFECT,
      replayed: false,
    };
    doc.receipts.push(receipt);
    if (doc.receipts.length > MAX_RECEIPTS) doc.receipts.splice(0, doc.receipts.length - MAX_RECEIPTS);
    writeJsonAtomic(this.path, doc);
    return receipt;
  }
}
