import { NextRequest, NextResponse } from "next/server";

const SESSION_TTL_SECONDS = 60 * 60 * 12; // 12 hours

declare global {
  var __candlemateDevSessionSecret: string | undefined;
  var __candlemateDevSessionVersion: number | undefined;
}

export function getAdminCookieName(): string {
  return process.env.NODE_ENV === "production"
    ? "__Host-candlemate_admin"
    : "candlemate_admin";
}

function getSessionSecret(): string | null {
  const envSecret = (process.env.SESSION_SECRET || "").trim();
  if (envSecret.length >= 32) {
    return envSecret;
  }

  if (process.env.NODE_ENV === "production") {
    return null;
  }

  // Ephemeral random secret for local development only when SESSION_SECRET is unset
  if (!globalThis.__candlemateDevSessionSecret) {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    globalThis.__candlemateDevSessionSecret = Array.from(bytes, (b) =>
      b.toString(16).padStart(2, "0")
    ).join("");
  }
  return globalThis.__candlemateDevSessionSecret;
}

function getSupabaseRestConfig(): { url: string; serviceKey: string } | null {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "")
    .trim()
    .replace(/\/rest\/v1\/?$/, "")
    .replace(/\/$/, "");
  const serviceKey = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (
    !url ||
    !url.startsWith("https://") ||
    url.includes("your-project-id") ||
    url.includes("placeholder") ||
    serviceKey.length < 20 ||
    serviceKey.includes("your-supabase")
  ) {
    return null;
  }
  return { url, serviceKey };
}

/**
 * Fetches the authoritative admin session version from Supabase store_settings.
 * Returns null if Supabase fails (fail closed) so stolen/revoked tokens cannot bypass auth.
 */
export async function getSessionVersion(): Promise<number | null> {
  const sb = getSupabaseRestConfig();
  if (!sb) {
    return globalThis.__candlemateDevSessionVersion ?? 1;
  }

  try {
    const res = await fetch(
      `${sb.url}/rest/v1/store_settings?key=eq.session_version&select=value`,
      {
        method: "GET",
        headers: {
          apikey: sb.serviceKey,
          Authorization: `Bearer ${sb.serviceKey}`,
        },
        cache: "no-store",
      }
    );

    if (!res.ok) {
      return null;
    }

    const rows = (await res.json()) as Array<{ value?: unknown }>;
    if (!Array.isArray(rows) || rows.length === 0) {
      return 1;
    }

    const ver = Number(rows[0]?.value);
    return Number.isInteger(ver) && ver >= 1 ? ver : 1;
  } catch {
    return null;
  }
}

/**
 * Increments the admin session version to immediately revoke all previously issued tokens.
 */
export async function bumpSessionVersion(): Promise<number | null> {
  const current = (await getSessionVersion()) ?? 1;
  const nextVer = current + 1;

  const sb = getSupabaseRestConfig();
  if (!sb) {
    globalThis.__candlemateDevSessionVersion = nextVer;
    return nextVer;
  }

  try {
    const res = await fetch(`${sb.url}/rest/v1/store_settings`, {
      method: "POST",
      headers: {
        apikey: sb.serviceKey,
        Authorization: `Bearer ${sb.serviceKey}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates",
      },
      body: JSON.stringify({
        key: "session_version",
        value: nextVer,
        updated_at: new Date().toISOString(),
      }),
    });

    return res.ok ? nextVer : null;
  } catch {
    return null;
  }
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function fromBase64Url(str: string): Uint8Array | null {
  try {
    const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((str.length + 3) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

export interface AdminSessionPayload {
  sub: "admin";
  iat: number;
  exp: number;
  jti: string;
  ver: number;
}

/**
 * Creates an HMAC-SHA256 signed admin session token bound to the current session version.
 */
export async function createAdminSessionToken(): Promise<string> {
  const secret = getSessionSecret();
  if (!secret) {
    throw new Error("SESSION_SECRET (32+ characters) must be configured in production.");
  }

  const ver = await getSessionVersion();
  if (ver === null) {
    throw new Error("Could not resolve session version.");
  }

  const now = Math.floor(Date.now() / 1000);
  const jtiBytes = new Uint8Array(16);
  crypto.getRandomValues(jtiBytes);
  const jti = Array.from(jtiBytes, (b) => b.toString(16).padStart(2, "0")).join("");

  const payload: AdminSessionPayload = {
    sub: "admin",
    iat: now,
    exp: now + SESSION_TTL_SECONDS,
    jti,
    ver,
  };

  const payloadB64 = toBase64Url(new TextEncoder().encode(JSON.stringify(payload)));
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigB64 = toBase64Url(new Uint8Array(sig));

  return `${payloadB64}.${sigB64}`;
}

/**
 * Verifies an HMAC-SHA256 signed admin session token and checks active session_version.
 */
export async function verifyAdminSessionToken(
  token?: string | null
): Promise<AdminSessionPayload | null> {
  if (!token || typeof token !== "string") return null;
  const secret = getSessionSecret();
  if (!secret) return null;

  const parts = token.split(".");
  if (parts.length !== 2) return null;

  const [payloadB64, sigB64] = parts;
  const sigBytes = fromBase64Url(sigB64);
  if (!sigBytes) return null;

  try {
    const key = await importHmacKey(secret);
    const valid = await crypto.subtle.verify(
      "HMAC",
      key,
      sigBytes.buffer as ArrayBuffer,
      new TextEncoder().encode(payloadB64)
    );
    if (!valid) return null;

    const payloadBytes = fromBase64Url(payloadB64);
    if (!payloadBytes) return null;

    const parsed = JSON.parse(new TextDecoder().decode(payloadBytes)) as AdminSessionPayload;
    const now = Math.floor(Date.now() / 1000);

    if (
      parsed.sub !== "admin" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= now ||
      typeof parsed.jti !== "string" ||
      typeof parsed.ver !== "number"
    ) {
      return null;
    }

    const activeVersion = await getSessionVersion();
    if (activeVersion === null || parsed.ver !== activeVersion) {
      return null;
    }

    return parsed;
  } catch {
    return null;
  }
}

export function extractAdminCookie(req: Request | NextRequest): string | null {
  const isProd = process.env.NODE_ENV === "production";

  if ("cookies" in req && typeof req.cookies?.get === "function") {
    const hostCookie = req.cookies.get("__Host-candlemate_admin")?.value;
    if (hostCookie) return hostCookie;
    return isProd ? null : req.cookies.get("candlemate_admin")?.value || null;
  }

  const cookieHeader = req.headers.get("cookie") || "";
  if (!cookieHeader) return null;

  for (const part of cookieHeader.split(";")) {
    const eqIdx = part.indexOf("=");
    if (eqIdx === -1) continue;
    const name = part.slice(0, eqIdx).trim();
    const val = part.slice(eqIdx + 1).trim();
    if (name === "__Host-candlemate_admin") {
      return decodeURIComponent(val);
    }
    if (!isProd && name === "candlemate_admin") {
      return decodeURIComponent(val);
    }
  }
  return null;
}

export async function isAdminAuthenticated(req: Request | NextRequest): Promise<boolean> {
  const token = extractAdminCookie(req);
  const verified = await verifyAdminSessionToken(token);
  return verified !== null;
}

/**
 * Route guard for API handlers. Returns NextResponse (401) if unauthorized, or null if authorized.
 */
export async function requireAdmin(req: Request | NextRequest): Promise<NextResponse | null> {
  const ok = await isAdminAuthenticated(req);
  if (!ok) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  return null;
}

export function getAdminCookieOptions(maxAge = SESSION_TTL_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "strict" as const,
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge,
  };
}
