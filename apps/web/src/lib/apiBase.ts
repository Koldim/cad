/**
 * Resolve gateway HTTP/WS URLs.
 * Rewrite hostname to match the page host so cookies stay same-site
 * (localhost vs 127.0.0.1 are different sites for SameSite).
 */

const DEFAULT_HTTP = "http://localhost:3001";
const DEFAULT_WS = "ws://localhost:3001/ws";

function rewriteHost(raw: string, pageHost: string): string {
  try {
    const u = new URL(raw);
    if (
      (u.hostname === "localhost" || u.hostname === "127.0.0.1") &&
      (pageHost === "localhost" || pageHost === "127.0.0.1")
    ) {
      u.hostname = pageHost;
    }
    // strip trailing slash for HTTP base
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw.replace(/\/$/, "");
  }
}

export function gatewayHttp(): string {
  const fromEnv = import.meta.env.PUBLIC_GATEWAY_HTTP ?? DEFAULT_HTTP;
  if (typeof window === "undefined") return fromEnv.replace(/\/$/, "");
  return rewriteHost(fromEnv, window.location.hostname);
}

export function gatewayWs(): string {
  const fromEnv = import.meta.env.PUBLIC_WS_URL ?? DEFAULT_WS;
  if (typeof window === "undefined") return fromEnv;
  return rewriteHost(fromEnv, window.location.hostname);
}

const TOKEN_KEY = "cad_access_token";

/** Prefer localStorage (survives reload + tab close); migrate legacy sessionStorage. */
export function readAccessToken(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const fromLocal = localStorage.getItem(TOKEN_KEY);
    if (fromLocal) return fromLocal;
    const legacy = sessionStorage.getItem(TOKEN_KEY);
    if (legacy) {
      localStorage.setItem(TOKEN_KEY, legacy);
      sessionStorage.removeItem(TOKEN_KEY);
      return legacy;
    }
  } catch {
    /* private mode */
  }
  return null;
}

export function writeAccessToken(token: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (token) {
      localStorage.setItem(TOKEN_KEY, token);
    } else {
      localStorage.removeItem(TOKEN_KEY);
    }
    sessionStorage.removeItem(TOKEN_KEY);
  } catch {
    /* private mode */
  }
}

/** Cookie + Bearer: Bearer covers localhost↔127.0.0.1 SameSite gaps. */
export function authHeaders(extra?: HeadersInit): HeadersInit {
  const h = new Headers(extra);
  const token = readAccessToken();
  if (token) h.set("Authorization", `Bearer ${token}`);
  return h;
}
