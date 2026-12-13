import { NextResponse } from "next/server";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { timingSafeEqualStrings } from "@/lib/security";
import { getSupabaseAdmin } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const limit = await checkRateLimit(`internal_purge:${ip}`, 10, 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret || cronSecret.length < 16) {
    console.error("[Internal Purge] CRON_SECRET is not configured.");
    return NextResponse.json(
      { error: "Purge endpoint is not configured." },
      { status: 503 }
    );
  }

  const authHeader = req.headers.get("authorization") || "";
  if (!authHeader.startsWith("Bearer ")) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const providedToken = authHeader.slice("Bearer ".length).trim();
  if (!timingSafeEqualStrings(providedToken, cronSecret)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const admin = getSupabaseAdmin();
  if (!admin) {
    return NextResponse.json(
      { error: "Database service-role client is not configured." },
      { status: 503 }
    );
  }

  try {
    const { data, error } = await admin.rpc("purge_expired_orders");
    if (error) {
      console.error("[Internal Purge] RPC failed:", error.message);
      return NextResponse.json({ error: "Purge operation failed." }, { status: 500 });
    }

    const row = Array.isArray(data) ? data[0] : data;
    const deletedPendingCount = Number(row?.deleted_pending_count) || 0;
    const anonymizedCount = Number(row?.anonymized_count) || 0;

    return NextResponse.json({
      ok: true,
      deletedPendingCount,
      anonymizedCount,
    });
  } catch (err: any) {
    console.error("[Internal Purge] Unexpected error:", err?.message || err);
    return NextResponse.json({ error: "Purge operation failed." }, { status: 500 });
  }
}
