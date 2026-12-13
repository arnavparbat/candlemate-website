import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchOrdersFromSupabase,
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

  return NextResponse.json(orders);
}
