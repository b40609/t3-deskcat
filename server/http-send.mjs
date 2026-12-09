// HTTP 回應的傳輸層：壓縮、快取標頭、靜態檔記憶體快取。
//
// 2026-12-09 量測：面板冷載入 466,669 B、全部未壓縮且 `no-store`，手機每次開頁（經 Tailscale）都整包重抓；
// 面板快照 JSON 約 160–250 KB，每次輪詢原樣傳。這裡做三件事：
// 1. 可壓縮的內容（文字、JSON、JS、CSS、SVG）依 Accept-Encoding 用 br／gzip 傳。
// 2. `/assets/*` 是 Vite 的雜湊檔名，內容變了檔名就變：`immutable` 一年，重開頁不再下載。
// 3. HTML 用 ETag＋`no-cache`：每次都向 server 確認，沒變就 304（熱重載照常，因為新 build 的 HTML 雜湊不同）。

import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, statSync } from "node:fs";
import { brotliCompressSync, constants as zc, gzipSync } from "node:zlib";
import { isTransientFsError } from "./atomic-write.mjs";

// 壓縮與讀檔都用同步版，刻意不碰 libuv 執行緒池：排程刷新會把幾千個 stat／readdir 丟進只有 4 條執行緒的池子，
// 非同步壓縮得排在整棵樹後面。2026-12-09 實測（非同步版）：刷新期間一個 API 回應等了 767 ms。
// 同步的代價很小：160 KB JSON 用 brotli 品質 1 約 0.6 ms；靜態檔每個只壓一次（最大的 178 KB 約 6 ms）。

/** 小於這個大小不壓：標頭與 CPU 的成本比省下的位元組多。 */
export const MIN_COMPRESS_BYTES = 1024;
const DYNAMIC_BROTLI_QUALITY = 1; // 160 KB JSON：0.6 ms、壓到約 42 KB（品質 4 要 1.7 ms，只再小 1%）
const STATIC_BROTLI_QUALITY = 6; // 每個檔案只壓一次，之後從記憶體送
export const IMMUTABLE_CACHE = "public, max-age=31536000, immutable";

const COMPRESSIBLE = /^(?:text\/|application\/(?:json|javascript|manifest\+json)|image\/svg\+xml)/;

export function isCompressible(contentType) {
  return COMPRESSIBLE.test(String(contentType || ""));
}

/** RFC 9110 的 qvalue：0 到 1，最多三位小數。 */
const QVALUE = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/** 解析 Accept-Encoding 成「編碼 → 權重」。q 寫錯的項目當成 q=0（看不懂就不用它）；同一個編碼列兩次以後面的為準。 */
export function parseAcceptEncoding(acceptEncoding) {
  const weights = new Map();
  for (const part of String(acceptEncoding || "").split(",")) {
    const [rawName, ...params] = part.split(";");
    const name = rawName.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*(.*?)\s*$/i.exec(p);
      if (m) q = QVALUE.test(m[1]) ? Number(m[1]) : 0;
    }
    weights.set(name, q);
  }
  return weights;
}

/**
 * 依 Accept-Encoding 的權重選編碼（RFC 9110 §12.5.3）：
 * - br 與 gzip 取權重高的；沒列出的編碼用 `*` 的權重，都沒有就是 0。同分時 br 優先。
 * - `identity`（不壓）有列出或被 `*` 涵蓋、而且權重比兩者都高時，照用戶端的意思不壓。
 * - 權重 0 表示用戶端明確拒絕。沒有 Accept-Encoding 時不壓。
 * @returns {"br" | "gzip" | null}
 */
export function pickEncoding(acceptEncoding) {
  const weights = parseAcceptEncoding(acceptEncoding);
  const star = weights.get("*");
  const weightOf = (name) => weights.get(name) ?? star ?? 0;
  const br = weightOf("br");
  const gzip = weightOf("gzip");
  const best = Math.max(br, gzip);
  if (best <= 0) return null;
  const identity = weights.get("identity") ?? star;
  if (identity != null && identity > best) return null;
  return br >= gzip ? "br" : "gzip";
}

export function compress(buf, encoding, quality = DYNAMIC_BROTLI_QUALITY) {
  if (encoding === "br") {
    return brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: quality, [zc.BROTLI_PARAM_SIZE_HINT]: buf.length } });
  }
  return gzipSync(buf, { level: quality >= STATIC_BROTLI_QUALITY ? 6 : 1 });
}

export function etagOf(buf) {
  return `"${createHash("sha1").update(buf).digest("base64url").slice(0, 22)}"`;
}

/**
 * 這次實際送出的那一份的 ETag。同一份內容用 br、gzip、不壓送出是三串不同的位元組，
 * 強 ETag 不能共用（RFC 9110 §8.8.3.3），所以壓縮版在引號內加上編碼後綴。
 */
export function etagFor(etag, encoding) {
  if (!etag || !encoding) return etag;
  return String(etag).replace(/"$/, `-${encoding}"`);
}

const opaqueTag = (tag) => String(tag).trim().replace(/^W\//, "");

/** If-None-Match 是否命中：弱比對（兩邊的 `W/` 都不看），支援多值與 `*`。 */
export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  const mine = opaqueTag(etag);
  return String(ifNoneMatch)
    .split(",")
    .map(opaqueTag)
    .some((s) => s === "*" || s === mine);
}

/**
 * 送出回應。永遠不丟例外：壓縮失敗就原樣送。
 * @param req 只用到 `headers`（可為 null：不壓縮、不做條件請求）
 * @param opts.cacheControl 預設 `no-store`
 * @param opts.etag 有給就帶 ETag，並在 If-None-Match 命中時回 304
 * @param opts.encoded 預先壓好的版本 `{ br?: Buffer, gzip?: Buffer }`（靜態檔快取用）
 */
export function sendBody(req, res, status, contentType, body, opts = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": opts.cacheControl ?? "no-store",
    "X-Content-Type-Options": "nosniff",
  };
  const reqHeaders = req?.headers ?? {};
  let out = buf;
  let encoding = null;
  // 先決定這次會送哪一份（哪種編碼），ETag 與 Vary 才能在 200 和它的 304 給出一樣的答案。
  if (status === 200 && buf.length >= MIN_COMPRESS_BYTES && isCompressible(contentType)) {
    headers.Vary = "Accept-Encoding";
    const wanted = pickEncoding(reqHeaders["accept-encoding"]);
    if (wanted) {
      try {
        const encoded = opts.encoded?.[wanted] ?? compress(buf, wanted);
        if (encoded.length < buf.length) {
          out = encoded;
          encoding = wanted;
        }
      } catch {
        out = buf;
        encoding = null;
      }
    }
  }
  if (opts.etag) {
    headers.ETag = etagFor(opts.etag, encoding);
    if (status === 200 && etagMatches(reqHeaders["if-none-match"], headers.ETag)) {
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  if (encoding) headers["Content-Encoding"] = encoding;
  headers["Content-Length"] = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

const realFs = { closeSync, fstatSync, openSync, readFileSync, statSync };
/** 檔案在 stat 之後、開檔之前消失（例如 `vite build` 正在清 `dist/`）。 */
const GONE_CODES = new Set(["ENOENT", "ENOTDIR", "EISDIR"]);
/** 讀檔遇到暫時鎖定（防毒掃描）時的重試間隔；同步等待，總共最多 40 ms。 */
const READ_RETRY_DELAYS_MS = Object.freeze([10, 30]);

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

/**
 * 靜態檔記憶體快取：以「修改時間＋大小」判斷檔案有沒有變，沒變就不重讀、不重壓。
 * `get()` 不丟例外，回三種結果之一：
 * - `{ buf, etag, encoded }`：內容（讀不到新內容但手上有上一份時，回上一份）
 * - `null`：檔案不存在或不是一般檔案（呼叫端回 404）
 * - `{ unavailable: true }`：檔案在，但現在讀不到（被鎖住）而且沒有上一份可送（呼叫端回 503）
 */
export function createStaticCache({ fs = realFs, sleep = sleepSync, compressFn = compress } = {}) {
  const entries = new Map();
  /** 只開一次檔：大小、修改時間與內容都出自同一個 fd，不會對到替換前後不同的兩個檔案。 */
  const readOnce = (fullPath) => {
    const fd = fs.openSync(fullPath, "r");
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) return null;
      return { st, buf: fs.readFileSync(fd) };
    } finally {
      fs.closeSync(fd);
    }
  };
  return {
    get(fullPath, contentType) {
      const hit = entries.get(fullPath);
      let st;
      try {
        st = fs.statSync(fullPath);
      } catch (err) {
        if (isTransientFsError(err)) return hit ?? { unavailable: true };
        entries.delete(fullPath);
        return null;
      }
      if (!st.isFile()) {
        entries.delete(fullPath);
        return null;
      }
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
      let read;
      for (let attempt = 0; ; attempt += 1) {
        try {
          read = readOnce(fullPath);
          break;
        } catch (err) {
          if (GONE_CODES.has(err?.code)) {
            entries.delete(fullPath);
            return null;
          }
          if (isTransientFsError(err) && attempt < READ_RETRY_DELAYS_MS.length) {
            sleep(READ_RETRY_DELAYS_MS[attempt]);
            continue;
          }
          return hit ?? { unavailable: true };
        }
      }
      if (!read) {
        entries.delete(fullPath);
        return null;
      }
      const { buf } = read;
      const entry = { mtimeMs: read.st.mtimeMs, size: read.st.size, buf, etag: etagOf(buf), encoded: {} };
      if (buf.length >= MIN_COMPRESS_BYTES && isCompressible(contentType)) {
        try {
          entry.encoded = { br: compressFn(buf, "br", STATIC_BROTLI_QUALITY), gzip: compressFn(buf, "gzip", STATIC_BROTLI_QUALITY) };
        } catch {
          entry.encoded = {}; // 壓不了就送原檔
        }
      }
      entries.set(fullPath, entry);
      return entry;
    },
    size: () => entries.size,
  };
}
