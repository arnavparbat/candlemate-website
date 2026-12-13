import "./globals.css";
import type { Metadata } from "next";
import { headers } from "next/headers";
import StorefrontProviders from "@/components/storefront";

export const metadata: Metadata = {
  title: "Candlemate | Made for slow moments",
  description: "Hand-poured natural candles",
  icons: {
    icon: "/logo.png",
    apple: "/logo.png",
  },
};

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  // Reading x-nonce opts pages into dynamic rendering so Next.js attaches per-request CSP nonces.
  const nonce = (await headers()).get("x-nonce") || undefined;

  return (
    <html lang="en" data-csp-nonce={nonce ? "active" : undefined}>
      <body>
        <StorefrontProviders>{children}</StorefrontProviders>
      </body>
    </html>
  );
}
