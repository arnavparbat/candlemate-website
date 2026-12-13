import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import {
  bumpSessionVersion,
  createAdminSessionToken,
  getAdminCookieName,
  getAdminCookieOptions,
  requireAdmin,
} from "@/lib/auth";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getAdminPasswordHash, persistAdminPasswordHash } from "@/lib/settings";

export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const ip = getClientIp(req);
  const limit = await checkRateLimit(`admin_chpw:${ip}`, 5, 15 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  try {
    const body = await req.json().catch(() => ({}));
    const currentPassword = typeof body?.currentPassword === "string" ? body.currentPassword : "";
    const newPassword = typeof body?.newPassword === "string" ? body.newPassword : "";

    let existingHash: string | null = null;
    try {
      existingHash = await getAdminPasswordHash();
    } catch {
      return NextResponse.json(
        { error: "Authentication service unavailable." },
        { status: 503 }
      );
    }

    if (!existingHash) {
      return NextResponse.json({ error: "Admin password is not configured." }, { status: 503 });
    }

    const matches = await bcrypt.compare(currentPassword, existingHash);
    if (!matches) {
      return NextResponse.json({ error: "Current password is incorrect" }, { status: 401 });
    }

    if (newPassword.length < 8 || newPassword.length > 128) {
      return NextResponse.json(
        { error: "New password must be 8–128 characters" },
        { status: 400 }
      );
    }

    const newHash = await bcrypt.hash(newPassword, 10);
    const persisted = await persistAdminPasswordHash(newHash);
    if (!persisted) {
      return NextResponse.json(
        {
          error:
            "Cannot persist password change without Supabase service-role storage in production.",
        },
        { status: 500 }
      );
    }

    // Revoke all previous sessions and issue a fresh cookie for the current admin
    await bumpSessionVersion();
    const newToken = await createAdminSessionToken();
    const res = NextResponse.json({ ok: true });
    res.cookies.set(getAdminCookieName(), newToken, getAdminCookieOptions());
    return res;
  } catch (err: any) {
    console.error("[Admin Change Password Error]", err?.message || err);
    return NextResponse.json({ error: "Could not update password." }, { status: 500 });
  }
}
