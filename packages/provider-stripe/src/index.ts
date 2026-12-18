import {
  assertCapability,
  assertCheckoutModeSupported,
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
  attachProviderMaxWebhookBodyBytes,
  isRecord,
  type JsonRecord,
  normalizeBaseUrl,
  normalizeMetadata,
  stringOrId,
  toStringRecord,
  trimString,
  unixSecondsToIso,
  validateBillingInterval,
  validateMaxBodyBytes,
  validatePaymentType,
  validateTimeoutMs,
  validateWebhookToleranceSeconds,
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
  /** Maximum allowed raw webhook payload size in bytes (`0` disables limit). Defaults to `1048576` (1 MiB). */
  maxWebhookBodyBytes?: number;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds (used for webhook timestamp checks). */
  now?: () => number;
}

export function createStripeProvider(config: StripeProviderConfig): PaymentProvider {
  const rawApiKey = trimString(config.apiKey);
  if (!rawApiKey) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe apiKey is required.",
    });
  }
  const rawWebhookSecret = trimString(config.webhookSecret);
  if (!rawWebhookSecret) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe webhookSecret is required.",
    });
  }

  const apiKey: string = rawApiKey;
  const webhookSecret: string = rawWebhookSecret;

  const expectedMode = resolveStripeMode(apiKey, config.mode);
  let apiVersion = DEFAULT_API_VERSION;
  if (config.apiVersion !== undefined) {
    const trimmedApiVersion = trimString(config.apiVersion);
    if (!trimmedApiVersion) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: "Stripe apiVersion must be a non-empty string when provided.",
      });
    }
    apiVersion = trimmedApiVersion;
  }
  const baseUrl = normalizeBaseUrl(config.baseUrl, DEFAULT_API_BASE, STRIPE_PROVIDER_NAME);
  const webhookToleranceSeconds = validateWebhookToleranceSeconds(
    config.webhookToleranceSeconds,
    STRIPE_PROVIDER_NAME,
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  );
  const maxWebhookBodyBytes = validateMaxBodyBytes(
    config.maxWebhookBodyBytes,
    STRIPE_PROVIDER_NAME,
  );
  const timeoutMs = validateTimeoutMs(config.timeoutMs, STRIPE_PROVIDER_NAME);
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

  return attachProviderMaxWebhookBodyBytes(
    {
      name: STRIPE_PROVIDER_NAME,
      capabilities: STRIPE_CAPABILITIES,

      async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
        const mode = input.mode ?? "redirect";
        assertCheckoutModeSupported(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES, mode);

        const paymentType = validatePaymentType(input.paymentType, STRIPE_PROVIDER_NAME);
        const interval = validateBillingInterval(input.interval, STRIPE_PROVIDER_NAME);
        if (paymentType === "subscription") {
          assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        } else {
          assertCapability(
            STRIPE_PROVIDER_NAME,
            STRIPE_CAPABILITIES.oneTimePayment,
            "oneTimePayment",
          );
        }

        const orderId = trimString(input.orderId);
        if (!orderId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "orderId is required to create a Stripe checkout session.",
          });
        }

        const productId = trimString(input.productId);
        const validatedMoney =
          input.money !== undefined
            ? normalizeMoney(input.money, { provider: STRIPE_PROVIDER_NAME })
            : undefined;
        const subject = trimString(input.subject);

        if (!productId) {
          if (!validatedMoney) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "money is required when productId is not provided.",
            });
          }
          if (!subject) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "subject is required when productId is not provided.",
            });
          }
        }

        const successUrl = trimString(input.successUrl);
        if (!successUrl) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "successUrl is required for Stripe redirect checkout.",
          });
        }

        const customerId = trimString(input.customerId);
        const customerEmail = trimString(input.customerEmail);
        const cancelUrl = trimString(input.cancelUrl);
        const description = trimString(input.description);
        const validatedMetadata = normalizeMetadata(input.metadata, STRIPE_PROVIDER_NAME);
        const metadata: Record<string, string> = {
          ...validatedMetadata,
          order_id: orderId,
        };

        const lineItem = productId
          ? { price: productId, quantity: 1 }
          : {
              price_data: {
                currency: validatedMoney!.currency.toLowerCase(),
                unit_amount: validatedMoney!.amount,
                product_data: {
                  name: subject!,
                  ...(description ? { description } : {}),
                },
                ...(paymentType === "subscription"
                  ? {
                      recurring: {
                        interval: interval ?? "month",
                      },
                    }
                  : {}),
              },
              quantity: 1,
            };

        const params: Record<string, unknown> = {
          mode: paymentType === "subscription" ? "subscription" : "payment",
          success_url: successUrl,
          ...(cancelUrl ? { cancel_url: cancelUrl } : {}),
          client_reference_id: orderId,
          customer: customerId,
          customer_email: customerId ? undefined : customerEmail,
          line_items: [lineItem],
          metadata,
        };

        if (paymentType === "subscription") {
          params.subscription_data = { metadata };
        } else {
          params.payment_intent_data = { metadata };
        }

        if (input.expiresAt !== undefined) {
          const expDate =
            input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
          const expSeconds = Math.floor(expDate.getTime() / 1000);
          if (!Number.isFinite(expSeconds) || expSeconds <= 0) {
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

        const sessionId = asString(data.id);
        const checkoutUrl = asString(data.url);
        if (!sessionId || !checkoutUrl) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            message: "Stripe checkout session response did not include id or url.",
            raw: data,
          });
        }

        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId,
          providerOrderId: sessionId,
          mode,
          checkoutUrl,
          expiresAt: unixSecondsToIso(data.expires_at),
          raw: data,
        };
      },

      async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
        const id = trimString(input.providerOrderId);
        if (!id) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "providerOrderId (cs_... or pi_...) is required for Stripe getOrder().",
          });
        }
        const fallbackOrderId = trimString(input.orderId);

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
            orderId: metadata.order_id ?? metadata.orderId ?? fallbackOrderId ?? id,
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
        } else if (sessionStatus === "expired" || paymentIntent?.status === "canceled") {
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
            fallbackOrderId ??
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
        const id = trimString(input.providerOrderId);
        if (!id) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "providerOrderId (cs_... or pi_...) is required for Stripe closeOrder().",
          });
        }
        const fallbackOrderId = trimString(input.orderId);

        if (id.startsWith("pi_")) {
          const data = await requestStripe({
            method: "POST",
            path: `/v1/payment_intents/${encodeURIComponent(id)}/cancel`,
            operation: "write",
          });
          const metadata = toStringRecord(data.metadata);
          return {
            provider: STRIPE_PROVIDER_NAME,
            orderId: fallbackOrderId ?? metadata.order_id ?? metadata.orderId,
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
        const metadata = toStringRecord(data.metadata);

        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId:
            fallbackOrderId ??
            metadata.order_id ??
            metadata.orderId ??
            asString(data.client_reference_id),
          providerOrderId: asString(data.id) ?? id,
          closed: data.status === "expired",
          raw: data,
        };
      },

      async refund(input: RefundInput): Promise<RefundResult> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
        const { amount, currency } = normalizeMoney(input.money, {
          provider: STRIPE_PROVIDER_NAME,
        });

        const refundId = trimString(input.refundId);
        if (!refundId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "refundId is required for idempotent Stripe refunds.",
          });
        }
        let targetId = trimString(input.providerOrderId);
        if (!targetId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "providerOrderId (pi_..., ch_..., or cs_...) is required for Stripe refund().",
          });
        }

        let resolvedOrderId = trimString(input.orderId);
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

        const validatedRefundMetadata = normalizeMetadata(input.metadata, STRIPE_PROVIDER_NAME);
        const params: Record<string, unknown> = {
          amount,
          reason: mapStripeRefundReason(trimString(input.reason)),
          metadata: {
            ...validatedRefundMetadata,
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

        const providerRefundId = asString(data.id);
        if (!providerRefundId) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            message: "Stripe refund response did not include an id.",
            raw: data,
          });
        }

        return {
          provider: STRIPE_PROVIDER_NAME,
          refundId,
          providerRefundId,
          orderId: resolvedOrderId,
          providerOrderId: stringOrId(data.payment_intent) ?? stringOrId(data.charge) ?? targetId,
          status: mapStripeRefundStatus(data.status),
          money: {
            amount: asNumber(data.amount) ?? amount,
            currency: normalizeCurrency(asString(data.currency) ?? currency, STRIPE_PROVIDER_NAME),
          },
          raw: data,
        };
      },

      async getRefund(input: GetRefundInput): Promise<RefundResult> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
        const providerRefundId = trimString(input.providerRefundId);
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
          refundId:
            metadata.refund_id ??
            metadata.refundId ??
            trimString(input.refundId) ??
            providerRefundId,
          providerRefundId: asString(data.id) ?? providerRefundId,
          orderId: metadata.order_id ?? metadata.orderId ?? trimString(input.orderId),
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
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionId is required for Stripe getSubscription().",
          });
        }
        const data = await requestStripe({
          method: "GET",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
          operation: "read",
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            message: "Stripe getSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data);
      },

      async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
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

        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            message: "Stripe cancelSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data);
      },

      async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
        assertCapability(
          STRIPE_PROVIDER_NAME,
          STRIPE_CAPABILITIES.customerPortal,
          "customerPortal",
        );
        const customerId = trimString(input.customerId);
        const returnUrl = trimString(input.returnUrl);
        if (!customerId || !returnUrl) {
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
            customer: customerId,
            return_url: returnUrl,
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
          maxWebhookBodyBytes,
          expectedMode,
          nowFn,
        });
      },
    },
    maxWebhookBodyBytes,
  );
}
