import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getStore, saveStore } from "@/lib/store";
import { isSupabaseAdminConfigured, updateOrderStatusInSupabase } from "@/lib/supabase-admin";
import { notifyStudioStatusUpdated } from "@/lib/order-events";

export const dynamic = "force-dynamic";

const valid = [
  "Payment Pending",
  "Order Received",
  "Preparing",
  "Out for Delivery",
  "Delivered",
  "Payment Failed",
];

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const status = body?.status;

  if (typeof status !== "string" || !valid.includes(status)) {
    return NextResponse.json({ error: "Invalid status" }, { status: 400 });
  }

  if (isSupabaseAdminConfigured()) {
    await updateOrderStatusInSupabase(id, status);
  }

  const db = getStore();
  const order = db.orders.find((o) => o.id === id);
  if (order) {
    order.status = status as any;
    saveStore(db);
    notifyStudioStatusUpdated(id, status);
    return NextResponse.json(order);
  }

  notifyStudioStatusUpdated(id, status);
  return NextResponse.json({ id, status });
}
