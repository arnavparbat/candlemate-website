/**
 * Shared security helpers: origin resolution, CSPRNG IDs, input sanitization,
 * image magic-byte validation, and timing-safe comparisons.
 */

const ALLOWED_IMAGE_MIME_TYPES = new Set([
  "image/jpeg",
  "image/png",
  "image/webp",
]);

export const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // 2 MB

/**
 * Generates a cryptographically random Order ID (CM-XXXXXXXXXXXXXXXXXXXX, 80 bits).
 */
export function generateOrderId(): string {
  const bytes = new Uint8Array(10);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `CM-${hex}`;
}

/**
 * Generates a random 128-bit tracking token for public order status verification.
 */
export function generateTrackingToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Returns the authoritative application origin from environment configuration.
 * Never trusts spoofable Origin, Host, or X-Forwarded-Host headers in production.
 */
export function getAppOrigin(): string {
  const configured =
    process.env.APP_ORIGIN ||
    process.env.NEXT_PUBLIC_BASE_URL ||
    "";

  if (configured) {
    try {
      const parsed = new URL(configured);
      if (parsed.protocol === "https:" || parsed.protocol === "http:") {
        return parsed.origin;
      }
    } catch {
      // fall through
    }
  }

  if (process.env.NODE_ENV !== "production") {
    return "http://localhost:3000";
  }

  throw new Error("APP_ORIGIN (or NEXT_PUBLIC_BASE_URL) must be configured in production.");
}

/**
 * Verifies a Cloudflare Turnstile token when Turnstile is enabled.
 * In production, if NEXT_PUBLIC_TURNSTILE_SITE_KEY is configured (built into client JS)
 * but TURNSTILE_SECRET_KEY is missing, log a warning and fail closed (return false)
 * so bots cannot bypass verification. When neither key is configured, checkout proceeds normally.
 */
export async function verifyTurnstileToken(
  token: unknown,
  remoteIp?: string
): Promise<boolean> {
  const secret = (process.env.TURNSTILE_SECRET_KEY || "").trim();
  const siteKey = (process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY || "").trim();

  if (!secret) {
    if (process.env.NODE_ENV === "production" && siteKey) {
      console.warn(
        "[Turnstile] NEXT_PUBLIC_TURNSTILE_SITE_KEY is set in production but TURNSTILE_SECRET_KEY is missing; failing closed."
      );
      return false;
    }
    return true;
  }

  if (typeof token !== "string" || !token.trim()) {
    return false;
  }

  try {
    const body = new URLSearchParams({
      secret,
      response: token.trim(),
      ...(remoteIp && remoteIp !== "unknown" ? { remoteip: remoteIp } : {}),
    });

    const res = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    if (!res.ok) return false;
    const data = (await res.json()) as { success?: boolean };
    return Boolean(data?.success);
  } catch {
    return false;
  }
}

/**
 * Constant-time string comparison via Web Crypto / XOR fallback on UTF-8 bytes.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const encoder = new TextEncoder();
  const bufA = encoder.encode(a);
  const bufB = encoder.encode(b);
  if (bufA.length !== bufB.length) return false;
  let diff = 0;
  for (let i = 0; i < bufA.length; i++) {
    diff |= bufA[i] ^ bufB[i];
  }
  return diff === 0;
}

/**
 * Validates and detects image type strictly from binary magic bytes.
 */
export function detectImageFromBytes(
  bytes: Uint8Array
): { mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } | null {
  if (bytes.length < 12) return null;

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mime: "image/jpeg", ext: "jpg" };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }

  return null;
}

/**
 * Parses and validates a base64/data-URL image upload against size, MIME allowlist, and magic bytes.
 */
export function validateImageUpload(
  input: string,
  maxBytes = MAX_IMAGE_BYTES
): { buffer: Buffer; mime: "image/jpeg" | "image/png" | "image/webp"; ext: "jpg" | "png" | "webp" } {
  if (typeof input !== "string" || !input.trim()) {
    throw new Error("Empty image payload.");
  }

  const trimmed = input.trim();
  let base64Body = trimmed;
  const match = trimmed.match(/^data:([^;]+);base64,([A-Za-z0-9+/=]+)$/);
  if (trimmed.startsWith("data:")) {
    if (!match) {
      throw new Error("Invalid image data URL format.");
    }
    const declaredMime = match[1].toLowerCase();
    if (!ALLOWED_IMAGE_MIME_TYPES.has(declaredMime)) {
      throw new Error("Unsupported image type. Only JPEG, PNG, and WebP are allowed.");
    }
    base64Body = match[2];
  }

  // Quick pre-decode length check (~4/3 expansion)
  if (base64Body.length > Math.ceil((maxBytes * 4) / 3) + 16) {
    throw new Error(`Image exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  const buffer = Buffer.from(base64Body, "base64");
  if (buffer.length === 0 || buffer.length > maxBytes) {
    throw new Error(`Image exceeds maximum allowed size of ${Math.round(maxBytes / (1024 * 1024))} MB.`);
  }

  const detected = detectImageFromBytes(buffer);
  if (!detected) {
    throw new Error("Invalid image file content. Only JPEG, PNG, and WebP images are permitted.");
  }

  return { buffer, mime: detected.mime, ext: detected.ext };
}

/**
 * Validates that a product image URL is strictly HTTPS (or a validated JPEG/PNG/WebP data URL).
 */
export function isSafeImageUrl(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 3_000_000) return false;

  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//");
  }

  if (trimmed.startsWith("data:")) {
    try {
      validateImageUpload(trimmed, MAX_IMAGE_BYTES);
      return true;
    } catch {
      return false;
    }
  }

  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Validates customer payload with strict field whitelisting and length bounds.
 */
export function validateCustomerInput(raw: any): {
  name: string;
  address: string;
  phone: string;
  email?: string;
} {
  const name = typeof raw?.name === "string" ? raw.name.trim() : "";
  const address = typeof raw?.address === "string" ? raw.address.trim() : "";
  const phone = typeof raw?.phone === "string" ? raw.phone.trim() : "";
  const email = typeof raw?.email === "string" ? raw.email.trim() : undefined;

  if (name.length < 2 || name.length > 80) {
    throw new Error("Enter a valid name (2–80 characters).");
  }
  if (address.length < 8 || address.length > 300) {
    throw new Error("Enter a complete delivery address (8–300 characters).");
  }
  if (!/^\+?[0-9\s-]{8,16}$/.test(phone)) {
    throw new Error("Enter a valid contact number.");
  }
  if (email && (email.length > 120 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) {
    throw new Error("Enter a valid email address.");
  }

  return { name, address, phone, ...(email ? { email } : {}) };
}

/**
 * Masks customer PII for unauthenticated tracking responses.
 */
export function redactOrderForPublicTrack(order: {
  id: string;
  customer: { name: string; address: string; phone: string };
  items: any[];
  total: number;
  status: string;
  paymentStatus?: string;
  createdAt: string;
}) {
  const rawName = order.customer?.name || "Customer";
  const maskedName =
    rawName.length <= 2
      ? `${rawName[0] || "*"}*`
      : `${rawName.slice(0, 2)}${"*".repeat(Math.min(6, rawName.length - 2))}`;

  const digits = (order.customer?.phone || "").replace(/\D/g, "");
  const maskedPhone = digits.length >= 4 ? `••••••${digits.slice(-4)}` : "••••";

  return {
    id: order.id,
    customer: {
      name: maskedName,
      phone: maskedPhone,
      address: "Verified delivery address on file",
    },
    items: (Array.isArray(order.items) ? order.items : []).map((item) => ({
      id: item.id,
      name: item.name,
      price: Number(item.price) || 0,
      quantity: Number(item.quantity) || 1,
      images: Array.isArray(item.images) ? item.images.slice(0, 1) : [],
    })),
    total: Number(order.total) || 0,
    status: order.status,
    paymentStatus: order.paymentStatus,
    createdAt: order.createdAt,
  };
}
