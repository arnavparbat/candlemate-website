import { getStore } from "./store";
import { redactOrderForPublicTrack } from "./security";
import {
  isSupabaseAdminConfigured,
  findOrdersForTrackingInSupabase,
} from "./supabase-admin";
import { Order } from "./types";

export type PublicTrackedOrder = ReturnType<typeof redactOrderForPublicTrack>;

export type TrackLookupInput = {
  orderId?: string;
  phoneLast4?: string;
  trackingToken?: string;
  query?: string;
};

export type TrackResult = {
  type: "phone" | "order_id";
  query: string;
  phoneLast10?: string;
  orderId?: string;
  orders: Array<Order | PublicTrackedOrder>;
};

/**
 * Looks up orders securely:
 * - Public callers must provide Order ID + (last 4 digits of phone OR tracking token).
 * - Authenticated admins may query by Order ID or 10-digit phone number.
 */
export async function trackOrders(
  input: TrackLookupInput | string,
  includeFullPii = false
): Promise<TrackResult> {
  const params: TrackLookupInput =
    typeof input === "string" ? { query: input } : input || {};

  const rawQuery = (params.orderId || params.query || "").trim();
  const phoneLast4 = (params.phoneLast4 || "").replace(/\D/g, "");
  const trackingToken = (params.trackingToken || "").trim();

  if (!rawQuery || rawQuery.length > 64) {
    return {
      type: "order_id",
      query: "",
      orders: [],
    };
  }

  const digitsOnly = rawQuery.replace(/\D/g, "");
  const isAdminPhoneSearch = includeFullPii && digitsOnly.length >= 10;

  if (!includeFullPii && phoneLast4.length !== 4 && trackingToken.length < 16) {
    return {
      type: "order_id",
      query: rawQuery,
      orders: [],
    };
  }

  let matchedOrders: Order[] = [];

  if (isSupabaseAdminConfigured()) {
    try {
      const sbResult = await findOrdersForTrackingInSupabase({
        orderId: rawQuery,
        phoneLast4,
        trackingToken,
        includeFullPii,
        rawPhoneQuery: isAdminPhoneSearch ? rawQuery : undefined,
      });
      if (sbResult && Array.isArray(sbResult.orders)) {
        matchedOrders = sbResult.orders;
      }
    } catch (err) {
      console.warn("Could not query Supabase for tracking:", err);
    }
  }

  // Fallback/merge with local store orders (for local dev or in-memory runs)
  try {
    const store = getStore();
    if (store && Array.isArray(store.orders)) {
      const seen = new Set(matchedOrders.map((o) => o.id));
      for (const order of store.orders) {
        if (seen.has(order.id)) continue;
        if (isAdminPhoneSearch) {
          const phoneLast10 = digitsOnly.slice(-10);
          const p = (order.customer?.phone || "").replace(/\D/g, "");
          if (p.endsWith(phoneLast10) || p.slice(-10) === phoneLast10) {
            matchedOrders.push(order);
            seen.add(order.id);
          }
        } else {
          const cleanId = rawQuery.toUpperCase();
          const oId = (order.id || "").trim().toUpperCase();
          if (oId === cleanId || oId === `CM-${cleanId}`) {
            if (!includeFullPii) {
              const p = (order.customer?.phone || "").replace(/\D/g, "");
              if (phoneLast4.length !== 4 || p.slice(-4) !== phoneLast4) {
                continue;
              }
            }
            matchedOrders.push(order);
            seen.add(order.id);
          }
        }
      }
    }
  } catch (err) {
    console.warn("Could not load local store for tracking:", err);
  }

  matchedOrders.sort((a, b) => {
    const timeA = new Date(a.createdAt || 0).getTime();
    const timeB = new Date(b.createdAt || 0).getTime();
    return timeB - timeA;
  });

  const formattedOrders = includeFullPii
    ? matchedOrders
    : matchedOrders.map(redactOrderForPublicTrack);

  if (isAdminPhoneSearch) {
    const phoneLast10 = digitsOnly.slice(-10);
    return {
      type: "phone",
      query: rawQuery,
      phoneLast10,
      orders: formattedOrders,
    };
  }

  const cleanId = rawQuery.toUpperCase();
  return {
    type: "order_id",
    query: rawQuery,
    orderId: cleanId,
    orders: formattedOrders.slice(0, 1),
  };
}
