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
