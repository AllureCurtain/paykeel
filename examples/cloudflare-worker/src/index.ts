import { Hono } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  compactProviders,
  createPaymentRouter,
  createWebhookEventDispatcher,
  formatMoney,
  isPaymentError,
  isSubscriptionPaymentEvent,
  type NormalizedWebhookEvent,
  PaymentError,
  type PaymentProvider,
  type PaymentRouter,
} from "paykeel";
import { createHonoWebhookRouter } from "paykeel/adapters";
import { createAlipayProvider } from "paykeel/alipay";
import { createCreemProvider } from "paykeel/creem";
import { createStripeProvider } from "paykeel/stripe";
import { createMockCheckoutServer, MockProvider } from "paykeel/testing";
import { createWechatPayProvider } from "paykeel/wechat";
import * as v from "valibot";

/**
 * Minimal structural subset of Cloudflare D1Database so the example remains
 * zero-type-dependency while demonstrating atomic `(provider, event_id)` deduplication
 * and ledger settlement in a single SQLite transaction via `DB.batch([...])`.
 *
 * See `schema.sql` for the full D1 DDL (`paykeel_webhook_events`, `paykeel_ledger_entries`,
 * `paykeel_orders`, and `paykeel_subscriptions`).
 *
 * `env.DB.batch([...])` runs both INSERTs in one SQLite transaction: if the ledger insert fails,
 * the `paykeel_webhook_events` insert rolls back automatically so the provider's retry can be
 * processed again (no permanent lost webhook). A duplicate delivery rolls the batch back on the
 * `paykeel_webhook_events` primary key conflict, which is caught and acknowledged with HTTP 200.
 */
export interface D1LikeResult {
  success?: boolean;
  meta?: { changes?: number };
}

export interface D1LikeStatement {
  bind(...values: unknown[]): D1LikeStatement;
  run(): Promise<D1LikeResult>;
}

export interface D1LikeDatabase {
  prepare(query: string): D1LikeStatement;
  batch(statements: D1LikeStatement[]): Promise<D1LikeResult[]>;
}

export interface WorkerEnv {
  /** Set to `"true"` in local dev (`.dev.vars`) to enable the in-isolate `mock` channel and `/api/dev/paykeel/*` visual simulator. */
  PAYKEEL_MOCK?: string;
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

type ProductionChannelName = "stripe" | "creem" | "alipay" | "wechat";
type ChannelName = ProductionChannelName | "mock";

const PRODUCTION_CHANNELS = new Set<ProductionChannelName>(["stripe", "creem", "alipay", "wechat"]);
const ALL_CHANNELS = new Set<ChannelName>(["stripe", "creem", "alipay", "wechat", "mock"]);

function isChannelName(value: unknown): value is ChannelName {
  return typeof value === "string" && ALL_CHANNELS.has(value as ChannelName);
}

function isProductionChannelName(value: unknown): value is ProductionChannelName {
  return typeof value === "string" && PRODUCTION_CHANNELS.has(value as ProductionChannelName);
}

function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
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

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

// Shared in-isolate dev MockProvider + visual checkout simulator (active ONLY when PAYKEEL_MOCK === "true").
const devMockProvider = new MockProvider({
  name: "mock",
  checkoutBaseUrl: "/api/dev/paykeel",
});

let activeDevMockEnv: WorkerEnv | undefined;

const devMockCheckoutHandler = createMockCheckoutServer({
  provider: devMockProvider,
  basePath: "/api/dev/paykeel",
  onWebhookRequest: async (request) => {
    if (!activeDevMockEnv) {
      return new Response(
        JSON.stringify({ received: false, code: "internal_error", message: "Dev env missing." }),
        { status: 500, headers: { "Content-Type": "application/json" } },
      );
    }
    return app.fetch(request, activeDevMockEnv);
  },
});

function hasStripeConfig(env: WorkerEnv): boolean {
  return Boolean(trimString(env.STRIPE_SECRET_KEY) && trimString(env.STRIPE_WEBHOOK_SECRET));
}

function hasCreemConfig(env: WorkerEnv): boolean {
  return Boolean(trimString(env.CREEM_API_KEY) && trimString(env.CREEM_WEBHOOK_SECRET));
}

function hasAlipayConfig(env: WorkerEnv): boolean {
  return Boolean(
    trimString(env.ALIPAY_APP_ID) &&
      trimString(env.ALIPAY_PRIVATE_KEY) &&
      trimString(env.ALIPAY_PUBLIC_KEY),
  );
}

function hasWechatConfig(env: WorkerEnv): boolean {
  return Boolean(
    trimString(env.WECHAT_APP_ID) &&
      trimString(env.WECHAT_MCH_ID) &&
      trimString(env.WECHAT_MCH_SERIAL_NO) &&
      trimString(env.WECHAT_PRIVATE_KEY) &&
      trimString(env.WECHAT_API_V3_KEY) &&
      trimString(env.WECHAT_PUBLIC_KEY),
  );
}

function buildPaymentRouter(env: WorkerEnv): PaymentRouter | undefined {
  const publicOrigin = trimString(env.PUBLIC_ORIGIN)
    ? stripTrailingSlashes(trimString(env.PUBLIC_ORIGIN)!)
    : undefined;

  const providers = compactProviders({
    stripe: hasStripeConfig(env)
      ? createStripeProvider({
          apiKey: trimString(env.STRIPE_SECRET_KEY)!,
          webhookSecret: trimString(env.STRIPE_WEBHOOK_SECRET)!,
        })
      : undefined,
    creem: hasCreemConfig(env)
      ? createCreemProvider({
          apiKey: trimString(env.CREEM_API_KEY)!,
          webhookSecret: trimString(env.CREEM_WEBHOOK_SECRET)!,
        })
      : undefined,
    alipay: hasAlipayConfig(env)
      ? createAlipayProvider({
          appId: trimString(env.ALIPAY_APP_ID)!,
          privateKey: trimString(env.ALIPAY_PRIVATE_KEY)!,
          alipayPublicKey: trimString(env.ALIPAY_PUBLIC_KEY)!,
          sellerId: trimString(env.ALIPAY_SELLER_ID),
          sandbox: env.ALIPAY_SANDBOX === "true",
          requireResponseSignature: true,
          defaultNotifyUrl: publicOrigin ? `${publicOrigin}/api/webhooks/pay/alipay` : undefined,
        })
      : undefined,
    wechat: hasWechatConfig(env)
      ? createWechatPayProvider({
          appId: trimString(env.WECHAT_APP_ID)!,
          mchId: trimString(env.WECHAT_MCH_ID)!,
          mchSerialNo: trimString(env.WECHAT_MCH_SERIAL_NO)!,
          privateKey: trimString(env.WECHAT_PRIVATE_KEY)!,
          apiV3Key: trimString(env.WECHAT_API_V3_KEY)!,
          wechatpayPublicKey: trimString(env.WECHAT_PUBLIC_KEY)!,
          wechatpayPublicKeyId: trimString(env.WECHAT_PUBLIC_KEY_ID),
          requireResponseSignature: true,
          defaultNotifyUrl: publicOrigin ? `${publicOrigin}/api/webhooks/pay/wechat` : undefined,
        })
      : undefined,
    mock: env.PAYKEEL_MOCK === "true" ? devMockProvider : undefined,
  });

  if (Object.keys(providers).length === 0) {
    return undefined;
  }

  return createPaymentRouter(providers);
}

function resolveChannelProvider(channel: ChannelName, env: WorkerEnv): PaymentProvider {
  const router = buildPaymentRouter(env);
  if (router?.has(channel)) {
    return router.resolve(channel);
  }
  if (channel === "mock") {
    throw new PaymentError({
      code: "validation",
      provider: "mock",
      message: 'Mock channel is disabled. Set PAYKEEL_MOCK="true" in local dev to enable it.',
    });
  }
  throw new PaymentError({
    code: "validation",
    provider: channel,
    message: `Payment channel "${channel}" is not configured in Worker environment variables.`,
  });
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

// Fallback bounded-FIFO deduplication set for local `wrangler dev` smoke testing when no D1
// database is bound. Production deployments MUST bind `env.DB` (D1 / Postgres / KV+DO)
// because Worker isolates do not share memory across instances or restarts.
const LOCAL_FALLBACK_DEDUP_LIMIT = 1000;
const localSeenEvents = new Set<string>();

function claimLocalSeenEvent(key: string): boolean {
  if (localSeenEvents.has(key)) {
    return false;
  }
  localSeenEvents.add(key);
  while (localSeenEvents.size > LOCAL_FALLBACK_DEDUP_LIMIT) {
    const oldest = localSeenEvents.values().next().value;
    if (oldest === undefined) break;
    localSeenEvents.delete(oldest);
  }
  return true;
}

function errorChainText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current !== undefined && current !== null; depth += 1) {
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (typeof current === "object") {
      const record = current as { code?: unknown; message?: unknown; cause?: unknown };
      if (typeof record.code === "string") parts.push(record.code);
      if (typeof record.message === "string") parts.push(record.message);
      current = record.cause;
      continue;
    }
    break;
  }
  return parts.join(" ");
}

function isDuplicateWebhookEventError(error: unknown): boolean {
  const text = errorChainText(error).toLowerCase();
  if (!text) return false;
  return (
    text.includes("paykeel_webhook_events") &&
    (text.includes("unique constraint failed") ||
      text.includes("primary key") ||
      text.includes("sqlite_constraint"))
  );
}

function logDeduplicatedEvent(event: NormalizedWebhookEvent): void {
  console.info(
    JSON.stringify({
      deduplicated: true,
      provider: event.provider,
      eventId: event.eventId,
      type: event.type,
    }),
  );
}

function logAppliedEvent(event: NormalizedWebhookEvent, extra: Record<string, unknown> = {}): void {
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
      currentPeriodEnd: event.currentPeriodEnd,
      amount: event.amount,
      currency: event.currency,
      metadata: event.metadata,
      ...extra,
    }),
  );
}

async function recordAtomicWebhookEvent(
  event: NormalizedWebhookEvent,
  env: WorkerEnv,
): Promise<boolean> {
  if (env.DB) {
    const eventStatement = env.DB.prepare(
      `INSERT INTO paykeel_webhook_events
        (provider, event_id, event_type, order_id, refund_id, amount, currency, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      event.provider,
      event.eventId,
      event.type,
      event.orderId ?? null,
      event.refundId ?? null,
      event.amount ?? null,
      event.currency ?? null,
      event.occurredAt,
    );
    const ledgerStatement = env.DB.prepare(
      `INSERT INTO paykeel_ledger_entries
        (provider, event_id, event_type, order_id, refund_id, amount, currency, occurred_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      event.provider,
      event.eventId,
      event.type,
      event.orderId ?? null,
      event.refundId ?? null,
      event.amount ?? null,
      event.currency ?? null,
      event.occurredAt,
    );

    try {
      // Single SQLite transaction: either BOTH the webhook claim and ledger entry commit,
      // or the batch rolls back entirely so provider retries can process the event again.
      await env.DB.batch([eventStatement, ledgerStatement]);
      return true;
    } catch (error) {
      if (isDuplicateWebhookEventError(error)) {
        logDeduplicatedEvent(event);
        return false;
      }
      throw error;
    }
  }

  const key = `${event.provider}:${event.eventId}`;
  if (!claimLocalSeenEvent(key)) {
    logDeduplicatedEvent(event);
    return false;
  }
  return true;
}

const dispatchVerifiedEvent = createWebhookEventDispatcher<WorkerEnv>({
  async "payment.succeeded"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    const isSubPayment = isSubscriptionPaymentEvent(event);
    logAppliedEvent(event, {
      billingKind: isSubPayment ? "subscription" : "one_time",
    });
  },
  async "refund.succeeded"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { settlementAction: "refund_credited" });
  },
  async "subscription.active"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { subscriptionLifecycle: "active" });
  },
  async "subscription.updated"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { subscriptionLifecycle: "updated" });
  },
  async "subscription.canceled"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { subscriptionLifecycle: "canceled" });
  },
  async "dispute.created"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { riskAlert: "dispute_created" });
  },
  async "dispute.closed"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { riskAlert: "dispute_closed" });
  },
  async "fraud.warning"(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event, { riskAlert: "fraud_warning" });
  },
  async onUnhandled(event, env) {
    const applied = await recordAtomicWebhookEvent(event, env);
    if (!applied) return;
    logAppliedEvent(event);
  },
});

async function applyVerifiedPaymentEvent(
  event: NormalizedWebhookEvent,
  env: WorkerEnv,
): Promise<void> {
  await dispatchVerifiedEvent(event, env);
}

const app = new Hono<{ Bindings: WorkerEnv }>();

app.get("/", (c) =>
  c.json({ ok: true, service: "paykeel-worker-example", runtime: "workerd", nodejsCompat: false }),
);

app.get("/health", (c) => c.json({ ok: true }));

// Safe capability discovery endpoint (no secrets exposed).
app.get("/api/channels", (c) => {
  const router = buildPaymentRouter(c.env);
  return c.json({
    channels: router ? router.listChannels() : [],
    mockEnabled: c.env.PAYKEEL_MOCK === "true",
  });
});

// Self-contained local demo page (zero external CDN dependencies).
app.get("/demo", (c) => {
  const router = buildPaymentRouter(c.env);
  const channels = router ? router.listChannels() : [];
  const mockEnabled = c.env.PAYKEEL_MOCK === "true";

  const proMonthlyPrice = formatMoney({ amount: 1990, currency: "USD" });
  const cnyPackPrice = formatMoney({ amount: 9900, currency: "CNY" });

  const channelRows =
    channels.length > 0
      ? channels
          .map(
            (ch) => `<tr>
              <td><code>${escapeHtml(ch.key)}</code></td>
              <td>${escapeHtml(ch.provider)}</td>
              <td><code>${escapeHtml(ch.capabilities.checkoutModes.join(", "))}</code></td>
              <td>${ch.capabilities.subscription ? "Yes" : "No"}</td>
              <td>${ch.capabilities.refund ? "Yes" : "No"}</td>
            </tr>`,
          )
          .join("")
      : `<tr><td colspan="5" class="muted">No channels configured. Set <code>PAYKEEL_MOCK=true</code> in <code>.dev.vars</code> for zero-key local testing.</td></tr>`;

  const mockSection = mockEnabled
    ? `<section class="panel">
        <h2>Try Zero-Sandbox Local Checkout</h2>
        <p class="muted">Create a mock order and jump straight into the interactive visual checkout simulator at <code>/api/dev/paykeel/checkout/:orderId</code>.</p>
        <div class="plans">
          <form method="POST" action="/demo/checkout" class="plan">
            <div class="plan-title">One-Time Credit Pack</div>
            <div class="price">${escapeHtml(cnyPackPrice)}</div>
            <input type="hidden" name="paymentType" value="one_time">
            <input type="hidden" name="amount" value="9900">
            <input type="hidden" name="currency" value="CNY">
            <input type="hidden" name="subject" value="Paykeel Demo Credit Pack">
            <button type="submit">Start Mock Checkout</button>
          </form>
          <form method="POST" action="/demo/checkout" class="plan">
            <div class="plan-title">Pro Monthly Subscription</div>
            <div class="price">${escapeHtml(proMonthlyPrice)} / mo</div>
            <input type="hidden" name="paymentType" value="subscription">
            <input type="hidden" name="amount" value="1990">
            <input type="hidden" name="currency" value="USD">
            <input type="hidden" name="subject" value="Paykeel Pro Monthly">
            <button type="submit">Start Subscription Checkout</button>
          </form>
        </div>
      </section>`
    : `<section class="panel">
        <h2>Zero-Sandbox Dev Mode Disabled</h2>
        <p class="muted">Set <code>PAYKEEL_MOCK=true</code> in <code>.dev.vars</code> and restart <code>wrangler dev</code> to enable the built-in local checkout and signed webhook simulator.</p>
      </section>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Paykeel Cloudflare Worker Demo</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; line-height: 1.5; }
  .wrap { max-width: 780px; margin: 0 auto; display: grid; gap: 16px; }
  .panel { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 20px; }
  h1 { margin: 0 0 8px; font-size: 24px; color: #f8fafc; }
  h2 { margin: 0 0 12px; font-size: 16px; color: #f8fafc; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; background: #0f172a; padding: 2px 6px; border-radius: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid #334155; }
  th { color: #94a3b8; font-weight: 600; }
  .plans { display: grid; grid-template-columns: repeat(auto-fit, minmax(240px, 1fr)); gap: 12px; margin-top: 12px; }
  .plan { background: #0f172a; border: 1px solid #334155; border-radius: 10px; padding: 16px; display: grid; gap: 10px; }
  .plan-title { font-weight: 600; color: #f8fafc; }
  .price { font-size: 22px; font-weight: 700; color: #38bdf8; }
  button { cursor: pointer; border: none; border-radius: 8px; padding: 10px 14px; font-size: 14px; font-weight: 600; color: #f8fafc; background: #2563eb; }
  button:hover { background: #1d4ed8; }
  .muted { color: #94a3b8; margin: 0; font-size: 14px; }
</style>
</head>
<body>
  <main class="wrap">
    <section class="panel">
      <h1>Paykeel Cloudflare Worker Demo</h1>
      <p class="muted">Edge-native payment gateway demo powered by <code>createPaymentRouter</code>, <code>createHonoWebhookRouter</code>, and atomic D1 webhook deduplication.</p>
    </section>
    <section class="panel">
      <h2>Enabled Payment Channels</h2>
      <table>
        <thead>
          <tr><th>Channel</th><th>Provider</th><th>Modes</th><th>Subscription</th><th>Refund</th></tr>
        </thead>
        <tbody>${channelRows}</tbody>
      </table>
    </section>
    ${mockSection}
  </main>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
});

app.post("/demo/checkout", async (c) => {
  if (c.env.PAYKEEL_MOCK !== "true") {
    return c.json({ code: "not_found", message: "Demo mock checkout is disabled." }, 404);
  }
  const raw = await c.req.text();
  const params = new URLSearchParams(raw);
  const paymentType = params.get("paymentType") === "subscription" ? "subscription" : "one_time";
  const amountRaw = Number.parseInt(params.get("amount") ?? "1990", 10);
  const amount = Number.isSafeInteger(amountRaw) && amountRaw > 0 ? amountRaw : 1990;
  const currency = trimString(params.get("currency")) ?? "USD";
  const subject = trimString(params.get("subject")) ?? "Paykeel Demo Order";
  const orderId = `demo_${globalThis.crypto.randomUUID().slice(0, 8)}`;
  const origin = stripTrailingSlashes(trimString(c.env.PUBLIC_ORIGIN) ?? new URL(c.req.url).origin);

  const session = await devMockProvider.createCheckout({
    orderId,
    money: { amount, currency },
    subject,
    paymentType,
    ...(paymentType === "subscription" ? { interval: "month" as const } : {}),
    successUrl: `${origin}/billing/return?order=${encodeURIComponent(orderId)}`,
    cancelUrl: `${origin}/billing/cancel?order=${encodeURIComponent(orderId)}`,
  });

  return new Response(null, {
    status: 303,
    headers: {
      Location: session.checkoutUrl ?? `/api/dev/paykeel/checkout/${encodeURIComponent(orderId)}`,
      "Cache-Control": "no-store",
    },
  });
});

// Minimal safe return / cancel pages illustrating that browser redirects are NOT payment proof.
app.get("/billing/return", (c) => {
  const orderId = trimString(c.req.query("order"));
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Payment Return — Paykeel</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
  .card { max-width: 560px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  h1 { margin: 0 0 10px; font-size: 20px; color: #f8fafc; }
  p { color: #cbd5e1; line-height: 1.5; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0f172a; padding: 2px 6px; border-radius: 4px; }
  a { color: #38bdf8; }
</style>
</head>
<body>
  <main class="card">
    <h1>Returned from Checkout</h1>
    ${orderId ? `<p>Order reference: <code>${escapeHtml(orderId)}</code></p>` : ""}
    <p><strong>Important:</strong> Never treat this browser redirect as proof of payment. Always verify settlement from your backend database (populated by a verified webhook) or by calling <code>getOrder()</code> on the server.</p>
    <p><a href="/demo">Back to Demo</a></p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
});

app.get("/billing/cancel", (c) => {
  const orderId = trimString(c.req.query("order"));
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Checkout Canceled — Paykeel</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
  .card { max-width: 560px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  h1 { margin: 0 0 10px; font-size: 20px; color: #f8fafc; }
  p { color: #cbd5e1; line-height: 1.5; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; background: #0f172a; padding: 2px 6px; border-radius: 4px; }
  a { color: #38bdf8; }
</style>
</head>
<body>
  <main class="card">
    <h1>Checkout Canceled</h1>
    ${orderId ? `<p>Order reference: <code>${escapeHtml(orderId)}</code></p>` : ""}
    <p>The checkout session was canceled before payment completion. Confirm final order status from your backend database or <code>getOrder()</code>.</p>
    <p><a href="/demo">Back to Demo</a></p>
  </main>
</body>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
});

// Dev-only local mock checkout simulator (strictly disabled with 404 unless PAYKEEL_MOCK === "true").
app.all("/api/dev/paykeel/*", async (c) => {
  if (c.env.PAYKEEL_MOCK !== "true") {
    return c.json({ code: "not_found", message: "Dev mock checkout is disabled." }, 404);
  }
  const previousEnv = activeDevMockEnv;
  activeDevMockEnv = c.env;
  try {
    return await devMockCheckoutHandler(c.req.raw);
  } finally {
    activeDevMockEnv = previousEnv;
  }
});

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

const ChannelSchema = v.picklist(["stripe", "creem", "alipay", "wechat", "mock"] as const);

const CheckoutBodySchema = v.pipe(
  v.object({
    channel: ChannelSchema,
    orderId: v.pipe(v.string(), v.trim(), v.minLength(1)),
    amount: v.optional(v.number()),
    currency: v.optional(v.string()),
    subject: v.optional(v.string()),
    productId: v.optional(v.string()),
    quantity: v.optional(v.number()),
    paymentType: v.optional(v.picklist(["one_time", "subscription"] as const)),
    interval: v.optional(v.picklist(["day", "week", "month", "year"] as const)),
    mode: v.optional(v.picklist(["redirect", "qrcode", "jsapi", "h5"] as const)),
    customerId: v.optional(v.string()),
    customerEmail: v.optional(v.string()),
    notifyUrl: v.optional(v.string()),
    payerOpenId: v.optional(v.string()),
    clientIp: v.optional(v.string()),
    metadata: v.optional(v.record(v.string(), v.string())),
  }),
  v.check(
    (input) => (input.amount === undefined) === (input.currency === undefined),
    "amount and currency must be provided together.",
  ),
);

const CloseOrderBodySchema = v.object({
  orderId: v.optional(v.string()),
  providerOrderId: v.optional(v.string()),
});

const RefundBodySchema = v.object({
  channel: ChannelSchema,
  orderId: v.optional(v.string()),
  providerOrderId: v.optional(v.string()),
  refundId: v.pipe(v.string(), v.trim(), v.minLength(1)),
  amount: v.number(),
  currency: v.pipe(v.string(), v.trim(), v.minLength(1)),
  totalOrderAmount: v.optional(v.number()),
  reason: v.optional(v.string()),
});

const CancelSubscriptionBodySchema = v.object({
  cancelAtPeriodEnd: v.optional(v.boolean()),
});

const ResumeSubscriptionBodySchema = v.object({
  idempotencyKey: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
});

const UpdateSubscriptionBodySchema = v.object({
  productId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
  quantity: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1))),
  subscriptionItemId: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
  prorationBehavior: v.optional(
    v.picklist(["create_prorations", "always_invoice", "none"] as const),
  ),
  metadata: v.optional(v.record(v.string(), v.string())),
  idempotencyKey: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1))),
});

const PortalBodySchema = v.object({
  channel: ChannelSchema,
  customerId: v.pipe(v.string(), v.trim(), v.minLength(1)),
  returnUrl: v.optional(v.string()),
});

async function readJsonBody<TOutput>(
  req: { text(): Promise<string> },
  schema: v.GenericSchema<unknown, TOutput>,
  allowEmpty = false,
): Promise<TOutput> {
  const raw = await req.text();
  let parsed: unknown = {};
  if (raw.trim()) {
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      throw new PaymentError({
        code: "validation",
        provider: "worker",
        message: "Request body is not valid JSON.",
        cause,
      });
    }
  } else if (!allowEmpty) {
    throw new PaymentError({
      code: "validation",
      provider: "worker",
      message: "Request body must be a JSON object.",
    });
  }
  const result = v.safeParse(schema, parsed);
  if (!result.success) {
    const issue = result.issues[0];
    throw new PaymentError({
      code: "validation",
      provider: "worker",
      message: `Invalid request body${issue?.message ? `: ${issue.message}` : "."}`,
    });
  }
  return result.output;
}

// 1. Unified Webhook routes: POST /api/webhooks/pay/:channel
//    IMPORTANT: Do NOT call `c.req.json()` before `createHonoWebhookRouter`, and do NOT place
//    Bearer auth middleware on webhook routes (they are verified cryptographically instead).
app.post("/api/webhooks/pay/:channel", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ received: false, code: "not_found" }, 404);
  }
  if (channel === "mock" && c.env.PAYKEEL_MOCK !== "true") {
    return c.json({ received: false, code: "not_found" }, 404);
  }

  let router: PaymentRouter | undefined;
  try {
    router = buildPaymentRouter(c.env);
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

  if (!router?.has(channel)) {
    if (isProductionChannelName(channel)) {
      console.error(
        JSON.stringify({
          level: "error",
          provider: channel,
          message: `Webhook received for unconfigured channel "${channel}".`,
        }),
      );
      return webhookInternalErrorResponse(channel);
    }
    return c.json({ received: false, code: "not_found" }, 404);
  }

  const webhookRouter = createHonoWebhookRouter({
    providers: router,
    onEvent: (event) => applyVerifiedPaymentEvent(event, c.env),
    onIgnored: (err, _request, providerKey) => {
      console.info(
        JSON.stringify({
          level: "info",
          provider: providerKey,
          ignoredWebhook: true,
          code: err.code,
          message: err.message,
        }),
      );
    },
    onError: (err, _request, providerKey) => {
      console.error(
        JSON.stringify({
          level: "error",
          provider: providerKey ?? channel,
          message: err instanceof Error ? err.message : String(err),
        }),
      );
    },
  });
  return webhookRouter(c);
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
  const body = await readJsonBody(c.req, CheckoutBodySchema);
  const orderId = body.orderId;

  const provider = resolveChannelProvider(body.channel, c.env);
  const publicOrigin =
    body.channel === "mock"
      ? stripTrailingSlashes(trimString(c.env.PUBLIC_ORIGIN) ?? new URL(c.req.url).origin)
      : stripTrailingSlashes(requireEnv(c.env.PUBLIC_ORIGIN, "PUBLIC_ORIGIN", body.channel));
  const money =
    body.amount !== undefined && body.currency !== undefined
      ? { amount: body.amount, currency: body.currency }
      : undefined;

  const session = await provider.createCheckout({
    orderId,
    money,
    subject: body.subject,
    productId: body.productId,
    quantity: body.quantity,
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
  const provider = resolveChannelProvider(channel, c.env);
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
  const body = await readJsonBody(c.req, CloseOrderBodySchema);
  const provider = resolveChannelProvider(channel, c.env);
  const result = await provider.closeOrder({
    orderId: body.orderId,
    providerOrderId: body.providerOrderId,
  });
  return c.json(result);
});

// 6. Create refund: POST /api/refunds
app.post("/api/refunds", async (c) => {
  const body = await readJsonBody(c.req, RefundBodySchema);
  const provider = resolveChannelProvider(body.channel, c.env);
  const result = await provider.refund({
    orderId: body.orderId,
    providerOrderId: body.providerOrderId,
    refundId: body.refundId,
    money: { amount: body.amount, currency: body.currency },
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
  const provider = resolveChannelProvider(channel, c.env);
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
  const provider = resolveChannelProvider(channel, c.env);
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
  const body = await readJsonBody(c.req, CancelSubscriptionBodySchema, true);
  const provider = resolveChannelProvider(channel, c.env);
  const subscription = await provider.cancelSubscription({
    subscriptionId: c.req.param("subscriptionId"),
    cancelAtPeriodEnd: body.cancelAtPeriodEnd === true,
  });
  return c.json(subscription);
});

// 10. Resume subscription: POST /api/subscriptions/:channel/:subscriptionId/resume
app.post("/api/subscriptions/:channel/:subscriptionId/resume", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const body = await readJsonBody(c.req, ResumeSubscriptionBodySchema, true);
  const provider = resolveChannelProvider(channel, c.env);
  const subscription = await provider.resumeSubscription({
    subscriptionId: c.req.param("subscriptionId"),
    idempotencyKey: body.idempotencyKey,
  });
  return c.json(subscription);
});

// 11. Update subscription (plan / quantity / metadata): POST /api/subscriptions/:channel/:subscriptionId/update
app.post("/api/subscriptions/:channel/:subscriptionId/update", async (c) => {
  const channel = c.req.param("channel");
  if (!isChannelName(channel)) {
    return c.json({ code: "validation", message: "Unsupported payment channel." }, 400);
  }
  const body = await readJsonBody(c.req, UpdateSubscriptionBodySchema);
  const provider = resolveChannelProvider(channel, c.env);
  const subscription = await provider.updateSubscription({
    subscriptionId: c.req.param("subscriptionId"),
    productId: body.productId,
    quantity: body.quantity,
    subscriptionItemId: body.subscriptionItemId,
    prorationBehavior: body.prorationBehavior,
    metadata: body.metadata,
    idempotencyKey: body.idempotencyKey,
  });
  return c.json(subscription);
});

// 12. Create self-serve customer billing portal session: POST /api/portal
app.post("/api/portal", async (c) => {
  const body = await readJsonBody(c.req, PortalBodySchema);
  const provider = resolveChannelProvider(body.channel, c.env);
  const publicOrigin = trimString(c.env.PUBLIC_ORIGIN)
    ? stripTrailingSlashes(trimString(c.env.PUBLIC_ORIGIN)!)
    : undefined;
  const portal = await provider.createPortalSession({
    customerId: body.customerId,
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
        ...(error.requestId ? { requestId: error.requestId } : {}),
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
