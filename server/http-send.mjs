// HTTP 回應的傳輸層：壓縮、快取標頭、靜態檔記憶體快取。
//
// 2026-12-09 量測：面板冷載入 466,669 B、全部未壓縮且 `no-store`，手機每次開頁（經 Tailscale）都整包重抓；
// 面板快照 JSON 約 160–250 KB，每次輪詢原樣傳。這裡做三件事：
// 1. 可壓縮的內容（文字、JSON、JS、CSS、SVG）依 Accept-Encoding 用 br／gzip 傳。
// 2. `/assets/*` 是 Vite 的雜湊檔名，內容變了檔名就變：`immutable` 一年，重開頁不再下載。
// 3. HTML 用 ETag＋`no-cache`：每次都向 server 確認，沒變就 304（熱重載照常，因為新 build 的 HTML 雜湊不同）。

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { brotliCompressSync, constants as zc, gzipSync } from "node:zlib";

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

/**
 * 依 Accept-Encoding 選編碼：優先 br，其次 gzip；`q=0` 表示用戶端明確拒絕。
 * @returns {"br" | "gzip" | null}
 */
export function pickEncoding(acceptEncoding) {
  const accepted = new Map();
  for (const part of String(acceptEncoding || "").split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName.trim();
    if (!name) continue;
    let q = 1;
    for (const p of params) {
      const m = /^\s*q\s*=\s*([0-9.]+)\s*$/.exec(p);
      if (m) q = Number(m[1]);
    }
    accepted.set(name, Number.isFinite(q) ? q : 0);
  }
  const ok = (name) => (accepted.has(name) ? accepted.get(name) > 0 : accepted.has("*") && accepted.get("*") > 0);
  if (ok("br")) return "br";
  if (ok("gzip")) return "gzip";
  return null;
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

/** If-None-Match 是否命中（支援多值與弱驗證前綴）。 */
export function etagMatches(ifNoneMatch, etag) {
  if (!ifNoneMatch || !etag) return false;
  return String(ifNoneMatch)
    .split(",")
    .map((s) => s.trim().replace(/^W\//, ""))
    .some((s) => s === etag || s === "*");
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
  if (opts.etag) {
    headers.ETag = opts.etag;
    if (status === 200 && etagMatches(reqHeaders["if-none-match"], opts.etag)) {
      headers.Vary = "Accept-Encoding";
      res.writeHead(304, headers);
      res.end();
      return;
    }
  }
  let out = buf;
  if (status === 200 && buf.length >= MIN_COMPRESS_BYTES && isCompressible(contentType)) {
    headers.Vary = "Accept-Encoding";
    const encoding = pickEncoding(reqHeaders["accept-encoding"]);
    if (encoding) {
      try {
        const encoded = opts.encoded?.[encoding] ?? compress(buf, encoding);
        if (encoded.length < buf.length) {
          out = encoded;
          headers["Content-Encoding"] = encoding;
        }
      } catch {
        out = buf;
      }
    }
  }
  headers["Content-Length"] = out.length;
  res.writeHead(status, headers);
  res.end(out);
}

/**
 * 靜態檔記憶體快取：以「修改時間＋大小」判斷檔案有沒有變，沒變就不重讀、不重壓。
 * `get()` 回 `{ buf, etag, encoded }`；檔案不存在或不是一般檔案回 null。
 */
export function createStaticCache() {
  const entries = new Map();
  return {
    get(fullPath, contentType) {
      let st;
      try {
        st = statSync(fullPath);
      } catch {
        entries.delete(fullPath);
        return null;
      }
      if (!st.isFile()) return null;
      const hit = entries.get(fullPath);
      if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit;
      const buf = readFileSync(fullPath);
      const entry = { mtimeMs: st.mtimeMs, size: st.size, buf, etag: etagOf(buf), encoded: {} };
      if (buf.length >= MIN_COMPRESS_BYTES && isCompressible(contentType)) {
        entry.encoded = { br: compress(buf, "br", STATIC_BROTLI_QUALITY), gzip: compress(buf, "gzip", STATIC_BROTLI_QUALITY) };
      }
      entries.set(fullPath, entry);
      return entry;
    },
    size: () => entries.size,
  };
}
