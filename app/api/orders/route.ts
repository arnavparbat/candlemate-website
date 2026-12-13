import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import {
  generateOrderId,
  generateTrackingToken,
  validateCustomerInput,
} from "@/lib/security";
import { buildVerifiedOrderItems } from "@/lib/settings";
import { getStore, saveStore } from "@/lib/store";
import { notifyStudioNewOrder } from "@/lib/order-events";
import {
  isSupabaseAdminConfigured,
  insertOrderToSupabase,
} from "@/lib/supabase-admin";
import { Order } from "@/lib/types";

/**
 * Manual order creation is strictly restricted to authenticated studio admins.
 * Public customer checkouts must go through verified Cashfree or PhonePe payment routes.
 */
export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  try {
    const body = await req.json();
    const customer = validateCustomerInput(body.customer);
    const { items, total } = await buildVerifiedOrderItems(body.items);

    const orderId = generateOrderId();
    const trackingToken = generateTrackingToken();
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
      status: "Order Received",
      createdAt: now.toISOString(),
    };

    if (isSupabaseAdminConfigured()) {
      await insertOrderToSupabase(order, trackingToken);
    }

    const db = getStore();
    db.orders.unshift(order);
    saveStore(db);

    notifyStudioNewOrder(order);

    const externalServerUrl = process.env.ORDER_SERVER_URL;
    const orderServerSecret = process.env.ORDER_SERVER_SECRET;
    if (externalServerUrl && orderServerSecret) {
      fetch(`${externalServerUrl.replace(/\/$/, "")}/api/orders`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${orderServerSecret}`,
        },
        body: JSON.stringify(order),
      }).catch((err) => {
        console.warn("Could not forward to external order server:", err.message);
      });
    }

    return NextResponse.json(order, { status: 201 });
  } catch (err: any) {
    const msg = err?.message || "Could not process order.";
    const status = /enter a|bag is empty|invalid|sold out|maximum|exceeds|unsupported/i.test(msg)
      ? 400
      : 500;
    if (status === 500) console.error("[Admin Order Create Error]", err);
    return NextResponse.json(
      { error: status === 400 ? msg : "Could not process order." },
      { status }
    );
  }
}
