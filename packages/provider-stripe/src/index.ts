import {
  assertCapability,
  assertCheckoutModeSupported,
  assertMinorUnitAmount,
  type CancelSubscriptionInput,
  type CheckoutSession,
  type CloseOrderInput,
  type CloseOrderResult,
  type CreateCheckoutInput,
  type CreatePortalSessionInput,
  edgeFetchRaw,
  type FetchLike,
  freezeCapabilities,
  type GetOrderInput,
  type GetRefundInput,
  type GetSubscriptionInput,
  mapHttpStatusToErrorCode,
  type NormalizedWebhookEvent,
  normalizeCurrency,
  normalizeMoney,
  type OrderStatus,
  PaymentError,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type RefundInput,
  type RefundResult,
  type Subscription,
  type WebhookInput,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  isRecord,
  type JsonRecord,
  stringOrId,
  toStringRecord,
  unixSecondsToIso,
} from "@paykeel/core/internal";
import {
  applyRefundOrderStatus,
  assertStripeLivemode,
  encodeStripeParams,
  extractPaidAtFromInvoice,
  extractPaidAtFromPaymentIntent,
  extractRefundedAmountFromPaymentIntent,
  mapStripeRefundReason,
  mapStripeRefundStatus,
  normalizeStripeSubscription,
  resolveStripeMode,
  STRIPE_PROVIDER_NAME,
  type StripeMode,
} from "./helpers.js";
import { verifyAndParseStripeWebhook } from "./webhook.js";

const DEFAULT_API_BASE = "https://api.stripe.com";
const DEFAULT_API_VERSION = "2025-02-24.acacia";
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export const STRIPE_CAPABILITIES = freezeCapabilities({
  checkoutModes: ["redirect"],
  oneTimePayment: true,
  subscription: true,
  customerPortal: true,
  refund: true,
  closeOrder: true,
  webhookVerify: "hmac-sha256",
});

export type { StripeMode };

export interface StripeProviderConfig {
  /** Stripe secret key (`sk_test_...` / `rk_test_...` or `sk_live_...` / `rk_live_...`). */
  apiKey: string;
  /** Stripe webhook endpoint signing secret (`whsec_...`). */
  webhookSecret: string;
  /** Explicit runtime mode. When provided, must match the API key prefix and incoming webhook `livemode`. */
  mode?: StripeMode;
  /** Pinned Stripe-Version header. Defaults to `2025-02-24.acacia`. */
  apiVersion?: string;
  /** Custom API base URL (defaults to `https://api.stripe.com`). */
  baseUrl?: string;
  /** Maximum allowed clock skew for `Stripe-Signature` timestamps in seconds. Defaults to `300`. */
  webhookToleranceSeconds?: number;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds (used for webhook timestamp checks). */
  now?: () => number;
}

export function createStripeProvider(config: StripeProviderConfig): PaymentProvider {
  if (!config.apiKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe apiKey is required.",
    });
  }
  if (!config.webhookSecret?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe webhookSecret is required.",
    });
  }

  const apiKey = config.apiKey.trim();
  const webhookSecret = config.webhookSecret.trim();
  const expectedMode = resolveStripeMode(apiKey, config.mode);
  const apiVersion = config.apiVersion ?? DEFAULT_API_VERSION;
  const baseUrl = (config.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const webhookToleranceSeconds =
    config.webhookToleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());

  async function requestStripe(options: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    operation: "read" | "write";
    params?: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<JsonRecord> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Stripe-Version": apiVersion,
      Accept: "application/json",
    };

    let body: URLSearchParams | undefined;
    if (options.method === "POST" && options.params) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = encodeStripeParams(options.params);
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const response = await edgeFetchRaw({
      url: `${baseUrl}${options.path}`,
      method: options.method,
      headers,
      body,
      operation: options.operation,
      timeoutMs,
      provider: STRIPE_PROVIDER_NAME,
      fetch: fetchImpl,
    });

    let parsed: JsonRecord;
    try {
      const json = JSON.parse(response.rawText);
      parsed = isRecord(json) ? json : { value: json };
    } catch {
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: STRIPE_PROVIDER_NAME,
        statusCode: response.status,
        message: `Stripe returned a non-JSON response (HTTP ${response.status}).`,
        raw: response.rawText,
      });
    }

    if (!response.ok) {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      const errMsg = asString(errObj?.message) ?? `Stripe API error (HTTP ${response.status}).`;
      const errCode = asString(errObj?.code);
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: STRIPE_PROVIDER_NAME,
        statusCode: response.status,
        providerCode: errCode,
        message: errMsg,
        raw: parsed,
      });
    }

    assertStripeLivemode(expectedMode, parsed, options.path);
    return parsed;
  }

  return {
    name: STRIPE_PROVIDER_NAME,
    capabilities: STRIPE_CAPABILITIES,

    async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
      const mode = input.mode ?? "redirect";
      assertCheckoutModeSupported(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES, mode);

      const paymentType = input.paymentType ?? "one_time";
      if (paymentType === "subscription") {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
      } else {
        assertCapability(
          STRIPE_PROVIDER_NAME,
          STRIPE_CAPABILITIES.oneTimePayment,
          "oneTimePayment",
        );
      }

      if (!input.orderId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "orderId is required to create a Stripe checkout session.",
        });
      }

      const productId = input.productId?.trim();
      const validatedMoney =
        input.money !== undefined
          ? normalizeMoney(input.money, { provider: STRIPE_PROVIDER_NAME })
          : undefined;

      if (!productId) {
        if (!validatedMoney) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "money is required when productId is not provided.",
          });
        }
        if (!input.subject?.trim()) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subject is required when productId is not provided.",
          });
        }
      }

      if (!input.successUrl?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "successUrl is required for Stripe redirect checkout.",
        });
      }

      const orderId = input.orderId.trim();
      const metadata: Record<string, string> = {
        ...input.metadata,
        order_id: orderId,
      };

      const lineItem = productId
        ? { price: productId, quantity: 1 }
        : {
            price_data: {
              currency: validatedMoney!.currency.toLowerCase(),
              unit_amount: validatedMoney!.amount,
              product_data: {
                name: input.subject!.trim(),
                ...(input.description ? { description: input.description } : {}),
              },
              ...(paymentType === "subscription"
                ? {
                    recurring: {
                      interval: input.interval ?? "month",
                    },
                  }
                : {}),
            },
            quantity: 1,
          };

      const params: Record<string, unknown> = {
        mode: paymentType === "subscription" ? "subscription" : "payment",
        success_url: input.successUrl.trim(),
        ...(input.cancelUrl ? { cancel_url: input.cancelUrl.trim() } : {}),
        client_reference_id: orderId,
        customer: input.customerId,
        customer_email: input.customerId ? undefined : input.customerEmail,
        line_items: [lineItem],
        metadata,
      };

      if (paymentType === "subscription") {
        params.subscription_data = { metadata };
      } else {
        params.payment_intent_data = { metadata };
      }

      if (input.expiresAt) {
        const expDate =
          input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
        const expSeconds = Math.floor(expDate.getTime() / 1000);
        if (!Number.isFinite(expSeconds)) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "Invalid expiresAt timestamp.",
          });
        }
        params.expires_at = expSeconds;
      }

      const data = await requestStripe({
        method: "POST",
        path: "/v1/checkout/sessions",
        operation: "write",
        params,
        idempotencyKey: `paykeel:checkout:${orderId}`,
      });

      return {
        provider: STRIPE_PROVIDER_NAME,
        orderId,
        providerOrderId: asString(data.id) ?? "",
        mode,
        checkoutUrl: asString(data.url),
        expiresAt: unixSecondsToIso(data.expires_at),
        raw: data,
      };
    },

    async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
      const id = input.providerOrderId?.trim();
      if (!id) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "providerOrderId (cs_... or pi_...) is required for Stripe getOrder().",
        });
      }

      if (id.startsWith("pi_")) {
        const pi = await requestStripe({
          method: "GET",
          path: `/v1/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`,
          operation: "read",
        });
        const metadata = toStringRecord(pi.metadata);
        const amount = asNumber(pi.amount) ?? 0;
        const refundedAmount = extractRefundedAmountFromPaymentIntent(pi);
        const currency = normalizeCurrency(asString(pi.currency) ?? "USD", STRIPE_PROVIDER_NAME);
        let baseStatus: OrderStatus = "pending";
        if (pi.status === "succeeded") baseStatus = "succeeded";
        else if (pi.status === "canceled") baseStatus = "closed";
        else if (pi.status === "requires_payment_method" && pi.last_payment_error) {
          baseStatus = "failed";
        }

        const status = applyRefundOrderStatus(baseStatus, amount, refundedAmount);
        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId: metadata.order_id ?? metadata.orderId ?? input.orderId ?? id,
          providerOrderId: asString(pi.id) ?? id,
          status,
          money: { amount, currency },
          refundedAmount,
          paidAt: baseStatus === "succeeded" ? extractPaidAtFromPaymentIntent(pi) : undefined,
          customerId: stringOrId(pi.customer),
          metadata,
          raw: pi,
        };
      }

      if (!id.startsWith("cs_")) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: `Invalid Stripe providerOrderId "${id}". Expected cs_... or pi_... identifier.`,
        });
      }

      const session = await requestStripe({
        method: "GET",
        path: `/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent.latest_charge&expand[]=invoice`,
        operation: "read",
      });

      const metadata = toStringRecord(session.metadata);
      const paymentIntent = isRecord(session.payment_intent) ? session.payment_intent : undefined;
      const invoice = isRecord(session.invoice) ? session.invoice : undefined;
      const paymentStatus = asString(session.payment_status);
      const sessionStatus = asString(session.status);

      let baseStatus: OrderStatus = "pending";
      if (paymentStatus === "paid" || paymentStatus === "no_payment_required") {
        baseStatus = "succeeded";
      } else if (sessionStatus === "expired") {
        baseStatus = "closed";
      } else if (
        paymentIntent?.status === "requires_payment_method" &&
        paymentIntent.last_payment_error
      ) {
        baseStatus = "failed";
      }

      const amount = asNumber(session.amount_total) ?? asNumber(paymentIntent?.amount) ?? 0;
      const refundedAmount = extractRefundedAmountFromPaymentIntent(paymentIntent);
      const status = applyRefundOrderStatus(baseStatus, amount, refundedAmount);
      const currency = normalizeCurrency(
        asString(session.currency) ?? asString(paymentIntent?.currency) ?? "USD",
        STRIPE_PROVIDER_NAME,
      );

      return {
        provider: STRIPE_PROVIDER_NAME,
        orderId:
          metadata.order_id ??
          metadata.orderId ??
          asString(session.client_reference_id) ??
          input.orderId ??
          id,
        providerOrderId: asString(session.id) ?? id,
        status,
        money: { amount, currency },
        refundedAmount,
        paidAt:
          baseStatus === "succeeded"
            ? (extractPaidAtFromPaymentIntent(paymentIntent) ?? extractPaidAtFromInvoice(invoice))
            : undefined,
        customerId: stringOrId(session.customer),
        subscriptionId: stringOrId(session.subscription),
        metadata,
        raw: session,
      };
    },

    async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.closeOrder, "closeOrder");
      const id = input.providerOrderId?.trim();
      if (!id) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "providerOrderId (cs_... or pi_...) is required for Stripe closeOrder().",
        });
      }

      if (id.startsWith("pi_")) {
        const data = await requestStripe({
          method: "POST",
          path: `/v1/payment_intents/${encodeURIComponent(id)}/cancel`,
          operation: "write",
        });
        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId: input.orderId ?? toStringRecord(data.metadata).order_id,
          providerOrderId: asString(data.id) ?? id,
          closed: data.status === "canceled",
          raw: data,
        };
      }

      if (!id.startsWith("cs_")) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: `Invalid Stripe closeOrder target "${id}". Expected cs_... or pi_... identifier.`,
        });
      }

      const data = await requestStripe({
        method: "POST",
        path: `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`,
        operation: "write",
      });

      return {
        provider: STRIPE_PROVIDER_NAME,
        orderId: input.orderId ?? asString(data.client_reference_id),
        providerOrderId: asString(data.id) ?? id,
        closed: data.status === "expired",
        raw: data,
      };
    },

    async refund(input: RefundInput): Promise<RefundResult> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
      const amount = assertMinorUnitAmount(input.money.amount, { provider: STRIPE_PROVIDER_NAME });
      const currency = normalizeCurrency(input.money.currency, STRIPE_PROVIDER_NAME);

      if (!input.refundId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "refundId is required for idempotent Stripe refunds.",
        });
      }
      let targetId = input.providerOrderId?.trim();
      if (!targetId) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "providerOrderId (pi_..., ch_..., or cs_...) is required for Stripe refund().",
        });
      }

      let resolvedOrderId = input.orderId?.trim() || undefined;
      if (targetId.startsWith("cs_")) {
        const session = await requestStripe({
          method: "GET",
          path: `/v1/checkout/sessions/${encodeURIComponent(targetId)}`,
          operation: "read",
        });
        const resolvedPi = stringOrId(session.payment_intent);
        if (!resolvedPi) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: `Checkout session "${targetId}" does not have an associated settled payment_intent to refund.`,
          });
        }
        if (!resolvedOrderId) {
          const sessionMeta = toStringRecord(session.metadata);
          resolvedOrderId =
            sessionMeta.order_id ?? sessionMeta.orderId ?? asString(session.client_reference_id);
        }
        targetId = resolvedPi;
      } else if (!targetId.startsWith("pi_") && !targetId.startsWith("ch_")) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: `Invalid Stripe refund target "${targetId}". Expected pi_..., ch_..., or cs_... identifier.`,
        });
      }

      const refundId = input.refundId.trim();
      const params: Record<string, unknown> = {
        amount,
        reason: mapStripeRefundReason(input.reason),
        metadata: {
          ...input.metadata,
          refund_id: refundId,
          ...(resolvedOrderId ? { order_id: resolvedOrderId } : {}),
        },
      };

      if (targetId.startsWith("ch_")) {
        params.charge = targetId;
      } else {
        params.payment_intent = targetId;
      }

      const data = await requestStripe({
        method: "POST",
        path: "/v1/refunds",
        operation: "write",
        params,
        idempotencyKey: `paykeel:refund:${refundId}`,
      });

      return {
        provider: STRIPE_PROVIDER_NAME,
        refundId,
        providerRefundId: asString(data.id) ?? "",
        orderId: resolvedOrderId,
        providerOrderId: stringOrId(data.payment_intent) ?? stringOrId(data.charge) ?? targetId,
        status: mapStripeRefundStatus(data.status),
        money: {
          amount: asNumber(data.amount) ?? amount,
          currency: asString(data.currency)?.toUpperCase() ?? currency,
        },
        raw: data,
      };
    },

    async getRefund(input: GetRefundInput): Promise<RefundResult> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
      const providerRefundId = input.providerRefundId?.trim();
      if (!providerRefundId?.startsWith("re_")) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "providerRefundId (re_...) is required for Stripe getRefund().",
        });
      }

      const data = await requestStripe({
        method: "GET",
        path: `/v1/refunds/${encodeURIComponent(providerRefundId)}`,
        operation: "read",
      });

      const metadata = toStringRecord(data.metadata);
      return {
        provider: STRIPE_PROVIDER_NAME,
        refundId: metadata.refund_id ?? input.refundId ?? providerRefundId,
        providerRefundId: asString(data.id) ?? providerRefundId,
        orderId: metadata.order_id ?? input.orderId,
        providerOrderId: stringOrId(data.payment_intent) ?? stringOrId(data.charge),
        status: mapStripeRefundStatus(data.status),
        money: {
          amount: asNumber(data.amount) ?? 0,
          currency: normalizeCurrency(asString(data.currency) ?? "USD", STRIPE_PROVIDER_NAME),
        },
        raw: data,
      };
    },

    async getSubscription(input: GetSubscriptionInput): Promise<Subscription> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
      if (!input.subscriptionId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "subscriptionId is required for Stripe getSubscription().",
        });
      }
      const data = await requestStripe({
        method: "GET",
        path: `/v1/subscriptions/${encodeURIComponent(input.subscriptionId.trim())}`,
        operation: "read",
      });
      return normalizeStripeSubscription(data);
    },

    async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
      const subId = input.subscriptionId?.trim();
      if (!subId) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "subscriptionId is required for Stripe cancelSubscription().",
        });
      }

      const data = input.cancelAtPeriodEnd
        ? await requestStripe({
            method: "POST",
            path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
            operation: "write",
            params: { cancel_at_period_end: true },
          })
        : await requestStripe({
            method: "DELETE",
            path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
            operation: "write",
          });

      return normalizeStripeSubscription(data);
    },

    async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
      assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.customerPortal, "customerPortal");
      if (!input.customerId?.trim() || !input.returnUrl?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: STRIPE_PROVIDER_NAME,
          message: "customerId and returnUrl are required for Stripe createPortalSession().",
        });
      }

      const data = await requestStripe({
        method: "POST",
        path: "/v1/billing_portal/sessions",
        operation: "write",
        params: {
          customer: input.customerId.trim(),
          return_url: input.returnUrl.trim(),
        },
      });

      const url = asString(data.url);
      if (!url) {
        throw new PaymentError({
          code: "provider_error",
          provider: STRIPE_PROVIDER_NAME,
          message: "Stripe billing portal session response did not include a URL.",
          raw: data,
        });
      }

      return {
        provider: STRIPE_PROVIDER_NAME,
        url,
        raw: data,
      };
    },

    async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
      return verifyAndParseStripeWebhook(input, {
        webhookSecret,
        webhookToleranceSeconds,
        expectedMode,
        nowFn,
      });
    },
  };
}
