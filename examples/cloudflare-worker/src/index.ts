import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  type BillingInterval,
  type CheckoutMode,
  createPaymentClient,
  isPaymentError,
  type NormalizedWebhookEvent,
  PaymentError,
  type PaymentIntentType,
  type PaymentProvider,
} from "paykeel";
import { createHonoWebhookHandler } from "paykeel/adapters";
import { createAlipayProvider } from "paykeel/alipay";
import { createCreemProvider } from "paykeel/creem";
import { createStripeProvider } from "paykeel/stripe";
import { createWechatPayProvider } from "paykeel/wechat";

/**
 * Minimal structural subset of Cloudflare D1Database so the example remains
 * zero-type-dependency while demonstrating atomic `(provider, event_id)` deduplication.
 *
 * Schema:
 * ```sql
 * CREATE TABLE IF NOT EXISTS paykeel_webhook_events (
 *   provider    TEXT NOT NULL,
 *   event_id    TEXT NOT NULL,
 *   event_type  TEXT NOT NULL,
 *   order_id    TEXT,
 *   refund_id   TEXT,
 *   amount      INTEGER,
 *   currency    TEXT,
 *   occurred_at TEXT NOT NULL,
 *   PRIMARY KEY (provider, event_id)
 * );
 * ```
 */
export interface D1LikeStatement {
  bind(...values: unknown[]): D1LikeStatement;
  run(): Promise<{ meta?: { changes?: number } }>;
}

export interface D1LikeDatabase {
  prepare(query: string): D1LikeStatement;
}

export interface WorkerEnv {
  /** Public HTTPS origin for checkout redirects and Alipay / WeChat Pay default notify_url. */
  PUBLIC_ORIGIN?: string;
  /** Shared bearer token protecting internal billing API routes (`/api/checkout`, `/api/orders/*`, `/api/refunds/*`, `/api/subscriptions/*`, `/api/portal`). */
  API_AUTH_TOKEN: string;
  /** Optional Cloudflare D1 binding for durable atomic webhook idempotency deduplication. */
  DB?: D1LikeDatabase;

  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;

  CREEM_API_KEY?: string;
  CREEM_WEBHOOK_SECRET?: string;

  ALIPAY_APP_ID?: string;
  ALIPAY_PRIVATE_KEY?: string;
  ALIPAY_PUBLIC_KEY?: string;
  ALIPAY_SELLER_ID?: string;
  ALIPAY_SANDBOX?: string;

  WECHAT_APP_ID?: string;
  WECHAT_MCH_ID?: string;
  WECHAT_MCH_SERIAL_NO?: string;
  WECHAT_PRIVATE_KEY?: string;
  WECHAT_API_V3_KEY?: string;
  WECHAT_PUBLIC_KEY?: string;
  WECHAT_PUBLIC_KEY_ID?: string;
}

type ChannelName = "stripe" | "creem" | "alipay" | "wechat";

const CHANNELS = new Set<ChannelName>(["stripe", "creem", "alipay", "wechat"]);

function isChannelName(value: unknown): value is ChannelName {
  return typeof value === "string" && CHANNELS.has(value as ChannelName);
}

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireEnv(value: string | undefined, name: string, provider: string): string {
  if (!value?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Missing required environment variable "${name}".`,
    });
  }
  return value.trim();
}

function resolveProvider(channel: ChannelName, env: WorkerEnv): PaymentProvider {
  const publicOrigin = env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "") || undefined;

  switch (channel) {
    case "stripe":
      return createPaymentClient(
        createStripeProvider({
          apiKey: requireEnv(env.STRIPE_SECRET_KEY, "STRIPE_SECRET_KEY", "stripe"),
          webhookSecret: requireEnv(env.STRIPE_WEBHOOK_SECRET, "STRIPE_WEBHOOK_SECRET", "stripe"),
        }),
      );
    case "creem":
      return createPaymentClient(
        createCreemProvider({
          apiKey: requireEnv(env.CREEM_API_KEY, "CREEM_API_KEY", "creem"),
          webhookSecret: requireEnv(env.CREEM_WEBHOOK_SECRET, "CREEM_WEBHOOK_SECRET", "creem"),
        }),
      );
    case "alipay":
      return createPaymentClient(
        createAlipayProvider({
          appId: requireEnv(env.ALIPAY_APP_ID, "ALIPAY_APP_ID", "alipay"),
          privateKey: requireEnv(env.ALIPAY_PRIVATE_KEY, "ALIPAY_PRIVATE_KEY", "alipay"),
          alipayPublicKey: requireEnv(env.ALIPAY_PUBLIC_KEY, "ALIPAY_PUBLIC_KEY", "alipay"),
          sellerId: env.ALIPAY_SELLER_ID?.trim() || undefined,
          sandbox: env.ALIPAY_SANDBOX === "true",
          requireResponseSignature: true,
          defaultNotifyUrl: publicOrigin ? `${publicOrigin}/api/webhooks/pay/alipay` : undefined,
        }),
      );
    case "wechat":
      return createPaymentClient(
        createWechatPayProvider({
          appId: requireEnv(env.WECHAT_APP_ID, "WECHAT_APP_ID", "wechat"),
          mchId: requireEnv(env.WECHAT_MCH_ID, "WECHAT_MCH_ID", "wechat"),
          mchSerialNo: requireEnv(env.WECHAT_MCH_SERIAL_NO, "WECHAT_MCH_SERIAL_NO", "wechat"),
          privateKey: requireEnv(env.WECHAT_PRIVATE_KEY, "WECHAT_PRIVATE_KEY", "wechat"),
          apiV3Key: requireEnv(env.WECHAT_API_V3_KEY, "WECHAT_API_V3_KEY", "wechat"),
          wechatpayPublicKey: requireEnv(env.WECHAT_PUBLIC_KEY, "WECHAT_PUBLIC_KEY", "wechat"),
          wechatpayPublicKeyId: env.WECHAT_PUBLIC_KEY_ID?.trim() || undefined,
          requireResponseSignature: true,
          defaultNotifyUrl: publicOrigin ? `${publicOrigin}/api/webhooks/pay/wechat` : undefined,
        }),
      );
  }
}

async function constantTimeTokenEqual(expected: string, actual: string): Promise<boolean> {
  const encoder = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    globalThis.crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    globalThis.crypto.subtle.digest("SHA-256", encoder.encode(actual)),
  ]);
  const bytesA = new Uint8Array(hashA);
  const bytesB = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < bytesA.length; i++) {
    diff |= bytesA[i]! ^ bytesB[i]!;
  }
  return diff === 0;
}

function mapPaymentErrorStatus(error: PaymentError): ContentfulStatusCode {
  switch (error.code) {
    case "validation":
    case "signature_invalid":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "unsupported":
      return 422;
    case "rate_limited":
      return 429;
    case "network_error":
      return 504;
    default:
      return 502;
  }
}

// Fallback in-memory deduplication set for local `wrangler dev` smoke testing when no D1
// database is bound. Production deployments MUST bind `env.DB` (D1 / Postgres / KV+DO)
// because Worker isolates do not share memory across instances or restarts.
const localSeenEvents = new Set<string>();

async function claimIdempotentWebhookEvent(
  event: NormalizedWebhookEvent,
  env: WorkerEnv,
): Promise<boolean> {
  if (env.DB) {
    const res = await env.DB.prepare(
      `INSERT OR IGNORE INTO paykeel_webhook_events
        (provider, event_id, event_type, order_id, refund_id, amount, currency, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        event.provider,
        event.eventId,
        event.type,
        event.orderId ?? null,
        event.refundId ?? null,
        event.amount ?? null,
        event.currency ?? null,
        event.occurredAt,
      )
      .run();
    return (res.meta?.changes ?? 0) > 0;
  }

  const key = `${event.provider}:${event.eventId}`;
  if (localSeenEvents.has(key)) {
    return false;
  }
  localSeenEvents.add(key);
  return true;
}

async function applyVerifiedPaymentEvent(
  event: NormalizedWebhookEvent,
  env: WorkerEnv,
): Promise<void> {
  const claimed = await claimIdempotentWebhookEvent(event, env);
  if (!claimed) {
    console.info(
      JSON.stringify({
        deduplicated: true,
        provider: event.provider,
        eventId: event.eventId,
        type: event.type,
      }),
    );
    return;
  }

  // Downstream ledger mutations run ONLY after atomic `(event.provider, event.eventId)` claim succeeds.
  console.info(
    JSON.stringify({
      deduplicated: false,
      provider: event.provider,
      eventId: event.eventId,
      type: event.type,
      orderId: event.orderId,
      providerOrderId: event.providerOrderId,
      refundId: event.refundId,
      providerRefundId: event.providerRefundId,
      subscriptionId: event.subscriptionId,
      customerId: event.customerId,
      cancelAtPeriodEnd: event.cancelAtPeriodEnd,
      amount: event.amount,
      currency: event.currency,
      metadata: event.metadata,
    }),
  );
}

const app = new Hono<{ Bindings: WorkerEnv }>();

app.get("/", (c) =>
  c.json({ ok: true, service: "paykeel-worker-example", runtime: "workerd", nodejsCompat: false }),
);

app.get("/health", (c) => c.json({ ok: true }));

function webhookInternalErrorResponse(channel: ChannelName): Response {
  if (channel === "alipay") {
    return new Response("failure", {
      status: 500,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (channel === "wechat") {
    return new Response(JSON.stringify({ code: "FAIL", message: "Webhook processing failed." }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(
    JSON.stringify({
      received: false,
      code: "internal_error",
      message: "Webhook processing failed.",
    }),
    {
      status: 500,
      headers: { "Content-Type": "application/json" },
    },
  );
}

async function readJsonObject<T extends Record<string, unknown>>(
  req: { text(): Promise<string> },
  allowEmpty = false,
): Promise<T> {
  const raw = await req.text();
  if (!raw.trim()) {
    if (allowEmpty) {
      return {} as T;
    }
    throw new PaymentError({
      code: "validation",
      message: "Request body must be a JSON object.",
    });
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new PaymentError({
      code: "validation",
      message: "Request body must be a JSON object.",
    });
  }
  return parsed as T;
}

// 1. Unified Webhook routes: POST /api/webhooks/pay/:channel
//    IMPORTANT: Do NOT call `c.req.json()` before `createHonoWebhookHandler`, and do NOT place
//    Bearer auth middleware on webhook routes (they are verified cryptographically instead).
app.post("/api/webhooks/pay/:channel", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ received: false, code: "not_found" }, 404);
  }
  let provider: PaymentProvider;
  try {
    provider = resolveProvider(channel, c.env);
  } catch (err) {
    // Log configuration gaps privately; never leak missing env var names on public webhook endpoints.
    console.error(
      JSON.stringify({
        level: "error",
        provider: channel,
        message: err instanceof Error ? err.message : String(err),
      }),
    );
    return webhookInternalErrorResponse(channel);
  }
  const handler = createHonoWebhookHandler({
    provider,
    onEvent: (event) => applyVerifiedPaymentEvent(event, c.env),
    onIgnored: (err) => {
      console.info(
        JSON.stringify({
          level: "info",
          provider: channel,
          ignoredWebhook: true,
          code: err.code,
          message: err.message,
        }),
      );
    },
    onError: (err) => {
      console.error(
        JSON.stringify({
          level: "error",
          provider: channel,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    },
  });
  return handler(c);
});

// 2. Bearer token authentication middleware for internal billing management APIs.
async function requireBearerAuth(
  c: {
    env: WorkerEnv;
    req: { header: (name: string) => string | undefined };
    json: (body: unknown, status?: ContentfulStatusCode) => Response;
  },
  next: () => Promise<void>,
): Promise<Response | undefined> {
  const expected = c.env.API_AUTH_TOKEN?.trim();
  if (!expected) {
    return c.json({ code: "misconfigured", message: "API_AUTH_TOKEN is not configured." }, 500);
  }
  const header = c.req.header("authorization");
  if (!header?.startsWith("Bearer ")) {
    return c.json({ code: "unauthorized", message: "Missing Bearer authorization token." }, 401);
  }
  const provided = header.slice("Bearer ".length).trim();
  if (!provided || !(await constantTimeTokenEqual(expected, provided))) {
    return c.json({ code: "unauthorized", message: "Invalid Bearer authorization token." }, 401);
  }
  await next();
  return undefined;
}

app.use("/api/checkout", requireBearerAuth);
app.use("/api/orders/*", requireBearerAuth);
app.use("/api/refunds", requireBearerAuth);
app.use("/api/refunds/*", requireBearerAuth);
app.use("/api/subscriptions/*", requireBearerAuth);
app.use("/api/portal", requireBearerAuth);

// 3. Create checkout session: POST /api/checkout
app.post("/api/checkout", async (c) => {
  const body = await readJsonObject<{
    channel?: string;
    orderId?: string;
    amount?: number;
    currency?: string;
    subject?: string;
    productId?: string;
    paymentType?: PaymentIntentType;
    interval?: BillingInterval;
    mode?: CheckoutMode;
    customerId?: string;
    customerEmail?: string;
    notifyUrl?: string;
    payerOpenId?: string;
    clientIp?: string;
    metadata?: Record<string, string>;
  }>(c.req);

  if (!isChannelName(body.channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const orderId = trimString(body.orderId);
  if (!orderId) {
    return c.json({ code: "validation", message: "orderId is required." }, 400);
  }

  const provider = resolveProvider(body.channel, c.env);
  const publicOrigin = requireEnv(c.env.PUBLIC_ORIGIN, "PUBLIC_ORIGIN", body.channel).replace(
    /\/+$/,
    "",
  );
  const money =
    body.amount !== undefined || body.currency !== undefined
      ? { amount: body.amount as number, currency: body.currency as string }
      : undefined;

  const session = await provider.createCheckout({
    orderId,
    money,
    subject: body.subject,
    productId: body.productId,
    paymentType: body.paymentType,
    interval: body.interval,
    mode: body.mode,
    customerId: body.customerId,
    customerEmail: body.customerEmail,
    notifyUrl: body.notifyUrl,
    payerOpenId: body.payerOpenId,
    clientIp: body.clientIp ?? c.req.header("cf-connecting-ip"),
    metadata: body.metadata,
    successUrl: `${publicOrigin}/billing/return?order=${encodeURIComponent(orderId)}`,
    cancelUrl: `${publicOrigin}/billing/cancel?order=${encodeURIComponent(orderId)}`,
  });

  return c.json(session, 201);
});

// 4. Query order status: GET /api/orders/:channel?orderId=...&providerOrderId=...
app.get("/api/orders/:channel", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const provider = resolveProvider(channel, c.env);
  const order = await provider.getOrder({
    orderId: c.req.query("orderId") || undefined,
    providerOrderId: c.req.query("providerOrderId") || undefined,
  });
  return c.json(order);
});

// 5. Close unpaid order: POST /api/orders/:channel/close
app.post("/api/orders/:channel/close", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const body = await readJsonObject<{ orderId?: string; providerOrderId?: string }>(c.req);
  const provider = resolveProvider(channel, c.env);
  const result = await provider.closeOrder({
    orderId: body.orderId,
    providerOrderId: body.providerOrderId,
  });
  return c.json(result);
});

// 6. Create refund: POST /api/refunds
app.post("/api/refunds", async (c) => {
  const body = await readJsonObject<{
    channel?: string;
    orderId?: string;
    providerOrderId?: string;
    refundId?: string;
    amount?: number;
    currency?: string;
    totalOrderAmount?: number;
    reason?: string;
  }>(c.req);
  if (!isChannelName(body.channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const refundId = trimString(body.refundId);
  const currency = trimString(body.currency);
  if (!refundId || body.amount === undefined || !currency) {
    return c.json(
      { code: "validation", message: "refundId, amount, and currency are required." },
      400,
    );
  }
  const provider = resolveProvider(body.channel, c.env);
  const result = await provider.refund({
    orderId: body.orderId,
    providerOrderId: body.providerOrderId,
    refundId,
    money: { amount: body.amount, currency },
    totalOrderAmount: body.totalOrderAmount,
    reason: body.reason,
  });
  return c.json(result, 201);
});

// 7. Query refund status (for `isWriteUnknown` reconciliation): GET /api/refunds/:channel
app.get("/api/refunds/:channel", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const provider = resolveProvider(channel, c.env);
  const result = await provider.getRefund({
    refundId: c.req.query("refundId") || undefined,
    providerRefundId: c.req.query("providerRefundId") || undefined,
    orderId: c.req.query("orderId") || undefined,
    providerOrderId: c.req.query("providerOrderId") || undefined,
  });
  return c.json(result);
});

// 8. Query subscription: GET /api/subscriptions/:channel/:subscriptionId
app.get("/api/subscriptions/:channel/:subscriptionId", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const provider = resolveProvider(channel, c.env);
  const subscription = await provider.getSubscription({
    subscriptionId: c.req.param("subscriptionId"),
  });
  return c.json(subscription);
});

// 9. Cancel subscription (scheduled or immediate): POST /api/subscriptions/:channel/:subscriptionId/cancel
app.post("/api/subscriptions/:channel/:subscriptionId/cancel", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const body = await readJsonObject<{ cancelAtPeriodEnd?: unknown }>(c.req, true);
  if (body.cancelAtPeriodEnd !== undefined && typeof body.cancelAtPeriodEnd !== "boolean") {
    return c.json(
      { code: "validation", message: "cancelAtPeriodEnd must be a boolean when provided." },
      400,
    );
  }
  const provider = resolveProvider(channel, c.env);
  const subscription = await provider.cancelSubscription({
    subscriptionId: c.req.param("subscriptionId"),
    cancelAtPeriodEnd: body.cancelAtPeriodEnd === true,
  });
  return c.json(subscription);
});

// 10. Create self-serve customer billing portal session: POST /api/portal
app.post("/api/portal", async (c) => {
  const body = await readJsonObject<{
    channel?: string;
    customerId?: string;
    returnUrl?: string;
  }>(c.req);
  if (!isChannelName(body.channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const customerId = trimString(body.customerId);
  if (!customerId) {
    return c.json({ code: "validation", message: "customerId is required." }, 400);
  }
  const provider = resolveProvider(body.channel, c.env);
  const publicOrigin = c.env.PUBLIC_ORIGIN?.trim().replace(/\/+$/, "");
  const portal = await provider.createPortalSession({
    customerId,
    returnUrl: trimString(body.returnUrl) ?? (publicOrigin ? `${publicOrigin}/billing` : undefined),
  });
  return c.json(portal, 201);
});

app.onError((error, c) => {
  if (isPaymentError(error)) {
    return c.json(
      {
        code: error.code,
        provider: error.provider,
        isWriteUnknown: error.isWriteUnknown,
        message: error.message,
      },
      mapPaymentErrorStatus(error),
    );
  }
  if (error instanceof SyntaxError) {
    return c.json({ code: "validation", message: "Request body is not valid JSON." }, 400);
  }
  console.error("Unhandled worker error:", error);
  return c.json({ code: "internal_error", message: "Internal server error." }, 500);
});

export default app;
