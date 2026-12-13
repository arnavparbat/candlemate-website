import { NextResponse } from "next/server";
import { getConfiguredUpiId } from "@/lib/settings";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  const upiId = await getConfiguredUpiId();

  return NextResponse.json(
    { upiId },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0",
        Pragma: "no-cache",
        Expires: "0",
      },
    }
  );
}
