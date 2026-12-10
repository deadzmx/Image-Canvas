import type { MiddlewareHandler } from "hono";
import { errorResponse } from "./errors.js";

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);
const extraAllowedHosts = new Set(
  (process.env.ALLOWED_HOSTS ?? "")
    .split(",")
    .map((value) => normalizeAllowedHost(value))
    .filter((value): value is string => Boolean(value))
);

function normalizeAllowedHost(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  try {
    return new URL(trimmed.includes("://") ? trimmed : `http://${trimmed}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Rejects browser requests whose Host is not this machine by default. Binding to 127.0.0.1 is
 * not enough: DNS rebinding can resolve an attacker domain to loopback while keeping a matching
 * Origin/Host pair. Set ALLOWED_HOSTS for reverse-proxy or LAN deployments.
 */
export const originGuard: MiddlewareHandler = async (c, next) => {
  if (!isAllowedRequestHost(c.req.raw)) {
    return c.json(errorResponse("forbidden_host", "Requests from this host are not allowed."), 403);
  }

  if (SAFE_METHODS.has(c.req.method) || isAllowedRequestOrigin(c.req.raw)) {
    return next();
  }

  return c.json(errorResponse("forbidden_origin", "Requests from this origin are not allowed."), 403);
};

/**
 * Same rule as `originGuard` without the safe-method exemption. WebSocket handshakes are GET
 * requests, so the upgrade route has to opt in explicitly.
 */
export const strictOriginGuard: MiddlewareHandler = async (c, next) => {
  if (!isAllowedRequestHost(c.req.raw) || !isAllowedRequestOrigin(c.req.raw)) {
    return c.json(errorResponse("forbidden_origin", "Requests from this host/origin are not allowed."), 403);
  }

  return next();
};

function isAllowedRequestHost(request: Request): boolean {
  const host = request.headers.get("host")?.trim().toLowerCase();
  if (!host) {
    // Internal app.request()/HTTP-1.0 callers have no Host and no browser Origin. Browsers
    // always send Host, so allowing this does not reopen the DNS-rebinding path.
    return request.headers.get("origin") === null;
  }

  const hostname = hostnameFromHostHeader(host);
  if (!hostname) {
    return false;
  }

  return LOOPBACK_HOSTNAMES.has(hostname) || extraAllowedHosts.has(hostname);
}

function hostnameFromHostHeader(host: string): string | undefined {
  try {
    return new URL(`http://${host}`).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

export function isAllowedRequestOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) {
    return true;
  }

  let originUrl: URL;
  try {
    originUrl = new URL(origin);
  } catch {
    return false;
  }

  if (!originUrl.host) {
    return false;
  }

  const originHostname = originUrl.hostname.toLowerCase();
  if (LOOPBACK_HOSTNAMES.has(originHostname) || extraAllowedHosts.has(originHostname)) {
    return true;
  }

  const host = request.headers.get("host")?.trim().toLowerCase();
  return Boolean(host) && originUrl.host.toLowerCase() === host;
}
