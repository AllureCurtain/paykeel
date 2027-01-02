import {
  compactProviders,
  createPaymentRouter,
  createWebhookEventDispatcher,
  isSubscriptionPaymentEvent,
  type Money,
  type NormalizedWebhookEvent,
  type PaymentIntentType,
  type PaymentRouter,
  parseMoney,
} from "paykeel";
import { createAlipayProvider } from "paykeel/alipay";
import { createCreemProvider } from "paykeel/creem";
import { createStripeProvider } from "paykeel/stripe";
import { createMockCheckoutServer, MockProvider } from "paykeel/testing";
import { createWechatPayProvider } from "paykeel/wechat";

export interface CatalogProduct {
  readonly sku: string;
  readonly name: string;
  readonly paymentType: PaymentIntentType;
  readonly money: Money;
  /** Optional catalog product/price IDs for Stripe or Creem. */
  readonly stripePriceId?: string;
  readonly creemProductId?: string;
  /** Days of entitlement granted for one-time pass purchases. */
  readonly passDays?: number;
}

/**
 * Authoritative server-side product catalog.
 * Always resolve prices on the server with `parseMoney` (never trust client-sent amounts).
 */
export const PRODUCT_CATALOG: Readonly<Record<string, CatalogProduct>> = {
  pro_monthly_usd: {
    sku: "pro_monthly_usd",
    name: "Pro Monthly Subscription",
    paymentType: "subscription",
    money: parseMoney("19.90", "USD"),
    stripePriceId: process.env.STRIPE_PRO_MONTHLY_PRICE_ID,
    creemProductId: process.env.CREEM_PRO_MONTHLY_PRODUCT_ID,
  },
  pass_30d_cny: {
    sku: "pass_30d_cny",
    name: "Pro 30 天通行证",
    paymentType: "one_time",
    money: parseMoney("68.00", "CNY"),
    passDays: 30,
  },
  credit_pack_cny: {
    sku: "credit_pack_cny",
    name: "CNY Credit Pack",
    paymentType: "one_time",
    money: parseMoney("99.00", "CNY"),
  },
};

export function isMockCheckoutEnabled(): boolean {
  return process.env.NODE_ENV !== "production" && process.env.PAYKEEL_MOCK === "true";
}

interface PaykeelGlobalState {
  mockProvider?: MockProvider;
  router?: PaymentRouter;
  devCheckoutHandler?: (request: Request) => Promise<Response>;
}

const globalForPaykeel = globalThis as typeof globalThis & {
  __paykeelState?: PaykeelGlobalState;
};

function getGlobalState(): PaykeelGlobalState {
  if (!globalForPaykeel.__paykeelState) {
    globalForPaykeel.__paykeelState = {};
  }
  return globalForPaykeel.__paykeelState;
}

function getOrCreateMockProvider(): MockProvider | undefined {
  if (!isMockCheckoutEnabled()) {
    return undefined;
  }
  const state = getGlobalState();
  if (!state.mockProvider) {
    state.mockProvider = new MockProvider({
      name: "mock",
      checkoutBaseUrl: "/api/dev/paykeel",
    });
  }
  return state.mockProvider;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

/**
 * Builds and caches a multi-provider `PaymentRouter` driven by environment variables.
 * Uses `compactProviders` so unconfigured gateways are omitted automatically.
 */
export function getPaymentRouter(): PaymentRouter {
  const state = getGlobalState();
  if (state.router) {
    return state.router;
  }

  const appUrl = stripTrailingSlashes(process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000");
  const mockProvider = getOrCreateMockProvider();

  const providers = compactProviders({
    mock: mockProvider,
    stripe:
      process.env.STRIPE_SECRET_KEY && process.env.STRIPE_WEBHOOK_SECRET
        ? createStripeProvider({
            apiKey: process.env.STRIPE_SECRET_KEY,
            webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
          })
        : undefined,
    creem:
      process.env.CREEM_API_KEY && process.env.CREEM_WEBHOOK_SECRET
        ? createCreemProvider({
            apiKey: process.env.CREEM_API_KEY,
            webhookSecret: process.env.CREEM_WEBHOOK_SECRET,
          })
        : undefined,
    alipay:
      process.env.ALIPAY_APP_ID && process.env.ALIPAY_PRIVATE_KEY && process.env.ALIPAY_PUBLIC_KEY
        ? createAlipayProvider({
            appId: process.env.ALIPAY_APP_ID,
            privateKey: process.env.ALIPAY_PRIVATE_KEY,
            alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY,
            sellerId: process.env.ALIPAY_SELLER_ID,
            sandbox: process.env.ALIPAY_SANDBOX === "true",
            defaultNotifyUrl: `${appUrl}/api/webhooks/alipay`,
          })
        : undefined,
    wechat:
      process.env.WECHAT_APP_ID &&
      process.env.WECHAT_MCH_ID &&
      process.env.WECHAT_MCH_SERIAL_NO &&
      process.env.WECHAT_PRIVATE_KEY &&
      process.env.WECHAT_API_V3_KEY &&
      process.env.WECHAT_PUBLIC_KEY
        ? createWechatPayProvider({
            appId: process.env.WECHAT_APP_ID,
            mchId: process.env.WECHAT_MCH_ID,
            mchSerialNo: process.env.WECHAT_MCH_SERIAL_NO,
            privateKey: process.env.WECHAT_PRIVATE_KEY,
            apiV3Key: process.env.WECHAT_API_V3_KEY,
            wechatpayPublicKey: process.env.WECHAT_PUBLIC_KEY,
            wechatpayPublicKeyId: process.env.WECHAT_PUBLIC_KEY_ID,
            defaultNotifyUrl: `${appUrl}/api/webhooks/wechat`,
          })
        : undefined,
  });

  state.router = createPaymentRouter(providers);
  return state.router;
}

/**
 * Returns the local visual Mock Checkout server handler when `PAYKEEL_MOCK=true` in development.
 * Passes `onWebhookRequest` directly to the webhook route handler to avoid loopback deadlocks.
 */
export function getDevCheckoutHandler(
  onWebhookRequest: (request: Request) => Promise<Response>,
): ((request: Request) => Promise<Response>) | undefined {
  const mockProvider = getOrCreateMockProvider();
  if (!mockProvider) {
    return undefined;
  }
  const state = getGlobalState();
  if (!state.devCheckoutHandler) {
    state.devCheckoutHandler = createMockCheckoutServer({
      provider: mockProvider,
      basePath: "/api/dev/paykeel",
      onWebhookRequest,
    });
  }
  return state.devCheckoutHandler;
}

export function resetPaykeelStateForTesting(): void {
  delete globalForPaykeel.__paykeelState;
}

export interface WebhookTxContext {
  markOrderSucceeded(event: NormalizedWebhookEvent): Promise<void>;
  extendSubscription(event: NormalizedWebhookEvent): Promise<void>;
  markOrderFailed(event: NormalizedWebhookEvent): Promise<void>;
  markOrderClosed(event: NormalizedWebhookEvent): Promise<void>;
  recordRefundSucceeded(event: NormalizedWebhookEvent): Promise<void>;
  syncSubscriptionState(event: NormalizedWebhookEvent): Promise<void>;
  recordRiskEvent(event: NormalizedWebhookEvent): Promise<void>;
}

/**
 * Reusable type-safe webhook event dispatcher invoked inside your database transaction.
 */
export const webhookEventDispatcher = createWebhookEventDispatcher<WebhookTxContext>({
  "payment.succeeded": async (event, tx) => {
    if (isSubscriptionPaymentEvent(event)) {
      await tx.extendSubscription(event);
      return;
    }
    await tx.markOrderSucceeded(event);
  },
  "payment.failed": async (event, tx) => {
    await tx.markOrderFailed(event);
  },
  "payment.closed": async (event, tx) => {
    await tx.markOrderClosed(event);
  },
  "refund.succeeded": async (event, tx) => {
    await tx.recordRefundSucceeded(event);
  },
  "subscription.active": async (event, tx) => {
    await tx.syncSubscriptionState(event);
  },
  "subscription.updated": async (event, tx) => {
    await tx.syncSubscriptionState(event);
  },
  "subscription.canceled": async (event, tx) => {
    await tx.syncSubscriptionState(event);
  },
  "dispute.created": async (event, tx) => {
    await tx.recordRiskEvent(event);
  },
  "dispute.closed": async (event, tx) => {
    await tx.recordRiskEvent(event);
  },
  "fraud.warning": async (event, tx) => {
    await tx.recordRiskEvent(event);
  },
});
