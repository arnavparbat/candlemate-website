import { NextResponse } from "next/server";
import { createCashfreeOrder, getCashfreeConfig } from "@/lib/cashfree";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  generateOrderId,
  generateTrackingToken,
  getAppOrigin,
  validateCustomerInput,
  verifyTurnstileToken,
} from "@/lib/security";
import { buildVerifiedOrderItems } from "@/lib/settings";
import { getStore, saveStore } from "@/lib/store";
import { isSupabaseAdminConfigured, insertOrderToSupabase } from "@/lib/supabase-admin";
import { Order } from "@/lib/types";

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const limit = checkRateLimit(`cf_create:${ip}`, 15, 10 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  try {
    const body = await req.json();
    const turnstileOk = await verifyTurnstileToken(body.turnstileToken, ip);
    if (!turnstileOk) {
      return NextResponse.json(
        { error: "Security verification failed. Please complete the check and try again." },
        { status: 400 }
      );
    }

    const customer = validateCustomerInput(body.customer);
    const { items, total } = await buildVerifiedOrderItems(body.items);

    const orderId = generateOrderId();
    const trackingToken = generateTrackingToken();
    const origin = getAppOrigin();
    const returnUrl = `${origin}/checkout?order_id=${encodeURIComponent(orderId)}`;
    const notifyUrl = `${origin}/api/payment/cashfree/webhook`;

    const now = new Date();
    const order: Order = {
      id: orderId,
      customer: {
        name: customer.name,
        address: customer.address,
        phone: customer.phone,
      },
      items,
      total,
      status: "Payment Pending",
      paymentMethod: "Cashfree Gateway",
      paymentStatus: "PENDING",
      screenshot: "CASHFREE_GATEWAY_PENDING",
      createdAt: now.toISOString(),
    };

    const db = getStore();
    db.orders.unshift(order);
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      await insertOrderToSupabase(order, trackingToken);
    }

    const cashfreeRes = await createCashfreeOrder({
      orderId,
      orderAmount: total,
      customer: {
        name: customer.name,
        phone: customer.phone,
        email: customer.email,
      },
      returnUrl,
      notifyUrl,
      orderNote: `Candlemate Order ${orderId}`,
    });

    const config = getCashfreeConfig();

    return NextResponse.json({
      success: true,
      orderId,
      trackingToken,
      paymentSessionId: cashfreeRes.payment_session_id,
      cfOrderId: cashfreeRes.cf_order_id,
      environment: config.env.toLowerCase(),
    });
  } catch (error: any) {
    const msg = error?.message || "Failed to initiate payment session.";
    const status = /enter a|bag is empty|invalid|sold out|maximum/i.test(msg) ? 400 : 500;
    if (status === 500) console.error("[Cashfree Create Order Error]", error);
    return NextResponse.json(
      { error: status === 400 ? msg : "Could not initiate payment session. Please try again." },
      { status }
    );
  }
}
