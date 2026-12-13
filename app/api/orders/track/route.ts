import { NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { trackOrders } from "@/lib/track";

export const dynamic = "force-dynamic";

async function handleTrack(
  req: Request,
  rawId: string,
  rawLast4: string,
  rawToken: string
) {
  const ip = getClientIp(req);
  const limit = await checkRateLimit(`track:${ip}`, 20, 5 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  const isAdmin = await isAdminAuthenticated(req);
  const orderId = rawId.trim();
  const phoneLast4 = rawLast4.replace(/\D/g, "");
  const trackingToken = rawToken.trim();

  if (!orderId) {
    return NextResponse.json(
      { error: "Please enter your Order ID." },
      { status: 400 }
    );
  }

  if (!isAdmin && phoneLast4.length !== 4 && trackingToken.length < 16) {
    return NextResponse.json(
      { error: "Please enter your Order ID and the last 4 digits of your phone number." },
      { status: 400 }
    );
  }

  const result = await trackOrders(
    {
      orderId,
      phoneLast4,
      trackingToken,
      query: orderId,
    },
    isAdmin
  );
  return NextResponse.json(result);
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url);
    const id =
      searchParams.get("id") ||
      searchParams.get("orderId") ||
      searchParams.get("q") ||
      searchParams.get("phone") ||
      "";
    const last4 = searchParams.get("last4") || searchParams.get("phoneLast4") || "";
    const token = searchParams.get("token") || searchParams.get("trackingToken") || "";
    return await handleTrack(req, id, last4, token);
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
    const id = String(body.id || body.orderId || body.query || body.phone || "");
    const last4 = String(body.last4 || body.phoneLast4 || "");
    const token = String(body.token || body.trackingToken || "");
    return await handleTrack(req, id, last4, token);
  } catch (err: any) {
    console.error("Order tracking API error:", err);
    return NextResponse.json(
      { error: "An error occurred while tracking the order." },
      { status: 500 }
    );
  }
}
