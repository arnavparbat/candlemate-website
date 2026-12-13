# Candlemate

A warm, mobile-first handmade candle storefront with Cashfree/PhonePe checkout, Supabase persistence, and a real-time studio dashboard.

## Starting the Project

1. Copy `.env.example` to `.env.local` and configure your Supabase, Cashfree, `SESSION_SECRET`, and `ADMIN_PASSWORD_HASH` values.
2. Run `npm install`.
3. Start the Next.js storefront: `npm run dev`, then open `http://localhost:3000`.
4. (Optional) Run the dedicated Order Server: `npm run server` (runs on `http://localhost:4000`).

## Order & Studio Reach

- **Checkout**: Online payment via Cashfree PG (and PhonePe PG) with server-side pricing and cryptographic webhook/callback verification.
- **Studio Alerts**:
  - Authenticated `/admin` dashboard polls `/api/admin/orders` and streams `/api/orders/live` (SSE) to ring an audible chime and highlight new orders.
- **WhatsApp Order Dispatch**: Customers on the checkout confirmation screen can tap a direct WhatsApp button to send the order summary to the studio maker.

## Routes

- `/` — storefront and auto-rotating product cards
- `/products/[id]` — product carousel and candle specifications
- `/cart` — shopping bag with soy wax pour animation
- `/checkout` — delivery details and Cashfree checkout
- `/track` — order tracking (Order ID + last 4 digits of phone, or tracking token)
- `/admin` — live studio dashboard with order tracking and product management
- `/api/orders/live` — authenticated Server-Sent Events stream for live order updates
