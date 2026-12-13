import { getStore } from "./store";
import { redactOrderForPublicTrack } from "./security";
import {
  isSupabaseAdminConfigured,
  findOrdersForTrackingInSupabase,
} from "./supabase-admin";
import { Order } from "./types";

export type PublicTrackedOrder = ReturnType<typeof redactOrderForPublicTrack>;

export type TrackResult = {
  type: "phone" | "order_id";
  query: string;
  phoneLast10?: string;
  orderId?: string;
  orders: Array<Order | PublicTrackedOrder>;
};

/**
 * Searches orders by either Order ID or Customer Phone Number using targeted queries.
 * Redacts sensitive customer PII on unauthenticated public lookups.
 */
export async function trackOrders(query: string, includeFullPii = false): Promise<TrackResult> {
  const trimmed = (query || "").trim();
  if (!trimmed || trimmed.length > 64) {
    return {
      type: "order_id",
      query: "",
      orders: [],
    };
  }

  const digitsOnly = trimmed.replace(/\D/g, "");
  let matchedOrders: Order[] = [];

  if (isSupabaseAdminConfigured()) {
    try {
      const sbResult = await findOrdersForTrackingInSupabase(trimmed);
      if (sbResult && Array.isArray(sbResult.orders)) {
        matchedOrders = sbResult.orders;
      }
    } catch (err) {
      console.warn("Could not query Supabase for tracking:", err);
    }
  }

  // Merge/fallback with local store orders
  try {
    const store = getStore();
    if (store && Array.isArray(store.orders)) {
      const seen = new Set(matchedOrders.map((o) => o.id));
      for (const order of store.orders) {
        if (seen.has(order.id)) continue;
        if (digitsOnly.length >= 10) {
          const phoneLast10 = digitsOnly.slice(-10);
          const p = (order.customer?.phone || "").replace(/\D/g, "");
          if (p.endsWith(phoneLast10) || p.slice(-10) === phoneLast10) {
            matchedOrders.push(order);
            seen.add(order.id);
          }
        } else {
          const cleanId = trimmed.toUpperCase();
          const oId = (order.id || "").trim().toUpperCase();
          if (oId === cleanId || oId === `CM-${cleanId}`) {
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

  if (digitsOnly.length >= 10) {
    const phoneLast10 = digitsOnly.slice(-10);
    return {
      type: "phone",
      query: trimmed,
      phoneLast10,
      orders: formattedOrders,
    };
  }

  const cleanId = trimmed.toUpperCase();
  return {
    type: "order_id",
    query: trimmed,
    orderId: cleanId,
    orders: formattedOrders.slice(0, 1),
  };
}
