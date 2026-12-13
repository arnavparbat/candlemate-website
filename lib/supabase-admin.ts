import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { Order, Product } from "./types";
import { validateImageUpload } from "./security";

function cleanUrl(url?: string): string {
  if (!url) return "";
  return url.replace(/\/rest\/v1\/?$/, "").replace(/\/$/, "");
}

function getServerSupabaseUrl(): string {
  const url = (process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  if (
    !url ||
    !url.startsWith("https://") ||
    url.includes("your-project-id") ||
    url.includes("placeholder")
  ) {
    return "";
  }
  return cleanUrl(url);
}

function getServiceRoleKey(): string {
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY || "").trim();
  if (!key || key.length < 20 || key.includes("your-supabase")) {
    return "";
  }
  return key;
}

export function isSupabaseAdminConfigured(): boolean {
  return Boolean(getServerSupabaseUrl() && getServiceRoleKey());
}

let cachedAdminClient: SupabaseClient | null = null;

export function getSupabaseAdmin(): SupabaseClient | null {
  if (!isSupabaseAdminConfigured()) return null;
  if (!cachedAdminClient) {
    cachedAdminClient = createClient(getServerSupabaseUrl(), getServiceRoleKey(), {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
      },
    });
  }
  return cachedAdminClient;
}

function mapOrderRow(row: any): Order {
  return {
    id: row.id,
    customer: {
      name: row.customer_name,
      phone: row.customer_phone,
      address: row.customer_address,
    },
    items: Array.isArray(row.items) ? row.items : [],
    total: Number(row.total) || 0,
    status: row.status,
    paymentMethod: row.payment_method || undefined,
    paymentStatus: row.payment_status || undefined,
    transactionId: row.transaction_id || undefined,
    phonepeTransactionId: row.phonepe_transaction_id || undefined,
    cashfreeOrderId: row.cashfree_order_id || undefined,
    cashfreePaymentId: row.cashfree_payment_id || undefined,
    paidAt: row.paid_at || undefined,
    screenshot: row.screenshot || undefined,
    screenshotExpired: Boolean(row.screenshot_expired),
    screenshotExpiresAt: row.screenshot_expires_at || undefined,
    createdAt: row.created_at,
  };
}

/**
 * Validates and uploads a payment screenshot to the private 'payment-proofs' bucket.
 * Returns a storage pointer string (`storage:receipts/<id>.<ext>`).
 */
export async function uploadScreenshotToSupabase(
  orderId: string,
  base64OrDataUrl: string
): Promise<string | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  const { buffer, mime, ext } = validateImageUpload(base64OrDataUrl);
  const safeOrderId = orderId.replace(/[^A-Za-z0-9_-]/g, "");
  const filePath = `receipts/${safeOrderId}.${ext}`;

  const { error } = await admin.storage
    .from("payment-proofs")
    .upload(filePath, buffer, {
      contentType: mime,
      upsert: false,
    });

  if (error) {
    console.error("[Supabase Storage] Upload error:", error.message);
    return null;
  }

  return `storage:${filePath}`;
}

/**
 * Generates a short-lived signed URL for an admin-only screenshot preview.
 */
export async function resolveAdminScreenshotUrl(
  storedValue?: string | null,
  expiresInSeconds = 120
): Promise<string | undefined> {
  if (!storedValue) return undefined;
  if (!storedValue.startsWith("storage:")) {
    return storedValue;
  }

  const admin = getSupabaseAdmin();
  if (!admin) return undefined;

  const objectPath = storedValue.slice("storage:".length);
  const { data, error } = await admin.storage
    .from("payment-proofs")
    .createSignedUrl(objectPath, expiresInSeconds);

  if (error || !data?.signedUrl) {
    return undefined;
  }
  return data.signedUrl;
}

export async function insertOrderToSupabase(
  order: Order,
  trackingToken?: string
): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    const { error } = await admin.from("orders").insert([
      {
        id: order.id,
        customer_name: order.customer.name,
        customer_phone: order.customer.phone,
        customer_address: order.customer.address,
        items: order.items,
        total: order.total,
        status: order.status,
        payment_method: order.paymentMethod || null,
        payment_status: order.paymentStatus || null,
        transaction_id: order.transactionId || null,
        phonepe_transaction_id: order.phonepeTransactionId || null,
        cashfree_order_id: order.cashfreeOrderId || null,
        cashfree_payment_id: order.cashfreePaymentId || null,
        paid_at: order.paidAt || null,
        tracking_token: trackingToken || null,
        screenshot: order.screenshot || null,
        screenshot_expired: order.screenshotExpired || false,
        screenshot_expires_at: order.screenshotExpiresAt || null,
        created_at: order.createdAt || new Date().toISOString(),
      },
    ]);

    if (error) {
      console.error("[Supabase DB] Error inserting order:", error.message);
      return false;
    }
    return true;
  } catch (err: any) {
    console.error("[Supabase DB] Unexpected error inserting order:", err.message);
    return false;
  }
}

export async function fetchOrdersFromSupabase(): Promise<Order[] | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  try {
    const { data, error } = await admin
      .from("orders")
      .select("*")
      .neq("id", "__SYSTEM_STORE_PRODUCTS__")
      .neq("id", "__SYSTEM_STORE_CATEGORIES__")
      .neq("status", "SYSTEM_INTERNAL")
      .neq("status", "Archived")
      .order("created_at", { ascending: false })
      .limit(500);

    if (error) {
      console.error("[Supabase DB] Error fetching orders:", error.message);
      return null;
    }

    return (data || []).map(mapOrderRow);
  } catch (err: any) {
    console.error("[Supabase DB] Unexpected error fetching orders:", err.message);
    return null;
  }
}

export async function fetchOrderByIdFromSupabase(orderId: string): Promise<Order | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  try {
    const { data, error } = await admin
      .from("orders")
      .select("*")
      .eq("id", orderId)
      .neq("status", "SYSTEM_INTERNAL")
      .maybeSingle();

    if (error || !data) return null;
    return mapOrderRow(data);
  } catch {
    return null;
  }
}

export async function fetchOrderByPhonePeTxnFromSupabase(
  merchantTransactionId: string
): Promise<Order | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  try {
    const { data, error } = await admin
      .from("orders")
      .select("*")
      .eq("phonepe_transaction_id", merchantTransactionId)
      .maybeSingle();

    if (error || !data) return null;
    return mapOrderRow(data);
  } catch {
    return null;
  }
}

export async function findOrdersForTrackingInSupabase(params: {
  orderId?: string;
  phoneLast4?: string;
  trackingToken?: string;
  includeFullPii?: boolean;
  rawPhoneQuery?: string;
}): Promise<{ type: "phone" | "order_id"; orders: Order[] } | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  // Admin-only phone history lookup
  if (params.includeFullPii && params.rawPhoneQuery) {
    const digitsOnly = params.rawPhoneQuery.replace(/\D/g, "");
    if (digitsOnly.length >= 10) {
      const last10 = digitsOnly.slice(-10);
      const { data, error } = await admin
        .from("orders")
        .select("*")
        .ilike("customer_phone", `%${last10}`)
        .neq("status", "SYSTEM_INTERNAL")
        .order("created_at", { ascending: false })
        .limit(25);

      if (error) return null;
      return { type: "phone", orders: (data || []).map(mapOrderRow) };
    }
  }

  const cleanId = (params.orderId || "").trim().toUpperCase();
  if (!cleanId) return { type: "order_id", orders: [] };

  const candidates = cleanId.startsWith("CM-") ? [cleanId] : [cleanId, `CM-${cleanId}`];
  const { data, error } = await admin
    .from("orders")
    .select("*")
    .in("id", candidates)
    .neq("status", "SYSTEM_INTERNAL")
    .limit(1);

  if (error || !data || data.length === 0) {
    return { type: "order_id", orders: [] };
  }

  const row = data[0];
  if (!params.includeFullPii) {
    const storedToken = typeof row.tracking_token === "string" ? row.tracking_token : "";
    const providedToken = (params.trackingToken || "").trim();
    const tokenMatch =
      Boolean(storedToken) &&
      Boolean(providedToken) &&
      storedToken.length === providedToken.length &&
      (() => {
        let diff = 0;
        for (let i = 0; i < storedToken.length; i++) {
          diff |= storedToken.charCodeAt(i) ^ providedToken.charCodeAt(i);
        }
        return diff === 0;
      })();

    const phoneDigits = String(row.customer_phone || "").replace(/\D/g, "");
    const providedLast4 = (params.phoneLast4 || "").replace(/\D/g, "");
    const last4Match =
      providedLast4.length === 4 &&
      phoneDigits.length >= 4 &&
      phoneDigits.slice(-4) === providedLast4;

    if (!tokenMatch && !last4Match) {
      return { type: "order_id", orders: [] };
    }
  }

  return { type: "order_id", orders: [mapOrderRow(row)] };
}

export async function updateOrderPaymentInSupabase(
  orderId: string,
  patch: {
    status: string;
    paymentStatus: "PENDING" | "SUCCESS" | "FAILED";
    paymentMethod?: string;
    transactionId?: string;
    cashfreeOrderId?: string;
    cashfreePaymentId?: string;
    paidAt?: string;
    screenshot?: string;
  }
): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    const updatePayload: Record<string, unknown> = {
      status: patch.status,
      payment_status: patch.paymentStatus,
    };
    if (patch.paymentMethod !== undefined) updatePayload.payment_method = patch.paymentMethod;
    if (patch.transactionId !== undefined) updatePayload.transaction_id = patch.transactionId;
    if (patch.cashfreeOrderId !== undefined) updatePayload.cashfree_order_id = patch.cashfreeOrderId;
    if (patch.cashfreePaymentId !== undefined) updatePayload.cashfree_payment_id = patch.cashfreePaymentId;
    if (patch.paidAt !== undefined) updatePayload.paid_at = patch.paidAt;
    if (patch.screenshot !== undefined) updatePayload.screenshot = patch.screenshot;

    const { error } = await admin.from("orders").update(updatePayload).eq("id", orderId);
    if (error) {
      console.error("[Supabase DB] Error updating payment:", error.message);
      return false;
    }
    return true;
  } catch (err: any) {
    console.error("[Supabase DB] Unexpected payment update error:", err.message);
    return false;
  }
}

export async function updateOrderStatusInSupabase(
  id: string,
  status: string
): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    const { error } = await admin.from("orders").update({ status }).eq("id", id);
    if (error) {
      console.error("[Supabase DB] Error updating status:", error.message);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export async function deleteScreenshotFromSupabase(id: string): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    await admin
      .from("orders")
      .update({ screenshot: null, screenshot_expired: true })
      .eq("id", id);

    const safeId = id.replace(/[^A-Za-z0-9_-]/g, "");
    await admin.storage.from("payment-proofs").remove([
      `receipts/${safeId}.jpg`,
      `receipts/${safeId}.png`,
      `receipts/${safeId}.webp`,
    ]);
    return true;
  } catch (err: any) {
    console.error("[Supabase DB] Error deleting screenshot:", err.message);
    return false;
  }
}

export async function fetchProductsFromSupabase(): Promise<Product[] | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  try {
    const { data: tableData, error: tableErr } = await admin
      .from("products")
      .select("*")
      .order("sort_order", { ascending: true })
      .order("created_at", { ascending: false });

    if (!tableErr && Array.isArray(tableData) && tableData.length > 0) {
      return tableData.map((r: any) => ({
        id: r.id,
        name: r.name,
        price: Number(r.price) || 0,
        description: r.description || "",
        burnTime: r.burn_time || "",
        ingredients: r.ingredients || "",
        wickSize: r.wick_size || "",
        candleDimensions: r.candle_dimensions || "",
        fragrance: r.fragrance || "",
        category: r.category || "Jar candle",
        images: Array.isArray(r.images) ? r.images : [],
        available: r.available !== false,
      }));
    }

    // Legacy fallback if products are still in __SYSTEM_STORE_PRODUCTS__
    const { data, error } = await admin
      .from("orders")
      .select("items")
      .eq("id", "__SYSTEM_STORE_PRODUCTS__")
      .maybeSingle();

    if (!error && data?.items && Array.isArray(data.items) && data.items.length > 0) {
      return data.items as Product[];
    }

    return null;
  } catch (err: any) {
    console.warn("[Supabase DB] Could not fetch cloud products:", err.message);
    return null;
  }
}

export async function saveProductsToSupabase(products: Product[]): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    const rows = products.map((p, idx) => ({
      id: p.id,
      name: p.name,
      price: Number(p.price) || 0,
      description: p.description || "",
      burn_time: p.burnTime || "",
      ingredients: p.ingredients || "",
      wick_size: p.wickSize || "",
      candle_dimensions: p.candleDimensions || "",
      fragrance: p.fragrance || "",
      category: p.category || "",
      images: Array.isArray(p.images) ? p.images : [],
      available: p.available !== false,
      sort_order: idx,
      updated_at: new Date().toISOString(),
    }));

    if (rows.length > 0) {
      const { error: upsertErr } = await admin.from("products").upsert(rows);
      if (upsertErr) {
        console.error("[Supabase DB] Error upserting products table:", upsertErr.message);
        return false;
      }
    }

    // Remove deleted products from dedicated table
    const { data: existingIds } = await admin.from("products").select("id");
    if (Array.isArray(existingIds)) {
      const keep = new Set(products.map((p) => p.id));
      const toDelete = existingIds.map((r: any) => r.id).filter((id: string) => !keep.has(id));
      if (toDelete.length > 0) {
        await admin.from("products").delete().in("id", toDelete);
      }
    }

    return true;
  } catch (err: any) {
    console.error("[Supabase DB] Unexpected error syncing products:", err.message);
    return false;
  }
}

export async function getSettingFromSupabase<T = unknown>(key: string): Promise<T | null> {
  const admin = getSupabaseAdmin();
  if (!admin) return null;

  const { data, error } = await admin
    .from("store_settings")
    .select("value")
    .eq("key", key)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to read store_settings (${key}): ${error.message}`);
  }

  if (data && data.value !== undefined) {
    return data.value as T;
  }
  return null;
}

export async function saveSettingToSupabase(key: string, value: unknown): Promise<boolean> {
  const admin = getSupabaseAdmin();
  if (!admin) return false;

  try {
    const { error } = await admin.from("store_settings").upsert([
      {
        key,
        value,
        updated_at: new Date().toISOString(),
      },
    ]);
    return !error;
  } catch {
    return false;
  }
}

export async function fetchCategoriesFromSupabase(): Promise<string[] | null> {
  const fromSettings = await getSettingFromSupabase<string[]>("categories");
  if (Array.isArray(fromSettings)) return fromSettings;

  const admin = getSupabaseAdmin();
  if (!admin) return null;

  try {
    const { data, error } = await admin
      .from("orders")
      .select("items")
      .eq("id", "__SYSTEM_STORE_CATEGORIES__")
      .maybeSingle();

    if (!error && data?.items && Array.isArray(data.items)) {
      return data.items as string[];
    }
    return null;
  } catch {
    return null;
  }
}

export async function saveCategoriesToSupabase(categories: string[]): Promise<boolean> {
  return saveSettingToSupabase("categories", categories);
}
