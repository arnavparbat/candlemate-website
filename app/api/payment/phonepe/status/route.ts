import { NextResponse } from "next/server";
import { isAdminAuthenticated } from "@/lib/auth";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getStore, saveStore } from "@/lib/store";
import { fetchPhonePeStatus } from "@/lib/phonepe";
import {
  isSupabaseAdminConfigured,
  fetchOrderByIdFromSupabase,
  updateOrderPaymentInSupabase,
} from "@/lib/supabase-admin";
import { notifyStudioNewOrder } from "@/lib/order-events";

export async function GET(req: Request) {
  const ip = getClientIp(req);
  const ipLimit = checkRateLimit(`pp_status_ip:${ip}`, 25, 5 * 60 * 1000);
  if (!ipLimit.allowed) return rateLimitResponse(ipLimit.retryAfterSec);

  const url = new URL(req.url);
  const orderId = (url.searchParams.get("orderId") || "").trim();

  if (!orderId || !/^CM-[A-Za-z0-9_-]{4,24}$/.test(orderId)) {
    return NextResponse.json({ error: "Invalid orderId" }, { status: 400 });
  }

  const orderLimit = checkRateLimit(`pp_status_id:${orderId}`, 10, 60 * 1000);
  if (!orderLimit.allowed) return rateLimitResponse(orderLimit.retryAfterSec);

  const db = getStore();
  let order = db.orders.find((o) => o.id === orderId);

  if (!order && isSupabaseAdminConfigured()) {
    order = (await fetchOrderByIdFromSupabase(orderId)) || undefined;
  }

  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  if (order.phonepeTransactionId && order.paymentStatus !== "SUCCESS") {
    try {
      const statusRes = await fetchPhonePeStatus(order.phonepeTransactionId);
      const expectedPaise = Math.round(Number(order.total) * 100);
      const returnedPaise = Number(statusRes.data?.amount);
      const txnMatches =
        statusRes.data?.merchantTransactionId === order.phonepeTransactionId;

      if (
        statusRes.success &&
        statusRes.data?.state === "COMPLETED" &&
        txnMatches &&
        returnedPaise === expectedPaise
      ) {
        const paidAt = new Date().toISOString();
        const txnId = statusRes.data?.transactionId || "PHONEPE-VERIFIED";
        const screenshotProof = `PHONEPE_AUTO_VERIFIED:${txnId}`;

        order.status = "Order Received";
        order.paymentStatus = "SUCCESS";
        order.transactionId = txnId;
        order.paidAt = paidAt;
        order.screenshot = screenshotProof;
        saveStore(db);
        notifyStudioNewOrder(order);

        if (isSupabaseAdminConfigured()) {
          await updateOrderPaymentInSupabase(order.id, {
            status: "Order Received",
            paymentStatus: "SUCCESS",
            paymentMethod: "PhonePe Gateway",
            transactionId: txnId,
            paidAt,
            screenshot: screenshotProof,
          });
        }
      }
    } catch (e: any) {
      console.warn("[PhonePe Status API] Error checking status:", e.message);
    }
  }

  const isPaid = order.paymentStatus === "SUCCESS" || order.status === "Order Received";
  const isAdmin = await isAdminAuthenticated(req);

  return NextResponse.json({
    success: true,
    isPaid,
    summary: {
      id: order.id,
      status: order.status,
      total: Number(order.total) || 0,
      items: (order.items || []).map((i) => ({
        id: i.id,
        name: i.name,
        price: Number(i.price) || 0,
        quantity: Number(i.quantity) || 1,
      })),
      transactionId: order.transactionId,
    },
    ...(isAdmin ? { order } : {}),
  });
}
