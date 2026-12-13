import { NextResponse } from "next/server";
import {
  getCashfreeConfig,
  verifyCashfreeWebhookSignature,
  getCashfreeOrder,
  getCashfreeOrderPayments,
} from "@/lib/cashfree";
import { getStore, saveStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchOrderByIdFromSupabase,
  updateOrderPaymentInSupabase,
} from "@/lib/supabase-admin";
import { notifyStudioNewOrder } from "@/lib/order-events";

export async function POST(req: Request) {
  try {
    const rawBody = await req.text();
    const signature = req.headers.get("x-webhook-signature") || "";
    const timestamp = req.headers.get("x-webhook-timestamp") || "";
    const config = getCashfreeConfig();

    if (!config.secretKey) {
      console.error("[Cashfree Webhook] CASHFREE_SECRET_KEY not configured.");
      return NextResponse.json({ error: "Webhook not configured" }, { status: 503 });
    }

    const isSignatureValid = verifyCashfreeWebhookSignature(
      rawBody,
      signature,
      timestamp,
      config.secretKey
    );

    if (!isSignatureValid) {
      console.warn("[Cashfree Webhook] Rejected webhook with invalid/expired signature.");
      return NextResponse.json({ error: "Invalid webhook signature" }, { status: 401 });
    }

    let payload: any;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
    }

    const orderId = String(payload?.data?.order?.order_id || payload?.orderId || "").trim();
    if (!orderId) {
      return NextResponse.json({ received: true, note: "No order_id in payload" });
    }

    const db = getStore();
    let matchedOrder = db.orders.find((o) => o.id === orderId);
    if (!matchedOrder && isSupabaseAdminConfigured()) {
      const sbOrder = await fetchOrderByIdFromSupabase(orderId);
      if (sbOrder) matchedOrder = sbOrder;
    }

    if (!matchedOrder) {
      console.warn(`[Cashfree Webhook] Order ${orderId} not found in store.`);
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    // Idempotent early exit before calling Cashfree API again
    if (matchedOrder.paymentStatus === "SUCCESS" && matchedOrder.status !== "Payment Pending") {
      return NextResponse.json({ status: "OK", received: true, alreadyProcessed: true });
    }

    // Confirm ground truth directly via Cashfree PG API
    const cfOrder = await getCashfreeOrder(orderId);
    const payments = await getCashfreeOrderPayments(orderId);
    const successfulPayment = payments.find((p) => p.payment_status === "SUCCESS");
    const isGatewayPaid = cfOrder.order_status === "PAID" || Boolean(successfulPayment);

    if (!isGatewayPaid) {
      return NextResponse.json({ status: "OK", received: true, verified: false });
    }

    // Verify currency & amount match stored order total
    const currencyOk = (cfOrder.order_currency || "INR").toUpperCase() === "INR";
    const paidAmount = Number(
      successfulPayment ? successfulPayment.payment_amount : cfOrder.order_amount
    );
    if (!currencyOk || !Number.isFinite(paidAmount) || Math.abs(paidAmount - Number(matchedOrder.total)) >= 0.01) {
      console.error(
        `[Cashfree Webhook] Amount/currency mismatch for ${orderId}: expected ${matchedOrder.total} INR, got ${paidAmount} ${cfOrder.order_currency}`
      );
      return NextResponse.json({ error: "Order amount mismatch" }, { status: 400 });
    }

    const cfPaymentId = successfulPayment?.cf_payment_id
      ? String(successfulPayment.cf_payment_id)
      : String(payload?.data?.payment?.cf_payment_id || "");
    const screenshotProof = `CASHFREE_AUTO_VERIFIED:${cfPaymentId || "PAID"}`;
    const paidAt = matchedOrder.paidAt || new Date().toISOString();

    if (isSupabaseAdminConfigured()) {
      await updateOrderPaymentInSupabase(orderId, {
        status: "Order Received",
        paymentStatus: "SUCCESS",
        paymentMethod: "Cashfree Gateway",
        cashfreeOrderId: cfOrder.cf_order_id,
        cashfreePaymentId: cfPaymentId || "CASHFREE_PAID",
        transactionId: cfPaymentId || "CASHFREE_PAID",
        paidAt,
        screenshot: screenshotProof,
      });
    }

    matchedOrder.status = "Order Received";
    matchedOrder.paymentStatus = "SUCCESS";
    matchedOrder.paymentMethod = "Cashfree Gateway";
    matchedOrder.cashfreeOrderId = cfOrder.cf_order_id;
    if (cfPaymentId) matchedOrder.cashfreePaymentId = cfPaymentId;
    matchedOrder.transactionId = cfPaymentId || matchedOrder.transactionId || "CASHFREE_PAID";
    matchedOrder.paidAt = paidAt;
    matchedOrder.screenshot = screenshotProof;

    if (!db.orders.some((o) => o.id === matchedOrder!.id)) {
      db.orders.unshift(matchedOrder);
    }
    saveStore(db);

    notifyStudioNewOrder(matchedOrder);

    return NextResponse.json({ status: "OK", received: true });
  } catch (error: any) {
    console.error("[Cashfree Webhook Error]", error?.message || error);
    return NextResponse.json({ error: "Webhook handling error" }, { status: 500 });
  }
}
