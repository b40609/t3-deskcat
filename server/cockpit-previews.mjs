// OmniKit Desktop Cockpit — Single-port sandboxed preview gallery host & HMAC capability engine.
// Security parity with OmniKit `engine/cockpit/previews.py` & `engine/cockpit/server.py`:
// 1. Shares `~/.omnikit/cockpit/preview-secret.key` with identical HMAC-SHA256(secret, `${pid.toLowerCase()}\0${packId}`).hex[:24].
// 2. Every `/previews/**` response (including 400/403/404/405/413/500) enforces HTTP `CSP: sandbox` without `allow-same-origin`
//    and `connect-src 'none'`, blocking fetch/XHR/WS/beacon exfiltration.
// 3. Path traversal, backslashes, double-encoding, control chars, NTFS ADS (:), dotfiles, trailing dots/spaces,
//    Windows reserved / 8.3 short names, and symlink/junction escapes outside `pack_root` or `project_root` are blocked.
// 4. Hardcoded MIME allowlist prevents Windows registry `.js`/`.mjs` mis-typing; asset CORS is scoped by `Sec-Fetch-Dest`.

import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { writeFileAtomicSync } from "./atomic-write.mjs";

export const SECRET_FILE_NAME = "preview-secret.key";
export const MAX_PREVIEW_FILE_BYTES = 25 * 1024 * 1024;
export const CAPABILITY_RE = /^[0-9a-f]{24}$/;
export const PACK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const PROJECT_ID_RE = /^[a-zA-Z0-9._-]{1,64}$/;

const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WIN_SHORTNAME_RE = /^[A-Z0-9_!#$%&'()\-@^`{}]+~\d+(?:\.|$)/i;
const ASSET_CORS_DESTS = new Set(["script", "style", "font", "image", "audio", "video"]);
const DOCUMENT_EXTS = new Set([".html", ".htm", ".svg"]);

export const SAFE_MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
});

export class PreviewSecurityError extends Error {
  constructor(message, status = 403) {
    super(message);
    this.name = "PreviewSecurityError";
    this.status = status;
  }
}

export class PreviewTooLargeError extends Error {
  constructor(message) {
    super(message);
    this.name = "PreviewTooLargeError";
    this.status = 413;
  }
}

export function defaultOmniKitStateDir(home = homedir()) {
  const envState = process.env.OMNIKIT_STATE_DIR;
  if (envState && envState.trim()) return resolve(envState.trim());
  return join(home, ".omnikit");
}

/**
 * Loads or atomically creates `~/.omnikit/cockpit/preview-secret.key` (binary compatible with Python `previews.py`).
 */
export function loadOrCreatePreviewSecret(stateDir = defaultOmniKitStateDir()) {
  if (stateDir) {
    const keyPath = join(stateDir, "cockpit", SECRET_FILE_NAME);
    try {
      if (existsSync(keyPath)) {
        const st = statSync(keyPath);
        if (st.isFile()) {
          const txt = readFileSync(keyPath, "ascii").trim();
          if (txt.length >= 32) {
            if (/^[0-9a-fA-F]+$/.test(txt) && txt.length % 2 === 0) {
              return Buffer.from(txt, "hex");
            }
            return Buffer.from(txt, "utf8");
          }
        }
      }
      mkdirSync(join(stateDir, "cockpit"), { recursive: true });
      const rawHex = randomBytes(32).toString("hex");
      writeFileAtomicSync(keyPath, `${rawHex}\n`, { mode: 0o600 });
      return Buffer.from(rawHex, "hex");
    } catch {
      // Fall through to ephemeral per-process secret if disk is unwritable.
    }
  }
  return createHash("sha256").update(`omnikit-preview-cap:${randomBytes(16).toString("hex")}`).digest();
}

export function previewCapability(secret, projectId, packId) {
  const key = Buffer.isBuffer(secret) ? secret : Buffer.from(String(secret ?? ""), "utf8");
  const msg = `${String(projectId ?? "").toLowerCase()}\0${String(packId ?? "")}`;
  return createHmac("sha256", key).update(msg, "utf8").digest("hex").slice(0, 24);
}

export function verifyCapability(secret, projectId, packId, rawCap) {
  const cap = String(rawCap ?? "");
  if (!CAPABILITY_RE.test(cap)) return false;
  const expected = previewCapability(secret, projectId, packId);
  const a = Buffer.from(cap, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export function injectCapabilityUrl(url, cap) {
  const raw = String(url ?? "");
  if (!raw || !raw.startsWith("/previews/") || !cap) return raw;
  const rest = raw.slice("/previews/".length);
  if (rest.startsWith(`${cap}/`)) return raw;
  return `/previews/${cap}/${rest}`;
}

export function attachCapabilitiesToSummary(summary, secret) {
  if (!summary || typeof summary !== "object") {
    return { packs: [], pending_count: 0, total_count: 0 };
  }
  const packs = Array.isArray(summary.packs) ? summary.packs : [];
  const outPacks = packs.map((pk) => {
    if (!pk || typeof pk !== "object") return pk;
    const pid = String(pk.project_id ?? "");
    const packId = String(pk.id ?? "");
    const cap = pid && packId ? previewCapability(secret, pid, packId) : "";
    const nextPk = { ...pk };
    if (nextPk.index_url && cap) {
      nextPk.index_url = injectCapabilityUrl(nextPk.index_url, cap);
    }
    if (Array.isArray(pk.items)) {
      nextPk.items = pk.items.map((it) => {
        if (!it || typeof it !== "object") return it;
        const nextIt = { ...it };
        if (nextIt.url && cap) {
          nextIt.url = injectCapabilityUrl(nextIt.url, cap);
        }
        return nextIt;
      });
    }
    return nextPk;
  });
  return {
    packs: outPacks,
    pending_count: Number.isFinite(Number(summary.pending_count)) ? Number(summary.pending_count) : outPacks.filter((p) => p?.status === "pending").length,
    total_count: Number.isFinite(Number(summary.total_count)) ? Number(summary.total_count) : outPacks.length,
  };
}

/**
 * Decorates a cockpit snapshot view with HTTP capability URLs (in-memory copy only; never mutates snapshot.json on disk).
 */
export function attachCapabilitiesToCockpitView(view, secret) {
  if (!view || typeof view !== "object") return view;
  const projects = Array.isArray(view.projects) ? view.projects : [];
  let pendingTotal = 0;
  let packTotal = 0;
  const nextProjects = projects.map((proj) => {
    if (!proj || typeof proj !== "object" || !proj.previews || typeof proj.previews !== "object") {
      return proj;
    }
    const nextPreviews = attachCapabilitiesToSummary(proj.previews, secret);
    pendingTotal += nextPreviews.pending_count;
    packTotal += nextPreviews.total_count;
    return { ...proj, previews: nextPreviews };
  });
  return {
    ...view,
    projects: nextProjects,
    previews_summary: {
      pending_count: pendingTotal,
      total_count: packTotal,
    },
  };
}

function normCasePath(p) {
  const abs = resolve(p);
  return process.platform === "win32" ? abs.toLowerCase() : abs;
}

export function isWithinPath(child, parent) {
  const c = normCasePath(child);
  const p = normCasePath(parent);
  if (c === p) return true;
  const rel = relative(p, c);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

function safeDecodeURIComponent(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    throw new PreviewSecurityError("預覽路徑編碼格式無效", 400);
  }
}

export function validateRelSegments(rawRel) {
  if (typeof rawRel !== "string") {
    throw new PreviewSecurityError("無效的預覽路徑", 400);
  }
  const rawLow = rawRel.toLowerCase();
  if (rawRel.includes("\\") || rawLow.includes("%5c") || rawLow.includes("%00") || rawRel.includes("\0")) {
    throw new PreviewSecurityError("預覽路徑包含禁用字元", 400);
  }

  const decoded = safeDecodeURIComponent(rawRel);
  if (decoded.includes("\\") || decoded.includes(":") || decoded.includes("\0")) {
    throw new PreviewSecurityError("預覽路徑包含禁用分隔符或磁碟機符號", 403);
  }
  for (let i = 0; i < decoded.length; i++) {
    const code = decoded.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new PreviewSecurityError("預覽路徑包含控制字元", 400);
    }
  }

  let doubleDec = decoded;
  try {
    doubleDec = decodeURIComponent(decoded);
  } catch {
    // Non-percent-encoded `%` in decoded text is fine if first decode was clean.
  }
  if (
    doubleDec !== decoded &&
    (doubleDec.includes("\\") || doubleDec.includes("..") || doubleDec.includes(":") || doubleDec.includes("\0"))
  ) {
    throw new PreviewSecurityError("預覽路徑疑似雙重編碼穿越", 403);
  }

  let stripped = decoded.replace(/^\/+|\/+$/g, "");
  if (!stripped) return ["index.html"];
  if (decoded.endsWith("/")) stripped = `${stripped}/index.html`;

  const segs = stripped.split("/");
  const out = [];
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") {
      throw new PreviewSecurityError("禁止相對上層或空路徑段", 403);
    }
    if (seg.startsWith(".")) {
      throw new PreviewSecurityError("禁止存取隱藏檔或點目錄", 403);
    }
    if (seg.endsWith(".") || seg.endsWith(" ") || seg.startsWith(" ")) {
      throw new PreviewSecurityError("禁止尾端點或首尾空白檔名", 403);
    }
    if (WIN_RESERVED_RE.test(seg) || WIN_SHORTNAME_RE.test(seg)) {
      throw new PreviewSecurityError("禁止存取系統保留或短檔名路徑", 403);
    }
    out.push(seg);
  }
  return out;
}

export function safeResolvePreviewFile(projectRoot, packRoot, rawRelPath) {
  const segs = validateRelSegments(rawRelPath);
  let projReal;
  let packReal;
  try {
    projReal = realpathSync(projectRoot);
    packReal = realpathSync(packRoot);
  } catch {
    const err = new Error("找不到預覽目錄");
    err.code = "ENOENT";
    throw err;
  }

  const projStat = statSync(projReal);
  const packStat = statSync(packReal);
  if (!projStat.isDirectory() || !packStat.isDirectory() || !isWithinPath(packReal, projReal) || normCasePath(packReal) === normCasePath(projReal)) {
    throw new PreviewSecurityError("預覽包根目錄超出專案邊界", 403);
  }

  let cur = packReal;
  for (const seg of segs) {
    cur = join(cur, seg);
    let stepReal;
    try {
      stepReal = realpathSync(cur);
    } catch {
      const err = new Error(`找不到預覽檔案：${segs.join("/")}`);
      err.code = "ENOENT";
      throw err;
    }
    if (!isWithinPath(stepReal, packReal)) {
      throw new PreviewSecurityError("偵測到越界符號連結或目錄聯結", 403);
    }
  }

  const targetReal = realpathSync(cur);
  if (!isWithinPath(targetReal, packReal)) {
    throw new PreviewSecurityError("預覽檔案超出預覽包邊界", 403);
  }
  const targetStat = statSync(targetReal);
  if (!targetStat.isFile()) {
    const err = new Error("目標不是一般檔案");
    err.code = "ENOENT";
    throw err;
  }

  const ext = extname(targetReal).toLowerCase();
  const mime = SAFE_MIME_TYPES[ext];
  if (!mime) {
    throw new PreviewSecurityError(`不允許託管的預覽副檔名：${ext || "(無)"}`, 403);
  }
  if (targetStat.size > MAX_PREVIEW_FILE_BYTES) {
    throw new PreviewTooLargeError(`預覽檔案超過 ${Math.floor(MAX_PREVIEW_FILE_BYTES / (1024 * 1024))} MB 上限`);
  }

  return {
    filePath: targetReal,
    mime,
    isDocument: DOCUMENT_EXTS.has(ext),
    isSvg: ext === ".svg",
  };
}

export function buildPreviewHeaders({
  isDocument,
  isSvg = false,
  packUrlPrefix = "",
  cockpitOrigin = "",
  allowGoogleFonts = false,
  reqOrigin = "",
  secFetchDest = "",
} = {}) {
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
  };
  const dest = String(secFetchDest ?? "").trim().toLowerCase();
  const originLow = String(reqOrigin ?? "").trim().toLowerCase();

  const treatAsAsset = !isDocument || (isSvg && ASSET_CORS_DESTS.has(dest));
  if (!treatAsAsset) {
    headers["Cross-Origin-Resource-Policy"] = "same-origin";
    if (packUrlPrefix && cockpitOrigin) {
      const styleExtra = allowGoogleFonts ? " https://fonts.googleapis.com" : "";
      const fontExtra = allowGoogleFonts ? " https://fonts.gstatic.com" : "";
      headers["Content-Security-Policy"] =
        "sandbox allow-scripts allow-forms allow-modals; " +
        "default-src 'none'; " +
        `script-src ${packUrlPrefix} 'unsafe-inline' blob:; ` +
        `style-src ${packUrlPrefix} 'unsafe-inline'${styleExtra}; ` +
        `img-src ${packUrlPrefix} data: blob:; ` +
        `font-src ${packUrlPrefix} data:${fontExtra}; ` +
        `media-src ${packUrlPrefix} data: blob:; ` +
        "connect-src 'none'; " +
        "frame-src 'none'; " +
        "object-src 'none'; " +
        "form-action 'none'; " +
        `base-uri ${packUrlPrefix}; ` +
        `frame-ancestors ${cockpitOrigin}`;
    } else {
      headers["Content-Security-Policy"] = "sandbox; default-src 'none'; frame-ancestors 'none'";
    }
    return headers;
  }

  headers["Content-Security-Policy"] = "sandbox; default-src 'none'";
  if (ASSET_CORS_DESTS.has(dest)) {
    headers["Cross-Origin-Resource-Policy"] = "cross-origin";
    headers.Vary = "Origin, Sec-Fetch-Dest";
    if (originLow === "null") {
      headers["Access-Control-Allow-Origin"] = "*";
    }
  } else {
    headers["Cross-Origin-Resource-Policy"] = "same-origin";
  }
  return headers;
}

export function isPreviewPath(pathname) {
  return pathname === "/previews" || pathname.startsWith("/previews/");
}

export function isPreviewReferer(headers) {
  const raw = String(headers?.referer ?? headers?.Referer ?? "").trim();
  if (!raw) return false;
  try {
    const parsed = new URL(raw);
    return isPreviewPath(parsed.pathname);
  } catch {
    return false;
  }
}

export function allowedPreviewHosts(port, tailscaleIp = null) {
  const p = String(port);
  const hosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`, `[::1]:${p}`]);
  if (tailscaleIp) {
    hosts.add(`${String(tailscaleIp).trim().toLowerCase()}:${p}`);
  }
  return hosts;
}

export function parsePreviewRequestPath(rawPathname) {
  if (!rawPathname || !rawPathname.startsWith("/previews/")) return null;
  const rest = rawPathname.slice("/previews/".length);
  const parts = rest.split("/");
  if (parts.length < 3) return null;
  const rawCap = parts[0];
  let pid;
  let packId;
  try {
    pid = decodeURIComponent(parts[1]).trim();
    packId = decodeURIComponent(parts[2]).trim();
  } catch {
    throw new PreviewSecurityError("預覽路徑編碼格式無效", 400);
  }
  const rawRel = parts.length > 3 ? parts.slice(3).join("/") : "index.html";
  return { rawCap, pid, packId, rawRel };
}

export function sendPreviewBytes(res, status, bodyBuf, contentType, headers, headOnly = false) {
  res.writeHead(status, {
    "Content-Type": contentType,
    "Content-Length": bodyBuf.length,
    ...headers,
  });
  res.end(headOnly ? undefined : bodyBuf);
}

export function sendPreviewError(res, status, message, headOnly = false) {
  const errHeaders = buildPreviewHeaders({ isDocument: true });
  const body = Buffer.from(JSON.stringify({ ok: false, error: String(message || "不支援或無效的預覽請求") }), "utf8");
  sendPreviewBytes(res, status, body, "application/json; charset=utf-8", errHeaders, headOnly);
}

/**
 * Resolves a registered project & pack directory from the current snapshot allowlist.
 * Never serves directories outside registered `projects[].previews.packs[]`.
 */
export function resolveSnapshotPreviewPack(snap, pid, packId) {
  const projects = Array.isArray(snap?.projects) ? snap.projects : [];
  const proj = projects.find((p) => p && String(p.id ?? "").toLowerCase() === String(pid ?? "").toLowerCase());
  if (!proj || !proj.local_available || typeof proj.path !== "string" || !proj.path.trim()) {
    return null;
  }
  const canonPid = String(proj.id);
  const projRoot = resolve(proj.path.trim());
  const packs = Array.isArray(proj.previews?.packs) ? proj.previews.packs : [];
  const pack = packs.find((pk) => pk && String(pk.id ?? "") === packId);
  if (!pack || typeof pack.rel_dir !== "string" || !pack.rel_dir.trim()) {
    return null;
  }
  // Ensure rel_dir itself has no traversal or absolute path.
  const relDir = pack.rel_dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!relDir || relDir.includes(":") || relDir.split("/").some((s) => !s || s === "." || s === "..")) {
    return null;
  }
  const packRoot = resolve(projRoot, relDir);
  return { projRoot, canonPid, projName: String(proj.name || canonPid), packRoot, pack };
}

export async function servePreviewHttpRequest(req, res, { reader, secret, port, tailscaleIp = null, headOnly = false }) {
  const host = String(req.headers?.host ?? "").trim().toLowerCase();
  const allowed = allowedPreviewHosts(port, tailscaleIp);
  if (!host || !allowed.has(host)) {
    return sendPreviewError(res, 403, "無效的 Host 標頭", headOnly);
  }

  const rawPathname = String(req.url ?? "/").split("?")[0];
  let parsed;
  try {
    parsed = parsePreviewRequestPath(rawPathname);
  } catch (err) {
    return sendPreviewError(res, err instanceof PreviewSecurityError ? err.status : 400, err.message, headOnly);
  }
  if (!parsed) {
    return sendPreviewError(res, 404, "找不到預覽資源", headOnly);
  }

  const { rawCap, pid, packId, rawRel } = parsed;
  if (!CAPABILITY_RE.test(rawCap) || !PROJECT_ID_RE.test(pid) || !PACK_ID_RE.test(packId)) {
    return sendPreviewError(res, 404, "找不到預覽資源", headOnly);
  }
  if (!verifyCapability(secret, pid, packId, rawCap)) {
    return sendPreviewError(res, 404, "找不到預覽資源", headOnly);
  }

  try {
    const snap = await reader.read();
    const resolved = resolveSnapshotPreviewPack(snap, pid, packId);
    if (!resolved) {
      return sendPreviewError(res, 404, "找不到已登記的預覽包", headOnly);
    }
    const { projRoot, canonPid, packRoot, pack } = resolved;
    if (!verifyCapability(secret, canonPid, packId, rawCap)) {
      return sendPreviewError(res, 404, "找不到預覽資源", headOnly);
    }

    const { filePath, mime, isDocument, isSvg } = safeResolvePreviewFile(projRoot, packRoot, rawRel);
    const body = headOnly ? Buffer.alloc(0) : readFileSync(filePath);
    const contentLen = headOnly ? statSync(filePath).size : body.length;
    const cockpitOrigin = `http://${host}`;
    const canonCap = previewCapability(secret, canonPid, packId);
    const packUrlPrefix = `${cockpitOrigin}/previews/${canonCap}/${encodeURIComponent(canonPid)}/${encodeURIComponent(packId)}/`;
    const headers = buildPreviewHeaders({
      isDocument,
      isSvg,
      packUrlPrefix,
      cockpitOrigin,
      allowGoogleFonts: Boolean(pack.allow_google_fonts),
      reqOrigin: String(req.headers?.origin ?? ""),
      secFetchDest: String(req.headers?.["sec-fetch-dest"] ?? ""),
    });
    res.writeHead(200, {
      "Content-Type": mime,
      "Content-Length": contentLen,
      ...headers,
    });
    res.end(headOnly ? undefined : body);
  } catch (err) {
    if (err instanceof PreviewSecurityError) {
      return sendPreviewError(res, err.status, err.message, headOnly);
    }
    if (err instanceof PreviewTooLargeError) {
      return sendPreviewError(res, 413, err.message, headOnly);
    }
    if (err?.code === "ENOENT") {
      return sendPreviewError(res, 404, err.message || "找不到預覽檔案", headOnly);
    }
    return sendPreviewError(res, 500, "讀取預覽資源失敗", headOnly);
  }
}
