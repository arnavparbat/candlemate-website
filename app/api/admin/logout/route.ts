import { NextResponse } from "next/server";
import { getAdminCookieName, getAdminCookieOptions } from "@/lib/auth";

export async function POST() {
  const res = NextResponse.json({ ok: true });
  res.cookies.set(getAdminCookieName(), "", getAdminCookieOptions(0));
  return res;
}
