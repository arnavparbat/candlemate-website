import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getStore, saveStore } from "@/lib/store";
import { isSupabaseAdminConfigured, deleteScreenshotFromSupabase } from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const { id } = await params;

  if (isSupabaseAdminConfigured()) {
    await deleteScreenshotFromSupabase(id);
  }

  const db = getStore();
  const order = db.orders.find((o) => o.id === id);

  if (order) {
    delete order.screenshot;
    order.screenshotExpired = true;
    saveStore(db);
  }

  return NextResponse.json({
    success: true,
    message: "Screenshot deleted from storage",
    orderId: id,
  });
}
