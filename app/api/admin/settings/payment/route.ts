import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { persistUpiId } from "@/lib/settings";

export const dynamic = "force-dynamic";

export async function PUT(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  try {
    const body = await req.json().catch(() => ({}));
    const cleanUpi = typeof body?.upiId === "string" ? body.upiId.trim() : "";

    if (!cleanUpi || cleanUpi.length > 100 || !/^[-.a-zA-Z0-9_]+@[a-zA-Z0-9.-]+$/.test(cleanUpi)) {
      return NextResponse.json(
        { error: "Enter a valid UPI ID (e.g. name@bank or 9876543210@upi)" },
        { status: 400 }
      );
    }

    const persisted = await persistUpiId(cleanUpi);
    if (!persisted) {
      return NextResponse.json(
        { error: "Failed to persist UPI ID in production storage." },
        { status: 500 }
      );
    }

    return NextResponse.json({ upiId: cleanUpi });
  } catch (err: any) {
    console.error("[Admin Payment Settings Error]", err?.message || err);
    return NextResponse.json({ error: "Failed to save UPI ID" }, { status: 500 });
  }
}
