// HTTP origin, host (DNS-rebinding), and CSRF custom-header validation for `/api/invoke/*`.

function normalizeHost(raw) {
  return String(raw ?? "").trim().toLowerCase();
}

function allowedHostSet(port, tailscaleIp) {
  const p = String(port);
  const hosts = new Set([
    `127.0.0.1:${p}`,
    `localhost:${p}`,
    `[::1]:${p}`,
  ]);
  if (tailscaleIp) {
    hosts.add(`${String(tailscaleIp).trim().toLowerCase()}:${p}`);
  }
  return hosts;
}

/**
 * Validates that an `/api/invoke/*` POST request is same-origin / non-CSRF and not DNS-rebound.
 * - Requires custom header `X-DeskCat-Invoke: 1` (forces CORS preflight; server never grants OPTIONS).
 * - Requires `Host` header to match loopback or the active Tailscale bind address on the current port.
 * - When `Origin` is present, requires exact `http://<allowedHost>` match.
 * - When `Sec-Fetch-Site` is present, allows only `same-origin` or `none`.
 */
export function validateInvokeRequest(headers, { port, tailscaleIp = null }) {
  const h = headers || {};
  const invokeHdr = String(h["x-deskcat-invoke"] ?? "").trim();
  if (invokeHdr !== "1") {
    return { ok: false, status: 403, error: "forbidden: missing X-DeskCat-Invoke header" };
  }

  const allowedHosts = allowedHostSet(port, tailscaleIp);
  const host = normalizeHost(h.host);
  if (!host || !allowedHosts.has(host)) {
    return { ok: false, status: 403, error: "forbidden: invalid Host header" };
  }

  const origin = String(h.origin ?? "").trim();
  if (origin) {
    let parsed;
    try {
      parsed = new URL(origin);
    } catch {
      return { ok: false, status: 403, error: "forbidden: invalid Origin header" };
    }
    const originHost = normalizeHost(parsed.host);
    if (parsed.protocol !== "http:" || !allowedHosts.has(originHost)) {
      return { ok: false, status: 403, error: "forbidden: cross-origin invoke blocked" };
    }
  }

  const fetchSite = String(h["sec-fetch-site"] ?? "").trim().toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return { ok: false, status: 403, error: "forbidden: cross-site fetch blocked" };
  }

  return { ok: true };
}

/**
 * Safely decodes the command segment of `/api/invoke/<cmd>` without throwing `URIError`
 * on malformed percent-encoding (e.g. `%E0%A4%A`).
 */
export function decodeInvokeCommand(pathname) {
  const prefix = "/api/invoke/";
  if (typeof pathname !== "string" || !pathname.startsWith(prefix)) {
    return { ok: false, status: 404, error: "not found" };
  }
  const raw = pathname.slice(prefix.length);
  let cmd;
  try {
    cmd = decodeURIComponent(raw);
  } catch {
    return { ok: false, status: 400, error: "bad request: malformed URL encoding" };
  }
  if (!cmd) {
    return { ok: false, status: 400, error: "bad request: missing invoke command" };
  }
  return { ok: true, cmd };
}

/**
 * Parses the body of `POST /api/invoke/<cmd>`: empty means `{}`, anything else must be a JSON object.
 * A broken or truncated body used to be treated as `{}`, so a state-changing command still ran with every
 * argument missing (`set_auto_relay_enabled` read `enabled` as false and switched auto-relay off).
 */
export function parseInvokeBody(raw) {
  const text = typeof raw === "string" ? raw : "";
  if (!text.trim()) return { ok: true, args: {} };
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, status: 400, error: "bad request: body is not valid JSON" };
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, status: 400, error: "bad request: body must be a JSON object" };
  }
  return { ok: true, args: value };
}

/**
 * Wraps an async HTTP request handler so any unhandled sync throw or rejected promise
 * returns HTTP 500 cleanly instead of crashing the Node.js process.
 */
export function wrapSafeRequestHandler(handler, { onError } = {}) {
  return (req, res) => {
    Promise.resolve()
      .then(() => handler(req, res))
      .catch((err) => {
        try {
          onError?.(err, req);
        } catch {}
        try {
          if (!res.headersSent) {
            const body = Buffer.from("internal error", "utf8");
            res.writeHead(500, {
              "Content-Type": "text/plain; charset=utf-8",
              "Content-Length": body.length,
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
            });
            res.end(body);
          } else if (!res.writableEnded) {
            res.end();
          }
        } catch {}
      });
  };
}
