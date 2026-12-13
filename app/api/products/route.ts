import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { isSafeImageUrl } from "@/lib/security";
import { getStore, saveStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchProductsFromSupabase,
  saveProductsToSupabase,
} from "@/lib/supabase-admin";
import { Product } from "@/lib/types";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET() {
  let products = getStore().products;

  if (isSupabaseAdminConfigured()) {
    try {
      const cloudProducts = await fetchProductsFromSupabase();
      if (cloudProducts && Array.isArray(cloudProducts) && cloudProducts.length > 0) {
        products = cloudProducts;
        const db = getStore();
        db.products = cloudProducts;
      }
    } catch (err: any) {
      console.warn("[API Products GET] Supabase sync fallback:", err.message);
    }
  }

  return NextResponse.json(products, {
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    },
  });
}

export async function POST(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  try {
    const body = await req.json();
    const name = typeof body?.name === "string" ? body.name.trim().slice(0, 120) : "";
    const price = Number(body?.price);

    if (!name) {
      return NextResponse.json({ error: "Product name is required." }, { status: 400 });
    }
    if (!Number.isFinite(price) || price < 0 || price > 1_000_000) {
      return NextResponse.json({ error: "Valid non-negative price is required." }, { status: 400 });
    }

    const rawImages = Array.isArray(body?.images) ? body.images : [];
    const safeImages = rawImages.filter(isSafeImageUrl).slice(0, 10);
    if (rawImages.length > 0 && safeImages.length === 0) {
      return NextResponse.json(
        { error: "Images must be valid HTTPS URLs or JPEG/PNG/WebP uploads." },
        { status: 400 }
      );
    }

    const db = getStore();
    let currentProducts = [...db.products];

    if (isSupabaseAdminConfigured()) {
      try {
        const cloudProducts = await fetchProductsFromSupabase();
        if (cloudProducts && Array.isArray(cloudProducts) && cloudProducts.length > 0) {
          currentProducts = [...cloudProducts];
        }
      } catch {}
    }

    const randHex = Array.from(crypto.getRandomValues(new Uint8Array(4)), (b) =>
      b.toString(16).padStart(2, "0")
    ).join("");

    const newProduct: Product = {
      id: `candle-${Date.now().toString(36)}-${randHex}`,
      name,
      price,
      description: typeof body?.description === "string" ? body.description.trim().slice(0, 1000) : "",
      burnTime: typeof body?.burnTime === "string" ? body.burnTime.trim().slice(0, 100) : "",
      ingredients: typeof body?.ingredients === "string" ? body.ingredients.trim().slice(0, 300) : "",
      wickSize: typeof body?.wickSize === "string" ? body.wickSize.trim().slice(0, 100) : "",
      candleDimensions:
        typeof body?.candleDimensions === "string" ? body.candleDimensions.trim().slice(0, 100) : "",
      fragrance: typeof body?.fragrance === "string" ? body.fragrance.trim().slice(0, 200) : "",
      category:
        typeof body?.category === "string" && body.category.trim()
          ? body.category.trim().slice(0, 60)
          : "Jar candle",
      images:
        safeImages.length > 0
          ? safeImages
          : ["https://images.unsplash.com/photo-1603006905003-be475563bc59?auto=format&fit=crop&w=900&q=85"],
      available: body?.available !== false,
    };

    currentProducts.unshift(newProduct);
    db.products = currentProducts;
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      await saveProductsToSupabase(currentProducts);
    }

    try {
      revalidatePath("/");
    } catch {}

    return NextResponse.json(newProduct, {
      status: 201,
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      },
    });
  } catch (err: any) {
    console.error("[API Products POST Error]", err?.message || err);
    return NextResponse.json({ error: "Failed to create product" }, { status: 500 });
  }
}
