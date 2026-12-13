/**
 * Candlemate Dedicated Order Server (Hardened)
 *
 * Handles authenticated order forwarding, 3-day payment screenshot expiration,
 * and studio SSE notifications.
 *
 * Required env:
 *   ORDER_SERVER_SECRET=<strong-random-bearer-secret>
 *   ALLOWED_ORIGINS=http://localhost:3000,https://your-domain.com
 */

const http = require("http");
const https = require("https");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const url = require("url");

const PORT = process.env.PORT || process.env.ORDER_SERVER_PORT || 4000;
const DB_PATH =
  process.env.DATA_FILE_PATH || path.join(__dirname, "..", "data", "store.json");
const THREE_DAYS_MS = 3 * 24 * 60 * 60 * 1000;
const VALID_STATUSES = new Set([
  "Payment Pending",
  "Order Received",
  "Preparing",
  "Out for Delivery",
  "Delivered",
  "Payment Failed",
]);

const sseClients = new Set();

function getAllowedOrigins() {
  const raw = process.env.ALLOWED_ORIGINS || process.env.APP_ORIGIN || "http://localhost:3000";
  return new Set(
    raw
      .split(",")
      .map((s) => s.trim().replace(/\/$/, ""))
      .filter(Boolean)
  );
}

function getCorsHeaders(req) {
  const origin = (req.headers.origin || "").replace(/\/$/, "");
  const allowed = getAllowedOrigins();
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, PATCH, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    Vary: "Origin",
  };
  if (origin && allowed.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function isAuthorized(req) {
  const secret = (process.env.ORDER_SERVER_SECRET || "").trim();
  if (!secret) return false;

  const authHeader = req.headers.authorization || "";
  if (!authHeader.startsWith("Bearer ")) return false;

  const provided = authHeader.slice("Bearer ".length).trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(secret, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function loadStore() {
  try {
    if (fs.existsSync(DB_PATH)) {
      const raw = fs.readFileSync(DB_PATH, "utf8");
      if (raw) {
        const data = JSON.parse(raw);
        if (pruneScreenshots(data)) {
          saveStore(data);
        }
        return data;
      }
    }
  } catch (err) {
    console.error("[OrderServer] Error reading store:", err.message);
  }

  return {
    settings: { upiId: process.env.UPI_ID || "", adminPasswordHash: "" },
    products: [],
    orders: [],
  };
}

function saveStore(data) {
  try {
    fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
    fs.writeFileSync(DB_PATH, JSON.stringify(data, null, 2), "utf8");
    return true;
  } catch (err) {
    console.error("[OrderServer] Error saving store:", err.message);
    return false;
  }
}

function pruneScreenshots(store) {
  if (!store || !Array.isArray(store.orders)) return false;
  let modified = false;
  const now = Date.now();

  for (const order of store.orders) {
    if (order.screenshot) {
      const createdTime = new Date(order.createdAt).getTime();
      const expiresTime = order.screenshotExpiresAt
        ? new Date(order.screenshotExpiresAt).getTime()
        : createdTime + THREE_DAYS_MS;

      if (now >= expiresTime) {
        delete order.screenshot;
        order.screenshotExpired = true;
        modified = true;
      }
    }
  }
  return modified;
}

function broadcastToStudio(eventData) {
  const payload = `data: ${JSON.stringify(eventData)}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
    }
  }
}

function triggerStudioWebhook(order) {
  const webhookUrl = process.env.STUDIO_WEBHOOK_URL;
  if (!webhookUrl) return;

  try {
    const parsed = new URL(webhookUrl);
    if (parsed.protocol !== "https:") {
      console.warn("[OrderServer] Ignoring non-HTTPS STUDIO_WEBHOOK_URL.");
      return;
    }

    const postData = JSON.stringify({
      content: `🕯️ New Order Received: ${order.id} (₹${order.total})`,
      orderId: order.id,
      total: order.total,
    });

    const req = https.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || 443,
        path: parsed.pathname + parsed.search,
        method: "POST",
        timeout: 5000,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(postData),
        },
      },
      (res) => res.resume()
    );
    req.on("timeout", () => req.destroy());
    req.on("error", (err) => console.warn("[OrderServer] Webhook failed:", err.message));
    req.write(postData);
    req.end();
  } catch (err) {
    console.warn("[OrderServer] Webhook error:", err.message);
  }
}

function parseJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
      if (body.length > 5 * 1024 * 1024) {
        req.destroy();
        reject(new Error("Payload too large"));
      }
    });
    req.on("end", () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch (err) {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function isSafeScreenshotInput(val) {
  if (typeof val !== "string" || !val.trim()) return false;
  const trimmed = val.trim();
  if (trimmed.length > 3 * 1024 * 1024) return false;
  if (/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(trimmed)) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function sendJson(req, res, statusCode, data) {
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "X-Content-Type-Options": "nosniff",
    ...getCorsHeaders(req),
  });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const parsedUrl = url.parse(req.url, true);
  const pathname = parsedUrl.pathname;
  const method = req.method.toUpperCase();

  if (method === "OPTIONS") {
    res.writeHead(204, getCorsHeaders(req));
    return res.end();
  }

  // Minimal unauthenticated health check (no PII or internal counts)
  if (pathname === "/api/health" || pathname === "/health") {
    return sendJson(req, res, 200, {
      status: "ok",
      service: "candlemate-order-server",
      timestamp: new Date().toISOString(),
    });
  }

  // Require Bearer authentication on all operational routes
  if (!(process.env.ORDER_SERVER_SECRET || "").trim()) {
    return sendJson(req, res, 503, { error: "ORDER_SERVER_SECRET is not configured." });
  }
  if (!isAuthorized(req)) {
    return sendJson(req, res, 401, { error: "Unauthorized" });
  }

  // Server-Sent Events for authenticated Studio Dashboard
  if (pathname === "/api/orders/live" || pathname === "/live") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      ...getCorsHeaders(req),
    });

    res.write(
      `data: ${JSON.stringify({
        type: "CONNECTED",
        connectedAt: new Date().toISOString(),
      })}\n\n`
    );

    sseClients.add(res);
    req.on("close", () => {
      sseClients.delete(res);
    });
    return;
  }

  // Create Order (recomputing authoritative catalog prices server-side)
  if (pathname === "/api/orders" && method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const name = typeof body.customer?.name === "string" ? body.customer.name.trim() : "";
      const address = typeof body.customer?.address === "string" ? body.customer.address.trim() : "";
      const phone = typeof body.customer?.phone === "string" ? body.customer.phone.trim() : "";

      if (
        name.length < 2 ||
        name.length > 80 ||
        address.length < 8 ||
        address.length > 300 ||
        !/^\+?[0-9\s-]{8,16}$/.test(phone)
      ) {
        return sendJson(req, res, 400, {
          error: "Please enter your name, full address, and a valid contact number.",
        });
      }

      if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > 50) {
        return sendJson(req, res, 400, { error: "Your bag is empty." });
      }

      const store = loadStore();
      const byId = new Map((store.products || []).map((p) => [p.id, p]));
      const verifiedItems = [];
      let total = 0;

      for (const rawItem of body.items) {
        const product = byId.get(rawItem?.id);
        const qty = Number(rawItem?.quantity);
        if (!product || product.available === false || !Number.isInteger(qty) || qty < 1 || qty > 20) {
          return sendJson(req, res, 400, { error: "Invalid product or quantity." });
        }
        const unitPrice = Number(product.price);
        if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
          return sendJson(req, res, 400, { error: "Invalid catalog pricing." });
        }
        verifiedItems.push({
          id: product.id,
          name: product.name,
          price: unitPrice,
          quantity: qty,
          category: product.category,
          images: Array.isArray(product.images) ? product.images.slice(0, 2) : [],
          available: true,
        });
        total += unitPrice * qty;
      }

      const now = new Date();
      const screenshotExpiresAt = new Date(now.getTime() + THREE_DAYS_MS).toISOString();
      const orderId = `CM-${crypto.randomBytes(10).toString("hex").toUpperCase()}`;

      let validScreenshot;
      if (body.screenshot !== undefined && body.screenshot !== null && body.screenshot !== "") {
        if (!isSafeScreenshotInput(body.screenshot)) {
          return sendJson(req, res, 400, { error: "Invalid payment screenshot format." });
        }
        validScreenshot = body.screenshot.trim();
      }

      const newOrder = {
        id: orderId,
        customer: { name, address, phone },
        items: verifiedItems,
        total: Number(total.toFixed(2)),
        status: "Order Received",
        screenshot: validScreenshot,
        screenshotExpiresAt: validScreenshot ? screenshotExpiresAt : undefined,
        createdAt: now.toISOString(),
      };

      store.orders.unshift(newOrder);
      saveStore(store);

      console.log(`[OrderServer] Order recorded: ${newOrder.id} (₹${newOrder.total})`);

      broadcastToStudio({
        type: "NEW_ORDER",
        order: newOrder,
        timestamp: Date.now(),
      });
      triggerStudioWebhook(newOrder);

      return sendJson(req, res, 201, newOrder);
    } catch (err) {
      const code = err.message === "Invalid JSON" || err.message === "Payload too large" ? 400 : 500;
      return sendJson(req, res, code, { error: code === 400 ? err.message : "Order error." });
    }
  }

  // Fetch Orders
  if ((pathname === "/api/orders" || pathname === "/api/admin/orders") && method === "GET") {
    const store = loadStore();
    return sendJson(req, res, 200, store.orders);
  }

  // Update Order Status
  const statusMatch = pathname.match(/^\/api\/(?:admin\/)?orders\/([^/]+)\/status$/);
  if (statusMatch && (method === "PATCH" || method === "PUT")) {
    try {
      const orderId = decodeURIComponent(statusMatch[1]);
      const body = await parseJsonBody(req);
      if (typeof body.status !== "string" || !VALID_STATUSES.has(body.status)) {
        return sendJson(req, res, 400, { error: "Invalid status" });
      }

      const store = loadStore();
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) {
        return sendJson(req, res, 404, { error: "Order not found." });
      }

      order.status = body.status;
      saveStore(store);

      broadcastToStudio({
        type: "STATUS_UPDATED",
        id: orderId,
        status: body.status,
        timestamp: Date.now(),
      });

      return sendJson(req, res, 200, order);
    } catch (err) {
      const code = err.message === "Invalid JSON" || err.message === "Payload too large" ? 400 : 500;
      return sendJson(req, res, code, { error: code === 400 ? err.message : "Invalid request" });
    }
  }

  // Delete Screenshot Early
  const screenshotMatch = pathname.match(/^\/api\/(?:admin\/)?orders\/([^/]+)\/screenshot$/);
  if (screenshotMatch && method === "DELETE") {
    const orderId = decodeURIComponent(screenshotMatch[1]);
    const store = loadStore();
    const order = store.orders.find((o) => o.id === orderId);

    if (!order) {
      return sendJson(req, res, 404, { error: "Order not found." });
    }

    delete order.screenshot;
    order.screenshotExpired = true;
    saveStore(store);

    broadcastToStudio({
      type: "SCREENSHOT_DELETED",
      id: orderId,
      timestamp: Date.now(),
    });

    return sendJson(req, res, 200, { success: true, message: "Screenshot deleted" });
  }

  // Payment Settings
  if (pathname === "/api/settings/payment" || pathname === "/api/admin/settings/payment") {
    const store = loadStore();
    if (method === "GET") {
      return sendJson(req, res, 200, { upiId: store.settings?.upiId || "" });
    }
    if (method === "PUT" || method === "POST") {
      try {
        const body = await parseJsonBody(req);
        const cleanUpi = typeof body.upiId === "string" ? body.upiId.trim() : "";
        if (!cleanUpi || cleanUpi.length > 100 || !/^[-.a-zA-Z0-9_]+@[a-zA-Z0-9.-]+$/.test(cleanUpi)) {
          return sendJson(req, res, 400, { error: "Invalid UPI ID format." });
        }
        if (!store.settings) store.settings = { upiId: "", adminPasswordHash: "" };
        store.settings.upiId = cleanUpi;
        saveStore(store);
        return sendJson(req, res, 200, { success: true, upiId: cleanUpi });
      } catch (err) {
        const code = err.message === "Invalid JSON" || err.message === "Payload too large" ? 400 : 500;
        return sendJson(req, res, code, { error: code === 400 ? err.message : "Invalid request" });
      }
    }
  }

  return sendJson(req, res, 404, { error: "Route not found" });
});

setInterval(() => {
  loadStore();
  for (const client of sseClients) {
    try {
      client.write(": ping\n\n");
    } catch {
      sseClients.delete(client);
    }
  }
}, 30000);

server.listen(PORT, () => {
  console.log(`[OrderServer] Listening securely on port ${PORT}`);
});
