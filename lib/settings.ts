import bcrypt from "bcryptjs";
import { getStore, saveStore } from "./store";
import {
  isSupabaseAdminConfigured,
  fetchProductsFromSupabase,
  getSettingFromSupabase,
  saveSettingToSupabase,
} from "./supabase-admin";
import defaultStore from "@/data/store.json";
import { Product } from "./types";

/**
 * Resolves the authoritative admin bcrypt password hash:
 * 1. Supabase store_settings ("admin_password_hash") — throws on DB failure (fail closed)
 * 2. Environment variable ADMIN_PASSWORD_HASH
 * 3. Local development only: ADMIN_PASSWORD or store.json fallback
 */
export async function getAdminPasswordHash(): Promise<string | null> {
  if (isSupabaseAdminConfigured()) {
    const cloudHash = await getSettingFromSupabase<string>("admin_password_hash");
    if (typeof cloudHash === "string" && cloudHash.startsWith("$2")) {
      return cloudHash;
    }
  }

  const envHash = (process.env.ADMIN_PASSWORD_HASH || "").trim();
  if (envHash.startsWith("$2")) {
    return envHash;
  }

  if (process.env.NODE_ENV !== "production") {
    const envPlain = (process.env.ADMIN_PASSWORD || "").trim();
    if (envPlain.length >= 8) {
      return bcrypt.hash(envPlain, 10);
    }

    const localHash = getStore().settings?.adminPasswordHash || "";
    if (localHash.startsWith("$2")) {
      return localHash;
    }
  }

  return null;
}

/**
 * Persists a new admin password hash reliably to Supabase (or local store in Node dev).
 */
export async function persistAdminPasswordHash(newHash: string): Promise<boolean> {
  if (isSupabaseAdminConfigured()) {
    const ok = await saveSettingToSupabase("admin_password_hash", newHash);
    if (!ok) return false;
  }

  const db = getStore();
  if (!db.settings) {
    db.settings = { upiId: "", adminPasswordHash: newHash };
  } else {
    db.settings.adminPasswordHash = newHash;
  }
  saveStore(db);

  // If Supabase is not configured, ensure we didn't silently lose the write on a read-only FS
  if (!isSupabaseAdminConfigured() && process.env.NODE_ENV === "production") {
    return false;
  }
  return true;
}

export async function getConfiguredUpiId(): Promise<string> {
  if (isSupabaseAdminConfigured()) {
    try {
      const cloudUpi = await getSettingFromSupabase<string>("upi_id");
      if (typeof cloudUpi === "string" && cloudUpi.trim()) {
        return cloudUpi.trim();
      }
    } catch (err: any) {
      console.warn("[Settings] Falling back from Supabase UPI lookup:", err?.message || err);
    }
  }

  return (
    process.env.UPI_ID ||
    process.env.NEXT_PUBLIC_UPI_ID ||
    getStore().settings?.upiId ||
    ""
  ).trim();
}

export async function persistUpiId(cleanUpi: string): Promise<boolean> {
  if (isSupabaseAdminConfigured()) {
    const ok = await saveSettingToSupabase("upi_id", cleanUpi);
    if (!ok) return false;
  }

  const db = getStore();
  if (!db.settings) {
    db.settings = { upiId: cleanUpi, adminPasswordHash: "" };
  } else {
    db.settings.upiId = cleanUpi;
  }
  saveStore(db);

  if (!isSupabaseAdminConfigured() && process.env.NODE_ENV === "production") {
    return false;
  }
  return true;
}

/**
 * Returns authoritative product catalog for server-side price & availability checks.
 */
export async function getAuthoritativeProducts(): Promise<Product[]> {
  if (isSupabaseAdminConfigured()) {
    const cloud = await fetchProductsFromSupabase();
    if (Array.isArray(cloud) && cloud.length > 0) {
      return cloud;
    }
  }

  const local = getStore().products;
  if (Array.isArray(local) && local.length > 0) {
    return local;
  }

  return defaultStore.products as Product[];
}

export interface PricedOrderItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
  category: string;
  images: string[];
  available: boolean;
}

/**
 * Validates requested items against the authoritative server catalog and computes exact total.
 */
export async function buildVerifiedOrderItems(
  requestedItems: unknown
): Promise<{ items: PricedOrderItem[]; total: number }> {
  if (!Array.isArray(requestedItems) || requestedItems.length === 0) {
    throw new Error("Your bag is empty.");
  }
  if (requestedItems.length > 50) {
    throw new Error("Too many distinct items in one order.");
  }

  const catalog = await getAuthoritativeProducts();
  const byId = new Map(catalog.map((p) => [p.id, p]));

  // Merge duplicate item IDs and enforce strict positive integer quantities
  const quantities = new Map<string, number>();
  for (const raw of requestedItems) {
    const id = typeof (raw as any)?.id === "string"
      ? (raw as any).id.trim()
      : typeof (raw as any)?.productId === "string"
      ? (raw as any).productId.trim()
      : "";

    const qty = Number((raw as any)?.quantity);
    if (!id || !Number.isInteger(qty) || qty < 1 || qty > 20) {
      throw new Error("Invalid item or quantity (must be 1–20).");
    }

    const combined = (quantities.get(id) || 0) + qty;
    if (combined > 20) {
      throw new Error("Maximum quantity per item is 20.");
    }
    quantities.set(id, combined);
  }

  const verifiedItems: PricedOrderItem[] = [];
  let total = 0;

  for (const [id, quantity] of quantities.entries()) {
    const product = byId.get(id);
    if (!product) {
      throw new Error("One or more products in your bag no longer exist.");
    }
    if (product.available === false) {
      throw new Error(`"${product.name}" is currently sold out.`);
    }
    const unitPrice = Number(product.price);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      throw new Error(`Invalid catalog pricing for "${product.name}".`);
    }

    verifiedItems.push({
      id: product.id,
      name: product.name,
      price: unitPrice,
      quantity,
      category: product.category,
      images: Array.isArray(product.images) ? product.images.slice(0, 2) : [],
      available: true,
    });
    total += unitPrice * quantity;
  }

  total = Number(total.toFixed(2));
  if (!Number.isFinite(total) || total <= 0) {
    throw new Error("Invalid order total.");
  }

  return { items: verifiedItems, total };
}
