import { NextResponse } from "next/server";
import {
  bumpSessionVersion,
  getAdminCookieName,
  getAdminCookieOptions,
  requireAdmin,
} from "@/lib/auth";

export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  await bumpSessionVersion();
  const res = NextResponse.json({ ok: true });
  res.cookies.set(getAdminCookieName(), "", getAdminCookieOptions(0));
  return res;
}
