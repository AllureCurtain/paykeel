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
  type ProrationBehavior,
  type RefundInput,
  type RefundResult,
  type ResumeSubscriptionInput,
  type Subscription,
  type UpdateSubscriptionInput,
  type WebhookInput,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  assertAllowedProviderOptionKeys,
  attachProviderMaxWebhookBodyBytes,
  createCryptoKeyStore,
  getProviderOptionsEntry,
  isRecord,
  type JsonRecord,
  normalizeBaseUrl,
  normalizeMetadata,
  normalizeSecretList,
  stringOrId,
  toIsoTimestamp,
  toStringRecord,
  trimString,
  validateBillingInterval,
  validateMaxBodyBytes,
  validatePaymentType,
  validateQuantity,
  validateTimeoutMs,
  validateWebhookToleranceSeconds,
} from "@paykeel/core/internal";
import {
  assertCreemMode,
  CREEM_PROVIDER_NAME,
  type CreemMode,
  normalizeCreemSubscription,
  resolveCreemMode,
} from "./helpers.js";
import { verifyAndParseCreemWebhook } from "./webhook.js";

const LIVE_API_BASE = "https://api.creem.io";
const TEST_API_BASE = "https://test-api.creem.io";

type CreemUpdateBehavior = "proration-charge-immediately" | "proration-charge" | "proration-none";

function mapCreemProrationBehavior(
  prorationBehavior: ProrationBehavior | undefined,
): CreemUpdateBehavior | undefined {
  if (prorationBehavior === undefined) {
    return undefined;
  }
  switch (prorationBehavior) {
    case "always_invoice":
      return "proration-charge-immediately";
    case "create_prorations":
      return "proration-charge";
    case "none":
      return "proration-none";
    default:
      throw new PaymentError({
        code: "validation",
        provider: CREEM_PROVIDER_NAME,
        message: `Invalid prorationBehavior "${String(prorationBehavior)}". Expected "create_prorations", "always_invoice", or "none".`,
      });
  }
}

export const CREEM_CAPABILITIES = freezeCapabilities({
  checkoutModes: ["redirect"],
  oneTimePayment: true,
  subscription: true,
  customerPortal: true,
  refund: false,
  closeOrder: false,
  webhookVerify: "hmac-sha256",
});

export type { CreemMode };

export interface CreemProviderConfig {
  /** Creem API key (`creem_test_...` or `creem_live_...` / `creem_...`). */
  apiKey: string;
  /**
   * Creem webhook signing secret for `creem-signature` HMAC-SHA256 verification, or a non-empty
   * list of secrets (`[currentSecret, previousSecret]`) for zero-downtime secret rotation.
   */
  webhookSecret: string | readonly string[];
  /** Explicit runtime mode selecting live vs test API base and validating response/webhook `mode`. */
  mode?: CreemMode;
  /** Custom API base URL override. */
  baseUrl?: string;
  /**
   * Optional replay tolerance window in seconds for signed webhook `created_at`.
   * Defaults to `0` (disabled) to tolerate legitimate delayed retries.
   */
  webhookToleranceSeconds?: number;
  /** Maximum allowed raw webhook payload size in bytes (`0` disables limit). Defaults to `1048576` (1 MiB). */
  maxWebhookBodyBytes?: number;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds (used as fallback when webhook timestamps are absent). */
  now?: () => number;
}

export function createCreemProvider(config: CreemProviderConfig): PaymentProvider {
  const rawApiKey = trimString(config.apiKey);
  if (!rawApiKey) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem apiKey is required.",
    });
  }
  const webhookSecrets = normalizeSecretList(
    config.webhookSecret,
    "Creem webhookSecret",
    CREEM_PROVIDER_NAME,
  );

  const apiKey: string = rawApiKey;

  const expectedMode = resolveCreemMode(apiKey, config.mode);
  const baseUrl = normalizeBaseUrl(
    config.baseUrl,
    expectedMode === "live" ? LIVE_API_BASE : TEST_API_BASE,
    CREEM_PROVIDER_NAME,
  );
  const maxWebhookBodyBytes = validateMaxBodyBytes(config.maxWebhookBodyBytes, CREEM_PROVIDER_NAME);
  const webhookToleranceSeconds = validateWebhookToleranceSeconds(
    config.webhookToleranceSeconds,
    CREEM_PROVIDER_NAME,
    0,
  );
  const timeoutMs = validateTimeoutMs(config.timeoutMs, CREEM_PROVIDER_NAME);
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());
  // Per-provider-instance lazy WebCrypto key cache.
  const cryptoStore = createCryptoKeyStore();

  async function requestCreem(options: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    operation: "read" | "write";
    body?: Record<string, unknown>;
  }): Promise<{ data: JsonRecord; requestId?: string }> {
    const headers: Record<string, string> = {
      "x-api-key": apiKey,
      Accept: "application/json",
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
    }

    const response = await edgeFetchRaw({
      url: `${baseUrl}${options.path}`,
      method: options.method,
      headers,
      body,
      operation: options.operation,
      timeoutMs,
      provider: CREEM_PROVIDER_NAME,
      fetch: fetchImpl,
    });
    const requestId = response.requestId;

    let parsed: JsonRecord;
    try {
      const json = JSON.parse(response.rawText);
      parsed = isRecord(json) ? json : { value: json };
    } catch {
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: CREEM_PROVIDER_NAME,
        statusCode: response.status,
        requestId,
        message: `Creem returned a non-JSON response (HTTP ${response.status}).`,
        raw: response.rawText,
      });
    }

    if (!response.ok) {
      const arrayMessage = Array.isArray(parsed.message)
        ? parsed.message.filter(
            (item): item is string => typeof item === "string" && item.length > 0,
          )
        : [];
      const message =
        (arrayMessage.length > 0 ? arrayMessage.join("; ") : undefined) ??
        asString(parsed.message) ??
        asString(parsed.error) ??
        `Creem API error (HTTP ${response.status}).`;
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: CREEM_PROVIDER_NAME,
        statusCode: response.status,
        requestId,
        message,
        raw: parsed,
      });
    }

    assertCreemMode(expectedMode, parsed, options.path);
    return { data: parsed, requestId };
  }

  return attachProviderMaxWebhookBodyBytes(
    {
      name: CREEM_PROVIDER_NAME,
      capabilities: CREEM_CAPABILITIES,

      async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
        const mode = input.mode ?? "redirect";
        assertCheckoutModeSupported(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES, mode);

        const paymentType = validatePaymentType(input.paymentType, CREEM_PROVIDER_NAME);
        validateBillingInterval(input.interval, CREEM_PROVIDER_NAME);
        if (paymentType === "subscription") {
          assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
        } else {
          assertCapability(
            CREEM_PROVIDER_NAME,
            CREEM_CAPABILITIES.oneTimePayment,
            "oneTimePayment",
          );
        }

        // Creem checkouts are catalog-priced by `productId`; if callers still pass `money`,
        // validate it strictly to preserve the integer minor-unit invariant.
        if (input.money !== undefined) {
          normalizeMoney(input.money, { provider: CREEM_PROVIDER_NAME });
        }

        const orderId = trimString(input.orderId);
        if (!orderId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "orderId is required to create a Creem checkout session.",
          });
        }
        const productId = trimString(input.productId);
        if (!productId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "productId is required for catalog-driven Creem checkouts.",
          });
        }

        const validatedMetadata = normalizeMetadata(input.metadata, CREEM_PROVIDER_NAME);
        const metadata: Record<string, string> = {
          ...validatedMetadata,
          order_id: orderId,
        };
        const quantity = validateQuantity(input.quantity, CREEM_PROVIDER_NAME);

        const creemOptions = getProviderOptionsEntry(
          input.providerOptions,
          "creem",
          CREEM_PROVIDER_NAME,
        );
        if (creemOptions) {
          assertAllowedProviderOptionKeys(
            creemOptions,
            ["discountCode"],
            "creem",
            CREEM_PROVIDER_NAME,
          );
        }
        const discountCode = trimString(creemOptions?.discountCode);
        if (creemOptions?.discountCode !== undefined && !discountCode) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "providerOptions.creem.discountCode must be a non-empty string.",
          });
        }

        const body: Record<string, unknown> = {
          product_id: productId,
          request_id: orderId,
          units: quantity,
          metadata,
          ...(discountCode ? { discount_code: discountCode } : {}),
        };

        const successUrl = trimString(input.successUrl);
        const customerId = trimString(input.customerId);
        const customerEmail = trimString(input.customerEmail);

        if (successUrl) {
          body.success_url = successUrl;
        }
        if (customerId) {
          body.customer = { id: customerId };
        } else if (customerEmail) {
          body.customer = { email: customerEmail };
        }

        // Creem's `/v1/checkouts` API ties retries through the caller-supplied `request_id`
        // (mapped to `orderId`) rather than an `Idempotency-Key` header; do not send an
        // undocumented header. If a create-call times out, reconcile via getOrder/request_id or
        // accept that a retry may create a new checkout session.
        const { data, requestId } = await requestCreem({
          method: "POST",
          path: "/v1/checkouts",
          operation: "write",
          body,
        });

        const checkoutId = asString(data.id);
        const checkoutUrl = asString(data.checkout_url);
        if (!checkoutId || !checkoutUrl) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem checkout response did not include id or checkout_url.",
            requestId,
            raw: data,
          });
        }

        return {
          provider: CREEM_PROVIDER_NAME,
          orderId,
          providerOrderId: checkoutId,
          mode,
          checkoutUrl,
          expiresAt: toIsoTimestamp(data.expires_at),
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
        const id = trimString(input.providerOrderId);
        if (!id) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message:
              "providerOrderId (checkout_id ch_... or transaction_id tran_...) is required for Creem getOrder().",
          });
        }
        const fallbackOrderId = trimString(input.orderId);

        if (id.startsWith("ord_")) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message:
              'Creem order IDs ("ord_...") are not accepted by getOrder(). Pass providerOrderId as checkout_id ("ch_...") or transaction_id ("tran_...").',
          });
        }
        if (!id.startsWith("ch_") && !id.startsWith("chk_") && !id.startsWith("tran_")) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: `Unsupported Creem providerOrderId "${id}". Expected checkout_id ("ch_...") or transaction_id ("tran_...").`,
          });
        }

        if (id.startsWith("tran_")) {
          const { data, requestId } = await requestCreem({
            method: "GET",
            path: `/v1/transactions?transaction_id=${encodeURIComponent(id)}`,
            operation: "read",
          });

          const amount = asNumber(data.amount_paid) ?? asNumber(data.amount) ?? 0;
          const explicitRefunded = asNumber(data.refunded_amount);
          const rawStatus = asString(data.status);

          let status: OrderStatus = "pending";
          if (rawStatus === "refunded") {
            status = "refunded";
          } else if (rawStatus === "partialRefund" || rawStatus === "partially_refunded") {
            status = "partially_refunded";
          } else if (rawStatus === "paid" || rawStatus === "completed") {
            if (explicitRefunded !== undefined && explicitRefunded > 0) {
              status = amount > 0 && explicitRefunded >= amount ? "refunded" : "partially_refunded";
            } else {
              status = "succeeded";
            }
          } else if (rawStatus === "failed" || rawStatus === "uncollectible") {
            status = "failed";
          } else if (rawStatus === "void" || rawStatus === "canceled" || rawStatus === "expired") {
            status = "closed";
          }

          const refundedAmount = explicitRefunded ?? (status === "refunded" ? amount : 0);
          const isSettled =
            status === "succeeded" || status === "refunded" || status === "partially_refunded";
          const metadata = toStringRecord(data.metadata);

          return {
            provider: CREEM_PROVIDER_NAME,
            orderId:
              metadata.order_id ??
              metadata.orderId ??
              fallbackOrderId ??
              stringOrId(data.order) ??
              id,
            providerOrderId: asString(data.id) ?? id,
            status,
            money: {
              amount,
              currency: normalizeCurrency(asString(data.currency) ?? "USD", CREEM_PROVIDER_NAME),
            },
            refundedAmount,
            paidAt: isSettled ? toIsoTimestamp(data.created_at) : undefined,
            customerId: stringOrId(data.customer),
            subscriptionId: stringOrId(data.subscription),
            metadata,
            ...(requestId !== undefined ? { requestId } : {}),
            raw: data,
          };
        }

        const { data, requestId } = await requestCreem({
          method: "GET",
          path: `/v1/checkouts?checkout_id=${encodeURIComponent(id)}`,
          operation: "read",
        });

        const rawStatus = asString(data.status);
        let status: OrderStatus = "pending";
        if (rawStatus === "completed") {
          status = "succeeded";
        } else if (rawStatus === "expired" || rawStatus === "canceled") {
          status = "closed";
        }

        const orderObj = isRecord(data.order) ? data.order : {};
        const productObj = isRecord(data.product) ? data.product : undefined;
        const units = asNumber(data.units) ?? 1;
        const productPrice = asNumber(productObj?.price);
        const metadata = toStringRecord(data.metadata);
        // Note: Creem's GET /v1/checkouts omits `order` (and returns `product` as an ID string)
        // while `status === "pending"`, so amount/currency are derived from product price * units
        // or fall back to placeholders ({ amount: 0, currency: "USD" }) until the order completes.
        // NEVER use pending placeholder money for reconciliation/accounting; re-query the
        // `tran_...` transaction or wait for `checkout.completed`.
        const amount =
          asNumber(orderObj.amount) ??
          asNumber(data.amount) ??
          (productPrice !== undefined ? productPrice * units : 0);
        const currency = normalizeCurrency(
          asString(orderObj.currency) ??
            asString(data.currency) ??
            asString(productObj?.currency) ??
            "USD",
          CREEM_PROVIDER_NAME,
        );

        return {
          provider: CREEM_PROVIDER_NAME,
          orderId:
            asString(data.request_id) ??
            metadata.order_id ??
            metadata.orderId ??
            fallbackOrderId ??
            id,
          providerOrderId: asString(data.id) ?? id,
          status,
          money: { amount, currency },
          paidAt:
            status === "succeeded"
              ? toIsoTimestamp(orderObj.updated_at ?? data.updated_at)
              : undefined,
          customerId: stringOrId(data.customer),
          subscriptionId: stringOrId(data.subscription),
          metadata,
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async closeOrder(_input: CloseOrderInput): Promise<CloseOrderResult> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.closeOrder, "closeOrder");
        throw new PaymentError({
          code: "unsupported",
          provider: CREEM_PROVIDER_NAME,
          message: "Unsupported.",
        });
      },

      async refund(_input: RefundInput): Promise<RefundResult> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.refund, "refund");
        throw new PaymentError({
          code: "unsupported",
          provider: CREEM_PROVIDER_NAME,
          message: "Unsupported.",
        });
      },

      async getRefund(_input: GetRefundInput): Promise<RefundResult> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.refund, "refund");
        throw new PaymentError({
          code: "unsupported",
          provider: CREEM_PROVIDER_NAME,
          message: "Unsupported.",
        });
      },

      async getSubscription(input: GetSubscriptionInput): Promise<Subscription> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "subscriptionId is required for Creem getSubscription().",
          });
        }

        const { data, requestId } = await requestCreem({
          method: "GET",
          path: `/v1/subscriptions?subscription_id=${encodeURIComponent(subId)}`,
          operation: "read",
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem getSubscription response did not include an id.",
            requestId,
            raw: data,
          });
        }
        return normalizeCreemSubscription(data, requestId);
      },

      async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "subscriptionId is required for Creem cancelSubscription().",
          });
        }

        const { data, requestId } = await requestCreem({
          method: "POST",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}/cancel`,
          operation: "write",
          body: {
            mode: input.cancelAtPeriodEnd ? "scheduled" : "immediate",
          },
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem cancelSubscription response did not include an id.",
            requestId,
            raw: data,
          });
        }
        return normalizeCreemSubscription(data, requestId);
      },

      async resumeSubscription(input: ResumeSubscriptionInput): Promise<Subscription> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "subscriptionId is required for Creem resumeSubscription().",
          });
        }

        const { data, requestId } = await requestCreem({
          method: "POST",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}/resume`,
          operation: "write",
          body: {},
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem resumeSubscription response did not include an id.",
            requestId,
            raw: data,
          });
        }
        return normalizeCreemSubscription(data, requestId);
      },

      async updateSubscription(input: UpdateSubscriptionInput): Promise<Subscription> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "subscriptionId is required for Creem updateSubscription().",
          });
        }

        if (input.metadata !== undefined) {
          throw new PaymentError({
            code: "unsupported",
            provider: CREEM_PROVIDER_NAME,
            message:
              "Creem updateSubscription() does not support updating subscription metadata directly.",
          });
        }

        const productId = trimString(input.productId);
        const quantity =
          input.quantity !== undefined
            ? validateQuantity(input.quantity, CREEM_PROVIDER_NAME)
            : undefined;
        const subscriptionItemId = trimString(input.subscriptionItemId);
        const updateBehavior = mapCreemProrationBehavior(input.prorationBehavior);

        if (!productId && quantity === undefined) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message:
              "At least one of productId or quantity is required for Creem updateSubscription().",
          });
        }

        if (productId && quantity !== undefined) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message:
              "Creem requires separate calls for plan upgrade (productId) and seat quantity update (quantity) because they target distinct endpoints.",
          });
        }

        if (productId) {
          const { data, requestId } = await requestCreem({
            method: "POST",
            path: `/v1/subscriptions/${encodeURIComponent(subId)}/upgrade`,
            operation: "write",
            body: {
              product_id: productId,
              ...(updateBehavior ? { update_behavior: updateBehavior } : {}),
            },
          });
          if (!asString(data.id)) {
            throw new PaymentError({
              code: "provider_error",
              provider: CREEM_PROVIDER_NAME,
              message: "Creem updateSubscription response did not include an id.",
              requestId,
              raw: data,
            });
          }
          return normalizeCreemSubscription(data, requestId);
        }

        let itemId = subscriptionItemId;
        if (!itemId) {
          const { data: currentSub, requestId: fetchRequestId } = await requestCreem({
            method: "GET",
            path: `/v1/subscriptions?subscription_id=${encodeURIComponent(subId)}`,
            operation: "read",
          });
          if (Array.isArray(currentSub.items)) {
            if (currentSub.items.length > 1) {
              throw new PaymentError({
                code: "validation",
                provider: CREEM_PROVIDER_NAME,
                message:
                  "Creem subscription has multiple items; specify subscriptionItemId explicitly to update quantity.",
                requestId: fetchRequestId,
              });
            }
            if (currentSub.items.length === 1 && isRecord(currentSub.items[0])) {
              itemId = asString(currentSub.items[0].id);
            }
          }
          if (!itemId && isRecord(currentSub.item)) {
            itemId = asString(currentSub.item.id);
          }
          if (!itemId) {
            throw new PaymentError({
              code: "provider_error",
              provider: CREEM_PROVIDER_NAME,
              message:
                "Creem subscription response did not include a resolvable subscription item id.",
              requestId: fetchRequestId,
              raw: currentSub,
            });
          }
        }

        const { data, requestId } = await requestCreem({
          method: "POST",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
          operation: "write",
          body: {
            items: [{ id: itemId, units: quantity }],
            ...(updateBehavior ? { update_behavior: updateBehavior } : {}),
          },
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem updateSubscription response did not include an id.",
            requestId,
            raw: data,
          });
        }
        return normalizeCreemSubscription(data, requestId);
      },

      async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.customerPortal, "customerPortal");
        const customerId = trimString(input.customerId);
        if (!customerId) {
          throw new PaymentError({
            code: "validation",
            provider: CREEM_PROVIDER_NAME,
            message: "customerId is required for Creem createPortalSession().",
          });
        }

        const { data, requestId } = await requestCreem({
          method: "POST",
          path: "/v1/customers/billing",
          operation: "write",
          body: {
            customer_id: customerId,
          },
        });

        const url = asString(data.customer_portal_link) ?? asString(data.url);
        if (!url) {
          throw new PaymentError({
            code: "provider_error",
            provider: CREEM_PROVIDER_NAME,
            message: "Creem customer portal response did not include customer_portal_link.",
            requestId,
            raw: data,
          });
        }

        return {
          provider: CREEM_PROVIDER_NAME,
          url,
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
        return verifyAndParseCreemWebhook(input, {
          webhookSecrets,
          expectedMode,
          maxWebhookBodyBytes,
          nowFn,
          webhookToleranceSeconds,
          cryptoStore,
        });
      },
    },
    maxWebhookBodyBytes,
  );
}
