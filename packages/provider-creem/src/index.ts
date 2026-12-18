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
  isRecord,
  type JsonRecord,
  stringOrId,
  toIsoTimestamp,
  toStringRecord,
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
  /** Creem webhook signing secret for `creem-signature` HMAC-SHA256 verification. */
  webhookSecret: string;
  /** Explicit runtime mode selecting live vs test API base and validating response/webhook `mode`. */
  mode?: CreemMode;
  /** Custom API base URL override. */
  baseUrl?: string;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
}

export function createCreemProvider(config: CreemProviderConfig): PaymentProvider {
  if (!config.apiKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem apiKey is required.",
    });
  }
  if (!config.webhookSecret?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem webhookSecret is required.",
    });
  }

  const apiKey = config.apiKey.trim();
  const webhookSecret = config.webhookSecret.trim();
  const expectedMode = resolveCreemMode(apiKey, config.mode);
  const baseUrl = (
    config.baseUrl ?? (expectedMode === "live" ? LIVE_API_BASE : TEST_API_BASE)
  ).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetch;

  async function requestCreem(options: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    operation: "read" | "write";
    body?: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<JsonRecord> {
    const headers: Record<string, string> = {
      "x-api-key": apiKey,
      Accept: "application/json",
    };

    let body: string | undefined;
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(options.body);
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
      provider: CREEM_PROVIDER_NAME,
      fetch: fetchImpl,
    });

    let parsed: JsonRecord;
    try {
      const json = JSON.parse(response.rawText);
      parsed = isRecord(json) ? json : { value: json };
    } catch {
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: CREEM_PROVIDER_NAME,
        statusCode: response.status,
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
        message,
        raw: parsed,
      });
    }

    assertCreemMode(expectedMode, parsed, options.path);
    return parsed;
  }

  return {
    name: CREEM_PROVIDER_NAME,
    capabilities: CREEM_CAPABILITIES,

    async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
      const mode = input.mode ?? "redirect";
      assertCheckoutModeSupported(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES, mode);

      const paymentType = input.paymentType ?? "one_time";
      if (paymentType === "subscription") {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
      } else {
        assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.oneTimePayment, "oneTimePayment");
      }

      // Creem checkouts are catalog-priced by `productId`; if callers still pass `money`,
      // validate it strictly to preserve the integer minor-unit invariant.
      if (input.money !== undefined) {
        normalizeMoney(input.money, { provider: CREEM_PROVIDER_NAME });
      }

      if (!input.orderId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message: "orderId is required to create a Creem checkout session.",
        });
      }
      if (!input.productId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message: "productId is required for catalog-driven Creem checkouts.",
        });
      }

      const orderId = input.orderId.trim();
      const metadata: Record<string, string> = {
        ...input.metadata,
        order_id: orderId,
      };

      const body: Record<string, unknown> = {
        product_id: input.productId.trim(),
        request_id: orderId,
        units: 1,
        metadata,
      };

      if (input.successUrl) {
        body.success_url = input.successUrl;
      }
      if (input.customerId) {
        body.customer = { id: input.customerId };
      } else if (input.customerEmail) {
        body.customer = { email: input.customerEmail };
      }

      const data = await requestCreem({
        method: "POST",
        path: "/v1/checkouts",
        operation: "write",
        body,
        idempotencyKey: `paykeel:checkout:${orderId}`,
      });

      const checkoutUrl = asString(data.checkout_url);
      if (!checkoutUrl) {
        throw new PaymentError({
          code: "provider_error",
          provider: CREEM_PROVIDER_NAME,
          message: "Creem checkout response did not include checkout_url.",
          raw: data,
        });
      }

      return {
        provider: CREEM_PROVIDER_NAME,
        orderId,
        providerOrderId: asString(data.id) ?? "",
        mode,
        checkoutUrl,
        expiresAt: toIsoTimestamp(data.expires_at),
        raw: data,
      };
    },

    async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
      const id = input.providerOrderId?.trim();
      if (!id) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message:
            "providerOrderId (checkout_id ch_... or transaction_id tran_...) is required for Creem getOrder().",
        });
      }

      if (id.startsWith("tran_")) {
        const data = await requestCreem({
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
            input.orderId ?? metadata.order_id ?? metadata.orderId ?? stringOrId(data.order) ?? id,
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
          raw: data,
        };
      }

      const data = await requestCreem({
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
      // while `status === "pending"`, so amount/currency default until the order is completed.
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
          asString(data.request_id) ?? metadata.order_id ?? metadata.orderId ?? input.orderId ?? id,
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
      const subId = input.subscriptionId?.trim();
      if (!subId) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message: "subscriptionId is required for Creem getSubscription().",
        });
      }

      const data = await requestCreem({
        method: "GET",
        path: `/v1/subscriptions?subscription_id=${encodeURIComponent(subId)}`,
        operation: "read",
      });
      return normalizeCreemSubscription(data);
    },

    async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
      assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.subscription, "subscription");
      const subId = input.subscriptionId?.trim();
      if (!subId) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message: "subscriptionId is required for Creem cancelSubscription().",
        });
      }

      const data = await requestCreem({
        method: "POST",
        path: `/v1/subscriptions/${encodeURIComponent(subId)}/cancel`,
        operation: "write",
        body: {
          mode: input.cancelAtPeriodEnd ? "scheduled" : "immediate",
        },
      });
      return normalizeCreemSubscription(data);
    },

    async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
      assertCapability(CREEM_PROVIDER_NAME, CREEM_CAPABILITIES.customerPortal, "customerPortal");
      if (!input.customerId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: CREEM_PROVIDER_NAME,
          message: "customerId is required for Creem createPortalSession().",
        });
      }

      const data = await requestCreem({
        method: "POST",
        path: "/v1/customers/billing",
        operation: "write",
        body: {
          customer_id: input.customerId.trim(),
        },
      });

      const url = asString(data.customer_portal_link) ?? asString(data.url);
      if (!url) {
        throw new PaymentError({
          code: "provider_error",
          provider: CREEM_PROVIDER_NAME,
          message: "Creem customer portal response did not include customer_portal_link.",
          raw: data,
        });
      }

      return {
        provider: CREEM_PROVIDER_NAME,
        url,
        raw: data,
      };
    },

    async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
      return verifyAndParseCreemWebhook(input, {
        webhookSecret,
        expectedMode,
      });
    },
  };
}
