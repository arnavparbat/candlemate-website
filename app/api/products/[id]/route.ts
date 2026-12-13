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
import defaultStore from "@/data/store.json";
import { Product } from "@/lib/types";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const decodedId = decodeURIComponent(id);
  let products = getStore().products;

  if (isSupabaseAdminConfigured()) {
    try {
      const cloudProducts = await fetchProductsFromSupabase();
      if (cloudProducts && Array.isArray(cloudProducts) && cloudProducts.length > 0) {
        products = cloudProducts;
      }
    } catch {}
  }

  let product = products.find((p) => p.id === id || p.id === decodedId);
  if (!product) {
    product = (defaultStore.products as Product[]).find((p) => p.id === id || p.id === decodedId);
  }

  return product
    ? NextResponse.json(product, {
        headers: {
          "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        },
      })
    : NextResponse.json({ error: "Product not found" }, { status: 404 });
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const { id } = await params;
  const decodedId = decodeURIComponent(id);
  const body = await req.json().catch(() => ({}));
  const db = getStore();
  let products = [...db.products];

  if (isSupabaseAdminConfigured()) {
    try {
      const cloudProducts = await fetchProductsFromSupabase();
      if (cloudProducts && Array.isArray(cloudProducts) && cloudProducts.length > 0) {
        products = [...cloudProducts];
      }
    } catch {}
  }

  let i = products.findIndex((p) => p.id === id || p.id === decodedId);
  if (i < 0) {
    const fallback = (defaultStore.products as Product[]).find((p) => p.id === id || p.id === decodedId);
    if (fallback) {
      products.push(fallback);
      i = products.length - 1;
    } else {
      return NextResponse.json({ error: "Product not found" }, { status: 404 });
    }
  }

  if (body.price !== undefined) {
    const parsedPrice = Number(body.price);
    if (!Number.isFinite(parsedPrice) || parsedPrice < 0 || parsedPrice > 1_000_000) {
      return NextResponse.json({ error: "Invalid price" }, { status: 400 });
    }
  }

  let nextImages = products[i].images;
  if (Array.isArray(body.images)) {
    const safeImages = body.images.filter(isSafeImageUrl).slice(0, 10);
    if (body.images.length > 0 && safeImages.length === 0) {
      return NextResponse.json(
        { error: "Images must be valid HTTPS URLs or JPEG/PNG/WebP uploads." },
        { status: 400 }
      );
    }
    if (safeImages.length > 0) nextImages = safeImages;
  }

  const updatedProduct: Product = {
    ...products[i],
    name: body.name !== undefined ? String(body.name).trim().slice(0, 120) : products[i].name,
    price: body.price !== undefined ? Number(body.price) : products[i].price,
    description:
      body.description !== undefined
        ? String(body.description).trim().slice(0, 1000)
        : products[i].description,
    burnTime:
      body.burnTime !== undefined
        ? String(body.burnTime).trim().slice(0, 100)
        : products[i].burnTime,
    ingredients:
      body.ingredients !== undefined
        ? String(body.ingredients).trim().slice(0, 300)
        : products[i].ingredients,
    wickSize:
      body.wickSize !== undefined
        ? String(body.wickSize).trim().slice(0, 100)
        : products[i].wickSize,
    candleDimensions:
      body.candleDimensions !== undefined
        ? String(body.candleDimensions).trim().slice(0, 100)
        : products[i].candleDimensions,
    fragrance:
      body.fragrance !== undefined
        ? String(body.fragrance).trim().slice(0, 200)
        : products[i].fragrance,
    category:
      body.category !== undefined
        ? String(body.category).trim().slice(0, 60)
        : products[i].category,
    images: nextImages,
    available: typeof body.available === "boolean" ? body.available : products[i].available,
  };

  products[i] = updatedProduct;
  db.products = products;
  saveStore(db);

  if (isSupabaseAdminConfigured()) {
    await saveProductsToSupabase(products);
  }

  try {
    revalidatePath("/");
    revalidatePath(`/products/${id}`);
    revalidatePath(`/products/${decodedId}`);
  } catch {}

  return NextResponse.json(updatedProduct, {
    headers: {
      "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
    },
  });
}

export async function DELETE(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  const { id } = await params;
  const decodedId = decodeURIComponent(id);
  const db = getStore();
  let products = [...db.products];

  if (isSupabaseAdminConfigured()) {
    try {
      const cloudProducts = await fetchProductsFromSupabase();
      if (cloudProducts && Array.isArray(cloudProducts) && cloudProducts.length > 0) {
        products = [...cloudProducts];
      }
    } catch {}
  }

  products = products.filter((p) => p.id !== id && p.id !== decodedId);
  db.products = products;
  saveStore(db);

  if (isSupabaseAdminConfigured()) {
    await saveProductsToSupabase(products);
  }

  try {
    revalidatePath("/");
    revalidatePath(`/products/${id}`);
    revalidatePath(`/products/${decodedId}`);
  } catch {}

  return NextResponse.json(
    { ok: true },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
      },
    }
  );
}
