import { createClient, SupabaseClient } from "@supabase/supabase-js";

function cleanSupabaseUrl(url?: string): string {
  if (!url) return "";
  return url.replace(/\/rest\/v1\/?$/, "").replace(/\/$/, "");
}

export function getPublicSupabaseUrl(): string {
  const envUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim();
  if (
    !envUrl ||
    !envUrl.startsWith("https://") ||
    envUrl.includes("your-project-id") ||
    envUrl.includes("placeholder")
  ) {
    return "";
  }
  return cleanSupabaseUrl(envUrl);
}

export function getPublicSupabaseAnonKey(): string {
  const envKey = (process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "").trim();
  if (
    !envKey ||
    envKey.length < 20 ||
    envKey.includes("your-supabase-anon-key") ||
    envKey.includes("placeholder")
  ) {
    return "";
  }
  return envKey;
}

export function isSupabaseConfigured(): boolean {
  return Boolean(getPublicSupabaseUrl() && getPublicSupabaseAnonKey());
}

let cachedPublicClient: SupabaseClient | null = null;

export function getSupabase(): SupabaseClient | null {
  if (!isSupabaseConfigured()) return null;
  if (!cachedPublicClient) {
    cachedPublicClient = createClient(getPublicSupabaseUrl(), getPublicSupabaseAnonKey());
  }
  return cachedPublicClient;
}
