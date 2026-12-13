import { NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth";
import { getCashfreeOrder, getCashfreeOrderPayments } from "@/lib/cashfree";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getStore, saveStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchOrderByIdFromSupabase,
  updateOrderPaymentInSupabase,
} from "@/lib/supabase-admin";
import { notifyStudioNewOrder } from "@/lib/order-events";
import { Order } from "@/lib/types";

function toPublicSummary(order: Order) {
  return {
    id: order.id,
    items: (order.items || []).map((item) => ({
      id: item.id,
      name: item.name,
      price: Number(item.price) || 0,
      quantity: Number(item.quantity) || 1,
    })),
    total: Number(order.total) || 0,
    status: order.status,
    paymentMethod: order.paymentMethod,
    transactionId: order.transactionId,
  };
}

async function verifyOrder(orderId: string, includeAdminDetails: boolean) {
  if (!orderId || !/^CM-[A-Za-z0-9_-]{4,24}$/.test(orderId)) {
    return { success: false, error: "Invalid orderId parameter." };
  }

  const db = getStore();
  let matchedOrder: Order | undefined = db.orders.find((o) => o.id === orderId);

  if (!matchedOrder && isSupabaseAdminConfigured()) {
    const sbOrder = await fetchOrderByIdFromSupabase(orderId);
    if (sbOrder) matchedOrder = sbOrder;
  }

  // Short-circuit if order is already confirmed paid (prevents redundant gateway API calls)
  if (matchedOrder && matchedOrder.paymentStatus === "SUCCESS") {
    const summary = toPublicSummary(matchedOrder);
    return {
      success: true,
      verified: true,
      status: "PAID",
      orderId,
      paymentId: matchedOrder.cashfreePaymentId || matchedOrder.transactionId || "CASHFREE_PAID",
      summary,
      ...(includeAdminDetails ? { order: matchedOrder } : {}),
    };
  }

  const cfOrder = await getCashfreeOrder(orderId);
  const payments = await getCashfreeOrderPayments(orderId);

  const successfulPayment = payments.find((p) => p.payment_status === "SUCCESS");
  const statusPaid = cfOrder.order_status === "PAID" || Boolean(successfulPayment);

  // Verify currency & exact amount against stored order
  const currencyOk = (cfOrder.order_currency || "INR").toUpperCase() === "INR";
  const expectedAmount = matchedOrder ? Number(matchedOrder.total) : Number(cfOrder.order_amount);
  const gatewayAmount = Number(
    successfulPayment ? successfulPayment.payment_amount : cfOrder.order_amount
  );
  const amountOk =
    Number.isFinite(expectedAmount) &&
    Number.isFinite(gatewayAmount) &&
    expectedAmount > 0 &&
    Math.abs(gatewayAmount - expectedAmount) < 0.01;

  const isPaid = statusPaid && currencyOk && amountOk;
  const cfPaymentId = successfulPayment?.cf_payment_id
    ? String(successfulPayment.cf_payment_id)
    : "";
  const screenshotProof = `CASHFREE_AUTO_VERIFIED:${cfPaymentId || "PAID"}`;

  if (isPaid) {
    const wasPending =
      !matchedOrder ||
      (matchedOrder.paymentStatus !== "SUCCESS" && matchedOrder.status !== "Order Received");

    const paidAt = matchedOrder?.paidAt || new Date().toISOString();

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

    if (matchedOrder) {
      matchedOrder.status = "Order Received";
      matchedOrder.paymentStatus = "SUCCESS";
      matchedOrder.paymentMethod = "Cashfree Gateway";
      matchedOrder.cashfreeOrderId = cfOrder.cf_order_id;
      matchedOrder.cashfreePaymentId = cfPaymentId || "CASHFREE_PAID";
      matchedOrder.transactionId = cfPaymentId || "CASHFREE_PAID";
      matchedOrder.paidAt = paidAt;
      matchedOrder.screenshot = screenshotProof;
      if (!db.orders.some((o) => o.id === matchedOrder!.id)) {
        db.orders.unshift(matchedOrder);
      }
      saveStore(db);

      if (wasPending) {
        notifyStudioNewOrder(matchedOrder);
      }
    }

    const summary = matchedOrder
      ? toPublicSummary(matchedOrder)
      : {
          id: orderId,
          items: [],
          total: gatewayAmount,
          status: "Order Received",
          paymentMethod: "Cashfree Gateway",
          transactionId: cfPaymentId || "CASHFREE_PAID",
        };

    return {
      success: true,
      verified: true,
      status: "PAID",
      orderId,
      paymentId: cfPaymentId || "CASHFREE_PAID",
      summary,
      ...(includeAdminDetails && matchedOrder ? { order: matchedOrder } : {}),
    };
  }

  if (cfOrder.order_status === "EXPIRED" || cfOrder.order_status === "TERMINATED") {
    if (matchedOrder && matchedOrder.paymentStatus !== "SUCCESS") {
      matchedOrder.status = "Payment Failed";
      matchedOrder.paymentStatus = "FAILED";
      saveStore(db);
    }
    if (isSupabaseAdminConfigured() && matchedOrder?.paymentStatus !== "SUCCESS") {
      await updateOrderPaymentInSupabase(orderId, {
        status: "Payment Failed",
        paymentStatus: "FAILED",
      });
    }
  }

  return {
    success: true,
    verified: false,
    status: cfOrder.order_status,
    orderId,
    ...(includeAdminDetails && matchedOrder ? { order: matchedOrder } : {}),
  };
}

export async function GET(req: Request) {
  const ip = getClientIp(req);
  const ipLimit = checkRateLimit(`cf_verify_ip:${ip}`, 25, 5 * 60 * 1000);
  if (!ipLimit.allowed) return rateLimitResponse(ipLimit.retryAfterSec);

  try {
    const url = new URL(req.url);
    const orderId = (url.searchParams.get("orderId") || url.searchParams.get("order_id") || "").trim();

    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }

    const orderLimit = checkRateLimit(`cf_verify_id:${orderId}`, 10, 60 * 1000);
    if (!orderLimit.allowed) return rateLimitResponse(orderLimit.retryAfterSec);

    const isAdmin = await isAdminAuthenticated(req);
    const result = await verifyOrder(orderId, isAdmin);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (error: any) {
    console.error("[Cashfree Verify GET Error]", error?.message || error);
    return NextResponse.json({ error: "Verification failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const ipLimit = checkRateLimit(`cf_verify_ip:${ip}`, 25, 5 * 60 * 1000);
  if (!ipLimit.allowed) return rateLimitResponse(ipLimit.retryAfterSec);

  try {
    const body = await req.json().catch(() => ({}));
    const orderId = String(body.orderId || body.order_id || "").trim();

    if (!orderId) {
      return NextResponse.json({ error: "orderId is required" }, { status: 400 });
    }

    const orderLimit = checkRateLimit(`cf_verify_id:${orderId}`, 10, 60 * 1000);
    if (!orderLimit.allowed) return rateLimitResponse(orderLimit.retryAfterSec);

    const isAdmin = await isAdminAuthenticated(req);
    const result = await verifyOrder(orderId, isAdmin);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (error: any) {
    console.error("[Cashfree Verify POST Error]", error?.message || error);
    return NextResponse.json({ error: "Verification failed" }, { status: 500 });
  }
}
