import { NextResponse } from "next/server";
import { initiatePhonePePay } from "@/lib/phonepe";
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
  const limit = checkRateLimit(`pp_init:${ip}`, 15, 10 * 60 * 1000);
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
    const merchantTransactionId = `MT_${orderId.replace(/[^A-Z0-9]/gi, "")}_${Date.now()
      .toString(36)
      .toUpperCase()}`;

    const origin = getAppOrigin();
    const callbackUrl = `${origin}/api/payment/phonepe/callback?orderId=${encodeURIComponent(
      orderId
    )}`;
    const redirectUrl = `${origin}/api/payment/phonepe/callback?orderId=${encodeURIComponent(
      orderId
    )}`;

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
      paymentMethod: "PhonePe Gateway",
      paymentStatus: "PENDING",
      phonepeTransactionId: merchantTransactionId,
      screenshot: "PHONEPE_GATEWAY_PENDING",
      createdAt: now.toISOString(),
    };

    const db = getStore();
    db.orders.unshift(order);
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      await insertOrderToSupabase(order, trackingToken);
    }

    const phonepeRes = await initiatePhonePePay({
      merchantTransactionId,
      merchantUserId: `MUID_${customer.phone.replace(/[^0-9]/g, "").slice(-10) || "USER"}`,
      amount: total,
      redirectUrl,
      callbackUrl,
      mobileNumber: customer.phone,
    });

    if (phonepeRes.success && phonepeRes.data?.instrumentResponse?.redirectInfo?.url) {
      return NextResponse.json({
        success: true,
        orderId,
        trackingToken,
        merchantTransactionId,
        redirectUrl: phonepeRes.data.instrumentResponse.redirectInfo.url,
      });
    }

    console.error("[PhonePe Initiate] Error response from PhonePe:", phonepeRes.code, phonepeRes.message);
    return NextResponse.json(
      { error: "Failed to initialize PhonePe payment gateway session." },
      { status: 502 }
    );
  } catch (err: any) {
    const msg = err?.message || "Internal server error initiating payment.";
    const status = /enter a|bag is empty|invalid|sold out|maximum/i.test(msg) ? 400 : 500;
    if (status === 500) console.error("[PhonePe Initiate] Server exception:", err);
    return NextResponse.json(
      { error: status === 400 ? msg : "Failed to initiate payment. Please try again." },
      { status }
    );
  }
}
