import { createHash, timingSafeEqual } from "node:crypto";

export const AUTH_COOKIE_NAME = "what_ai_do_token";

export function constantTimeEquals(a: string, b: string): boolean {
  // Compare fixed-length SHA-256 digests to avoid length-dependent timing leaks
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(";");
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function extractBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization");
  if (!auth) return null;
  const match = auth.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

export function isAuthorizedRequest(req: Request, authToken?: string): boolean {
  if (!authToken) return true;

  const bearer = extractBearerToken(req);
  if (bearer && constantTimeEquals(bearer, authToken)) {
    return true;
  }

  const cookieToken = parseCookie(req.headers.get("cookie"), AUTH_COOKIE_NAME);
  if (cookieToken && constantTimeEquals(cookieToken, authToken)) {
    return true;
  }

  return false;
}

export function buildAuthCookieHeader(req: Request, token: string): string {
  const url = new URL(req.url);
  const forwardedProto = req.headers.get("x-forwarded-proto");
  const isHttps = url.protocol === "https:" || forwardedProto === "https";
  const attrs = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (isHttps) {
    attrs.push("Secure");
  }
  return attrs.join("; ");
}
