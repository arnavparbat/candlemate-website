import { NextResponse } from "next/server";
import {
  getPhonePeConfig,
  verifyCallbackChecksum,
  fetchPhonePeStatus,
} from "@/lib/phonepe";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import { getAppOrigin } from "@/lib/security";
import { getStore, saveStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchOrderByIdFromSupabase,
  fetchOrderByPhonePeTxnFromSupabase,
  updateOrderPaymentInSupabase,
} from "@/lib/supabase-admin";
import { notifyStudioNewOrder } from "@/lib/order-events";
import { Order } from "@/lib/types";

async function parseRequestBody(req: Request): Promise<{ responseBase64?: string; rawBody?: any }> {
  const contentType = req.headers.get("content-type") || "";

  try {
    if (contentType.includes("application/json")) {
      const json = await req.json();
      return { responseBase64: json.response, rawBody: json };
    }

    if (
      contentType.includes("application/x-www-form-urlencoded") ||
      contentType.includes("multipart/form-data")
    ) {
      const formData = await req.formData();
      const responseVal = formData.get("response");
      const entries = Object.fromEntries(formData.entries());
      return {
        responseBase64: typeof responseVal === "string" ? responseVal : undefined,
        rawBody: entries,
      };
    }

    const text = await req.text();
    if (text.startsWith("{")) {
      const json = JSON.parse(text);
      return { responseBase64: json.response, rawBody: json };
    }

    const params = new URLSearchParams(text);
    return {
      responseBase64: params.get("response") || undefined,
      rawBody: Object.fromEntries(params.entries()),
    };
  } catch {
    return {};
  }
}

async function verifyAndApplyPhonePeStatus(order: Order): Promise<{
  isSuccess: boolean;
  transactionId: string;
}> {
  if (!order.phonepeTransactionId) {
    return { isSuccess: false, transactionId: "" };
  }

  // Sole source of truth: PhonePe Status Check API
  const statusCheck = await fetchPhonePeStatus(order.phonepeTransactionId);
  const expectedPaise = Math.round(Number(order.total) * 100);
  const returnedPaise = Number(statusCheck.data?.amount);
  const txnMatches =
    statusCheck.data?.merchantTransactionId === order.phonepeTransactionId;
  const amountMatches =
    Number.isFinite(expectedPaise) &&
    expectedPaise > 0 &&
    returnedPaise === expectedPaise;

  const isSuccess = Boolean(
    statusCheck.success &&
      statusCheck.data?.state === "COMPLETED" &&
      txnMatches &&
      amountMatches
  );

  const transactionId = statusCheck.data?.transactionId || "";
  const db = getStore();

  if (isSuccess) {
    const wasPending = order.paymentStatus !== "SUCCESS";
    const paidAt = order.paidAt || new Date().toISOString();
    const resolvedTxn = transactionId || order.transactionId || "PHONEPE-VERIFIED";
    const screenshotProof = `PHONEPE_AUTO_VERIFIED:${resolvedTxn}`;

    order.status = "Order Received";
    order.paymentStatus = "SUCCESS";
    order.transactionId = resolvedTxn;
    order.paidAt = paidAt;
    order.screenshot = screenshotProof;

    if (!db.orders.some((o) => o.id === order.id)) {
      db.orders.unshift(order);
    }
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      await updateOrderPaymentInSupabase(order.id, {
        status: "Order Received",
        paymentStatus: "SUCCESS",
        paymentMethod: "PhonePe Gateway",
        transactionId: resolvedTxn,
        paidAt,
        screenshot: screenshotProof,
      });
    }

    if (wasPending) {
      notifyStudioNewOrder(order);
    }

    return { isSuccess: true, transactionId: resolvedTxn };
  }

  if (statusCheck.data?.state === "FAILED" && order.paymentStatus !== "SUCCESS") {
    order.status = "Payment Failed";
    order.paymentStatus = "FAILED";
    saveStore(db);
    if (isSupabaseAdminConfigured()) {
      await updateOrderPaymentInSupabase(order.id, {
        status: "Payment Failed",
        paymentStatus: "FAILED",
      });
    }
  }

  return { isSuccess: false, transactionId };
}

export async function POST(req: Request) {
  const ip = getClientIp(req);
  const limit = checkRateLimit(`pp_cb_post:${ip}`, 30, 5 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  const origin = getAppOrigin();
  const url = new URL(req.url);
  const queryOrderId = (url.searchParams.get("orderId") || "").trim();

  const isBrowserRequest =
    req.headers.get("accept")?.includes("text/html") ||
    req.headers.get("sec-fetch-dest") === "document" ||
    req.headers.get("content-type")?.includes("application/x-www-form-urlencoded");

  try {
    const config = getPhonePeConfig();
    const { responseBase64, rawBody } = await parseRequestBody(req);
    const xVerifyHeader = req.headers.get("x-verify") || "";

    // S2S callbacks MUST provide a valid x-verify checksum over responseBase64
    if (!isBrowserRequest) {
      if (
        !responseBase64 ||
        !xVerifyHeader ||
        !verifyCallbackChecksum(responseBase64, xVerifyHeader, config.saltKey, config.saltIndex)
      ) {
        console.warn("[PhonePe Callback] Rejected S2S callback with invalid/missing checksum.");
        return NextResponse.json({ error: "Invalid callback signature" }, { status: 401 });
      }
    } else if (xVerifyHeader && responseBase64) {
      const valid = verifyCallbackChecksum(
        responseBase64,
        xVerifyHeader,
        config.saltKey,
        config.saltIndex
      );
      if (!valid) {
        console.warn("[PhonePe Callback] Browser POST checksum mismatch.");
        return NextResponse.redirect(
          `${origin}/checkout?orderId=${encodeURIComponent(queryOrderId)}&status=failed`,
          { status: 303 }
        );
      }
    }

    let merchantTransactionId = "";
    if (responseBase64) {
      try {
        const decodedText = Buffer.from(responseBase64, "base64").toString("utf-8");
        const decoded = JSON.parse(decodedText);
        merchantTransactionId = String(decoded?.data?.merchantTransactionId || "").trim();
      } catch {
        // ignore decode error
      }
    } else if (rawBody?.merchantTransactionId) {
      merchantTransactionId = String(rawBody.merchantTransactionId).trim();
    }

    const db = getStore();
    let matchedOrder: Order | undefined;

    if (merchantTransactionId) {
      matchedOrder = db.orders.find((o) => o.phonepeTransactionId === merchantTransactionId);
      if (!matchedOrder && isSupabaseAdminConfigured()) {
        matchedOrder = (await fetchOrderByPhonePeTxnFromSupabase(merchantTransactionId)) || undefined;
      }
    } else if (isBrowserRequest && queryOrderId) {
      matchedOrder = db.orders.find((o) => o.id === queryOrderId);
      if (!matchedOrder && isSupabaseAdminConfigured()) {
        matchedOrder = (await fetchOrderByIdFromSupabase(queryOrderId)) || undefined;
      }
    }

    // Ensure queryOrderId, if provided, agrees with the matched order
    if (matchedOrder && queryOrderId && matchedOrder.id !== queryOrderId) {
      matchedOrder = undefined;
    }

    let isSuccess = false;
    let transactionId = "";
    if (matchedOrder) {
      if (matchedOrder.paymentStatus === "SUCCESS") {
        isSuccess = true;
        transactionId = matchedOrder.transactionId || "";
      } else {
        const verified = await verifyAndApplyPhonePeStatus(matchedOrder);
        isSuccess = verified.isSuccess;
        transactionId = verified.transactionId;
      }
    }

    const targetOrderId = matchedOrder?.id || queryOrderId || "";

    if (isBrowserRequest) {
      const redirectTarget = isSuccess
        ? `${origin}/checkout?orderId=${encodeURIComponent(targetOrderId)}&status=success`
        : `${origin}/checkout?orderId=${encodeURIComponent(targetOrderId)}&status=failed`;
      return NextResponse.redirect(redirectTarget, { status: 303 });
    }

    return NextResponse.json({
      success: isSuccess,
      message: isSuccess ? "Payment verified successfully" : "Payment failed or pending",
      orderId: targetOrderId,
      transactionId,
    });
  } catch (err: any) {
    console.error("[PhonePe Callback] Unhandled callback error:", err?.message || err);
    if (isBrowserRequest) {
      return NextResponse.redirect(
        `${origin}/checkout?orderId=${encodeURIComponent(queryOrderId)}&status=error`,
        { status: 303 }
      );
    }
    return NextResponse.json({ error: "Internal callback error" }, { status: 500 });
  }
}

export async function GET(req: Request) {
  const ip = getClientIp(req);
  const limit = checkRateLimit(`pp_cb_get:${ip}`, 30, 5 * 60 * 1000);
  if (!limit.allowed) {
    return rateLimitResponse(limit.retryAfterSec);
  }

  const origin = getAppOrigin();
  const url = new URL(req.url);
  const orderId = (url.searchParams.get("orderId") || "").trim();

  if (!orderId) {
    return NextResponse.redirect(`${origin}/checkout`, { status: 303 });
  }

  const db = getStore();
  let order = db.orders.find((o) => o.id === orderId);
  if (!order && isSupabaseAdminConfigured()) {
    order = (await fetchOrderByIdFromSupabase(orderId)) || undefined;
  }

  let isSuccess = false;
  if (order) {
    if (order.paymentStatus === "SUCCESS") {
      isSuccess = true;
    } else if (order.phonepeTransactionId) {
      try {
        const verified = await verifyAndApplyPhonePeStatus(order);
        isSuccess = verified.isSuccess;
      } catch (e: any) {
        console.warn("[PhonePe Callback GET] Status check error:", e.message);
      }
    }
  }

  const redirectTarget = isSuccess
    ? `${origin}/checkout?orderId=${encodeURIComponent(orderId)}&status=success`
    : `${origin}/checkout?orderId=${encodeURIComponent(orderId)}&status=failed`;

  return NextResponse.redirect(redirectTarget, { status: 303 });
}
