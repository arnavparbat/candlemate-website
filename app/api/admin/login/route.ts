import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { createAdminSessionToken, getAdminCookieName, getAdminCookieOptions } from "@/lib/auth";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getAdminPasswordHash } from "@/lib/settings";

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const limit = await checkRateLimit(`admin_login:${ip}`, 8, 15 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const password = typeof body?.password === "string" ? body.password : "";
    if (!password || password.length > 128) {
      return NextResponse.json({ error: "Incorrect password" }, { status: 401 });
    }

    let hash: string | null = null;
    try {
      hash = await getAdminPasswordHash();
    } catch (err: any) {
      console.error("[Admin Login] Store settings lookup failed:", err?.message || err);
      return NextResponse.json(
        { error: "Authentication service temporarily unavailable." },
        { status: 503 }
      );
    }

    if (!hash) {
      console.error("[Admin Login] No admin password hash configured.");
      return NextResponse.json(
        { error: "Admin authentication is not configured." },
        { status: 503 }
      );
    }

    const matches = await bcrypt.compare(password, hash);
    if (!matches) {
      return NextResponse.json({ error: "Incorrect password" }, { status: 401 });
    }

    const token = await createAdminSessionToken();
    const res = NextResponse.json({ ok: true });
    res.cookies.set(getAdminCookieName(), token, getAdminCookieOptions());
    return res;
  } catch (err: any) {
    console.error("[Admin Login Error]", err?.message || err);
    return NextResponse.json({ error: "Authentication error" }, { status: 500 });
  }
}
