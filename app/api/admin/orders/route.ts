import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchOrdersFromSupabase,
  resolveAdminScreenshotUrl,
} from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  let orders = getStore().orders;
  if (isSupabaseAdminConfigured()) {
    const supabaseOrders = await fetchOrdersFromSupabase();
    if (supabaseOrders) {
      orders = supabaseOrders;
    }
  }

  // Resolve private bucket screenshot paths to short-lived signed URLs for the admin UI
  const resolved = await Promise.all(
    orders.map(async (order) => {
      if (order.screenshot && order.screenshot.startsWith("storage:")) {
        const signed = await resolveAdminScreenshotUrl(order.screenshot, 180);
        return { ...order, screenshot: signed };
      }
      return order;
    })
  );

  return NextResponse.json(resolved);
}
