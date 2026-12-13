import { getCloudflareContext } from "@opennextjs/cloudflare";
import { NextResponse } from "next/server";

type Bucket = { count: number; resetAt: number };
type RateLimitResult = { allowed: boolean; retryAfterSec: number };
type KvNamespaceLike = {
  get<T = unknown>(key: string, type: "json"): Promise<T | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

declare global {
  var __candlemateRateLimitMap: Map<string, Bucket> | undefined;
}

const buckets: Map<string, Bucket> =
  globalThis.__candlemateRateLimitMap ||
  (globalThis.__candlemateRateLimitMap = new Map());

export function getClientIp(req: Request): string {
  const cfIp = req.headers.get("cf-connecting-ip");
  if (cfIp) return cfIp.trim();
  const realIp = req.headers.get("x-real-ip");
  if (realIp) return realIp.trim();
  const xff = req.headers.get("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

function checkInMemoryRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number,
  now: number
): RateLimitResult {
  if (buckets.size > 2000) {
    for (const [k, v] of buckets.entries()) {
      if (v.resetAt <= now) buckets.delete(k);
    }
  }

  const existing = buckets.get(key);
  if (!existing || existing.resetAt <= now) {
    buckets.set(key, { count: 1, resetAt: now + windowMs });
    return { allowed: true, retryAfterSec: 0 };
  }

  if (existing.count >= maxRequests) {
    const retryAfterSec = Math.max(1, Math.ceil((existing.resetAt - now) / 1000));
    return { allowed: false, retryAfterSec };
  }

  existing.count += 1;
  return { allowed: true, retryAfterSec: 0 };
}

async function getRateLimitKv(): Promise<KvNamespaceLike | null> {
  try {
    const ctx = await getCloudflareContext({ async: true });
    const env = ctx?.env as (CloudflareEnv & { RATE_LIMIT_KV?: KvNamespaceLike }) | undefined;
    return env?.RATE_LIMIT_KV ?? null;
  } catch {
    return null;
  }
}

/**
 * Checks per-key rate limit using Cloudflare Workers KV when bound, falling
 * back to the per-isolate Map in local development or on transient KV errors.
 */
export async function checkRateLimit(
  key: string,
  maxRequests: number,
  windowMs: number
): Promise<RateLimitResult> {
  const now = Date.now();
  const local = buckets.get(key);
  if (local && local.resetAt > now && local.count >= maxRequests) {
    return {
      allowed: false,
      retryAfterSec: Math.max(1, Math.ceil((local.resetAt - now) / 1000)),
    };
  }

  const kv = await getRateLimitKv();
  if (!kv) {
    return checkInMemoryRateLimit(key, maxRequests, windowMs, now);
  }

  try {
    const kvKey = `rl:${key}`;
    const existing = await kv.get<Bucket>(kvKey, "json");

    if (!existing || existing.resetAt <= now) {
      const nextBucket: Bucket = { count: 1, resetAt: now + windowMs };
      const ttl = Math.max(60, Math.ceil(windowMs / 1000));
      buckets.set(key, nextBucket);
      await kv.put(kvKey, JSON.stringify(nextBucket), { expirationTtl: ttl });
      return { allowed: true, retryAfterSec: 0 };
    }

    if (existing.count >= maxRequests) {
      buckets.set(key, existing);
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)),
      };
    }

    const updatedBucket: Bucket = { count: existing.count + 1, resetAt: existing.resetAt };
    const remainingTtl = Math.max(60, Math.ceil((existing.resetAt - now) / 1000));
    buckets.set(key, updatedBucket);
    await kv.put(kvKey, JSON.stringify(updatedBucket), { expirationTtl: remainingTtl });
    return { allowed: true, retryAfterSec: 0 };
  } catch (err: any) {
    console.warn("[RateLimit KV] Falling back to memory:", err?.message || err);
    return checkInMemoryRateLimit(key, maxRequests, windowMs, now);
  }
}

export function rateLimitResponse(retryAfterSec: number): NextResponse {
  return NextResponse.json(
    { error: "Too many requests. Please wait a moment and try again." },
    {
      status: 429,
      headers: {
        "Retry-After": String(retryAfterSec),
      },
    }
  );
}
