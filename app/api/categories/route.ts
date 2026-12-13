import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { requireAdmin } from "@/lib/auth";
import { getStore, saveStore } from "@/lib/store";
import {
  isSupabaseAdminConfigured,
  fetchCategoriesFromSupabase,
  saveCategoriesToSupabase,
  fetchProductsFromSupabase,
  saveProductsToSupabase,
} from "@/lib/supabase-admin";

export const dynamic = "force-dynamic";
export const revalidate = 0;

const DEFAULT_CATEGORIES = [
  "Jar candle",
  "Sculptural",
  "Flower candle",
  "Wax melts",
  "Aromatherapy",
];

export async function GET() {
  const db = getStore();
  let categories: string[] =
    Array.isArray(db.categories) && db.categories.length > 0
      ? [...db.categories]
      : [...DEFAULT_CATEGORIES];

  if (isSupabaseAdminConfigured()) {
    try {
      const cloudCats = await fetchCategoriesFromSupabase();
      if (cloudCats && Array.isArray(cloudCats)) {
        categories = cloudCats;
      }
    } catch (err: any) {
      console.warn("[API Categories GET] Cloud sync notice:", err.message);
    }
  }

  const seen = new Set<string>();
  const uniqueCategories: string[] = [];
  categories.forEach((cat) => {
    const cleaned = typeof cat === "string" ? cat.trim() : "";
    const lower = cleaned.toLowerCase();
    if (cleaned && !seen.has(lower)) {
      seen.add(lower);
      uniqueCategories.push(cleaned);
    }
  });

  return NextResponse.json(uniqueCategories, {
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
    const name = body?.name ? String(body.name).trim().slice(0, 60) : "";

    if (!name) {
      return NextResponse.json({ error: "Category name is required" }, { status: 400 });
    }

    const db = getStore();
    let currentCats: string[] =
      Array.isArray(db.categories) && db.categories.length > 0
        ? [...db.categories]
        : [...DEFAULT_CATEGORIES];

    if (isSupabaseAdminConfigured()) {
      try {
        const cloudCats = await fetchCategoriesFromSupabase();
        if (cloudCats && Array.isArray(cloudCats)) {
          currentCats = [...cloudCats];
        }
      } catch {}
    }

    if (!currentCats.some((c) => c.toLowerCase() === name.toLowerCase())) {
      currentCats.push(name);
    }

    db.categories = currentCats;
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      await saveCategoriesToSupabase(currentCats);
    }

    try {
      revalidatePath("/");
      revalidatePath("/admin");
    } catch {}

    return NextResponse.json(
      { ok: true, category: name, categories: currentCats },
      { status: 201 }
    );
  } catch (err: any) {
    console.error("[API Categories POST Error]", err?.message || err);
    return NextResponse.json({ error: "Failed to add category" }, { status: 500 });
  }
}

export async function DELETE(req: Request) {
  const authError = await requireAdmin(req);
  if (authError) return authError;

  try {
    const body = await req.json();
    const name = body?.name ? String(body.name).trim() : "";

    if (!name) {
      return NextResponse.json({ error: "Category name is required" }, { status: 400 });
    }

    const db = getStore();
    let currentCats: string[] =
      Array.isArray(db.categories) && db.categories.length > 0
        ? [...db.categories]
        : [...DEFAULT_CATEGORIES];

    let currentProducts = Array.isArray(db.products) ? [...db.products] : [];

    if (isSupabaseAdminConfigured()) {
      try {
        const [cloudCats, cloudProds] = await Promise.all([
          fetchCategoriesFromSupabase(),
          fetchProductsFromSupabase(),
        ]);
        if (cloudCats && Array.isArray(cloudCats)) {
          currentCats = [...cloudCats];
        }
        if (cloudProds && Array.isArray(cloudProds)) {
          currentProducts = [...cloudProds];
        }
      } catch (err: any) {
        console.warn("[API Categories DELETE] Supabase sync fallback:", err.message);
      }
    }

    const nameLower = name.toLowerCase();
    currentCats = currentCats
      .filter((c): c is string => typeof c === "string" && Boolean(c.trim()))
      .filter((c) => c.trim().toLowerCase() !== nameLower);

    let prodsChanged = false;
    currentProducts = currentProducts.map((p) => {
      if (p && typeof p.category === "string" && p.category.trim().toLowerCase() === nameLower) {
        prodsChanged = true;
        return { ...p, category: "" };
      }
      return p;
    });

    db.categories = currentCats;
    if (prodsChanged) {
      db.products = currentProducts;
    }
    saveStore(db);

    if (isSupabaseAdminConfigured()) {
      try {
        const promises: Promise<any>[] = [saveCategoriesToSupabase(currentCats)];
        if (prodsChanged) {
          promises.push(saveProductsToSupabase(currentProducts));
        }
        await Promise.all(promises);
      } catch (saveErr: any) {
        console.error("[API Categories DELETE] Supabase save warning:", saveErr.message);
      }
    }

    try {
      revalidatePath("/");
      revalidatePath("/admin");
    } catch {}

    return NextResponse.json({
      ok: true,
      categories: currentCats,
      products: currentProducts,
    });
  } catch (err: any) {
    console.error("[API Categories DELETE Error]", err?.message || err);
    return NextResponse.json({ error: "Failed to delete category" }, { status: 500 });
  }
}
