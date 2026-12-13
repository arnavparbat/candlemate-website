import { NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { trackOrders } from "@/lib/track";

export const dynamic = "force-dynamic";

async function handleTrack(req: Request, rawQuery: string) {
  const ip = getClientIp(req);
  const limit = checkRateLimit(`track:${ip}`, 20, 5 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  const query = rawQuery.trim();
  if (!query) {
    return NextResponse.json(
      { error: "Please provide an Order ID or 10-digit Phone Number." },
      { status: 400 }
    );
  }

  const isAdmin = await isAdminAuthenticated(req);
  const result = await trackOrders(query, isAdmin);
  return NextResponse.json(result);
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const query = searchParams.get("q") || searchParams.get("id") || searchParams.get("phone") || "";
    return await handleTrack(req, query);
  } catch (err: any) {
    console.error("Order tracking API error:", err);
    return NextResponse.json(
      { error: "An error occurred while tracking the order." },
      { status: 500 }
    );
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => ({}));
    const query = String(body.query || body.id || body.phone || "");
    return await handleTrack(req, query);
  } catch (err: any) {
    console.error("Order tracking API error:", err);
    return NextResponse.json(
      { error: "An error occurred while tracking the order." },
      { status: 500 }
    );
  }
}
