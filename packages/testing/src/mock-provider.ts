import {
  assertCapability,
  assertCheckoutModeSupported,
  type CancelSubscriptionInput,
  type CheckoutSession,
  type CloseOrderInput,
  type CloseOrderResult,
  type CreateCheckoutInput,
  type CreatePortalSessionInput,
  extractRawWebhook,
  freezeCapabilities,
  type GetOrderInput,
  type GetRefundInput,
  type GetSubscriptionInput,
  type NormalizedWebhookEvent,
  normalizeMoney,
  PaymentError,
  type PaymentErrorCode,
  type PaymentErrorInit,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type ProviderCapabilities,
  type RefundInput,
  type RefundResult,
  type Subscription,
  type WebhookEventType,
  type WebhookInput,
} from "@paykeel/core";
import { concatBytes, hexToBytes, hmacSha256Verify, utf8ToBytes } from "@paykeel/core/internal";
import {
  createMockWebhookRequest,
  DEFAULT_MOCK_WEBHOOK_SECRET,
  MOCK_WEBHOOK_SIGNATURE_HEADER,
} from "./mock-webhook.js";

export type MockInterceptableMethod =
  | "createCheckout"
  | "getOrder"
  | "closeOrder"
  | "refund"
  | "getRefund"
  | "getSubscription"
  | "cancelSubscription"
  | "createPortalSession"
  | "verifyAndParseWebhook";

export interface MockProviderOptions {
  name?: string;
  webhookSecret?: string;
  /** Maximum allowed clock skew in seconds for webhook replay protection. Defaults to 300s (5m). */
  webhookToleranceSeconds?: number;
  /** Custom clock returning Unix epoch milliseconds (useful for deterministic replay tests). */
  now?: () => number;
  capabilities?: Partial<ProviderCapabilities>;
}

const DEFAULT_MOCK_CAPABILITIES: ProviderCapabilities = {
  checkoutModes: ["redirect", "qrcode", "jsapi", "h5"],
  oneTimePayment: true,
  subscription: true,
  customerPortal: true,
  refund: true,
  closeOrder: true,
  webhookVerify: "hmac-sha256",
};

const WRITE_METHODS = new Set<MockInterceptableMethod>([
  "createCheckout",
  "closeOrder",
  "refund",
  "cancelSubscription",
]);

const VALID_WEBHOOK_TYPES = new Set<WebhookEventType>([
  "payment.succeeded",
  "payment.failed",
  "payment.closed",
  "refund.succeeded",
  "refund.failed",
  "subscription.active",
  "subscription.updated",
  "subscription.canceled",
]);

function parseSignatureHeader(header: string, provider: string): { timestamp: number; v1: string } {
  let timestampStr: string | undefined;
  let v1: string | undefined;
  for (const part of header.split(",")) {
    const [rawKey, rawVal] = part.trim().split("=", 2);
    if (rawKey === "t" && rawVal) timestampStr = rawVal;
    if (rawKey === "v1" && rawVal) v1 = rawVal;
  }
  const timestamp =
    timestampStr && /^\d+$/.test(timestampStr) ? Number.parseInt(timestampStr, 10) : Number.NaN;
  if (!Number.isSafeInteger(timestamp) || timestamp <= 0 || !v1) {
    throw new PaymentError({
      code: "signature_invalid",
      provider,
      message: `Malformed ${MOCK_WEBHOOK_SIGNATURE_HEADER} header.`,
    });
  }
  return { timestamp, v1 };
}

export class MockProvider implements PaymentProvider {
  readonly name: string;
  readonly capabilities: Readonly<ProviderCapabilities>;

  private readonly webhookSecret: string;
  private readonly webhookToleranceSeconds: number;
  private readonly now: () => number;

  private sequence = 0;
  private readonly ordersByOrderId = new Map<string, PaymentOrder>();
  private readonly orderIdByProviderId = new Map<string, string>();
  private readonly refundsById = new Map<string, RefundResult>();
  private readonly refundIdByProviderId = new Map<string, string>();
  private readonly subscriptionsById = new Map<string, Subscription>();
  private readonly queuedFailures = new Map<MockInterceptableMethod, PaymentErrorInit[]>();

  constructor(options: MockProviderOptions = {}) {
    this.name = options.name ?? "mock";
    this.webhookSecret = options.webhookSecret ?? DEFAULT_MOCK_WEBHOOK_SECRET;
    this.webhookToleranceSeconds = options.webhookToleranceSeconds ?? 300;
    this.now = options.now ?? (() => Date.now());
    this.capabilities = freezeCapabilities({
      ...DEFAULT_MOCK_CAPABILITIES,
      ...options.capabilities,
      checkoutModes: options.capabilities?.checkoutModes ?? DEFAULT_MOCK_CAPABILITIES.checkoutModes,
    });
  }

  /**
   * Queues a one-shot simulated `PaymentError` for the next call to `method`.
   */
  failNext(
    method: MockInterceptableMethod,
    codeOrInit: PaymentErrorCode | Omit<PaymentErrorInit, "provider">,
  ): void {
    const isWrite = WRITE_METHODS.has(method);
    const init: PaymentErrorInit =
      typeof codeOrInit === "string"
        ? {
            code: codeOrInit,
            provider: this.name,
            isWriteUnknown: codeOrInit === "network_error" && isWrite,
            message: `[${this.name}] Simulated ${codeOrInit} on ${method}.`,
          }
        : {
            ...codeOrInit,
            provider: this.name,
            isWriteUnknown:
              codeOrInit.isWriteUnknown ?? (codeOrInit.code === "network_error" && isWrite),
          };

    const queue = this.queuedFailures.get(method) ?? [];
    queue.push(init);
    this.queuedFailures.set(method, queue);
  }

  reset(): void {
    this.sequence = 0;
    this.ordersByOrderId.clear();
    this.orderIdByProviderId.clear();
    this.refundsById.clear();
    this.refundIdByProviderId.clear();
    this.subscriptionsById.clear();
    this.queuedFailures.clear();
  }

  private checkIntercept(method: MockInterceptableMethod): void {
    const queue = this.queuedFailures.get(method);
    const next = queue?.shift();
    if (next) {
      throw new PaymentError(next);
    }
  }

  private nextId(prefix: string): string {
    this.sequence += 1;
    return `${prefix}_${this.name}_${this.sequence}`;
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private findOrder(input: { orderId?: string; providerOrderId?: string }): PaymentOrder {
    const orderId = input.orderId?.trim();
    const providerOrderId = input.providerOrderId?.trim();
    const resolvedOrderId =
      orderId || (providerOrderId ? this.orderIdByProviderId.get(providerOrderId) : undefined);

    if (!orderId && !providerOrderId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Either orderId or providerOrderId must be provided.",
      });
    }

    const order = resolvedOrderId ? this.ordersByOrderId.get(resolvedOrderId) : undefined;
    if (!order) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Order "${orderId || providerOrderId}" was not found.`,
      });
    }
    return order;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    this.checkIntercept("createCheckout");

    const orderId = input.orderId?.trim();
    if (!orderId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "orderId is required.",
      });
    }

    const productId = input.productId?.trim() || undefined;
    const hasProductId = Boolean(productId);
    if (!hasProductId && !input.subject?.trim()) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subject is required when productId is not provided.",
      });
    }

    const paymentType = input.paymentType ?? "one_time";
    if (paymentType === "subscription") {
      assertCapability(this.name, this.capabilities.subscription, "subscription");
    } else {
      assertCapability(this.name, this.capabilities.oneTimePayment, "oneTimePayment");
    }

    const primaryMode = this.capabilities.checkoutModes[0];
    if (!primaryMode) {
      throw new PaymentError({
        code: "unsupported",
        provider: this.name,
        message: `Provider "${this.name}" exposes no supported checkoutModes.`,
      });
    }
    const mode = input.mode ?? primaryMode;
    assertCheckoutModeSupported(this.name, this.capabilities, mode);

    if (!input.money && !hasProductId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Either money or productId is required.",
      });
    }

    const money = input.money
      ? normalizeMoney(input.money, { provider: this.name })
      : { amount: 1000, currency: "USD" };

    if (this.ordersByOrderId.has(orderId)) {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Order "${orderId}" already exists.`,
      });
    }

    let expiresAt: string | undefined;
    if (input.expiresAt !== undefined) {
      const parsedExp =
        input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
      if (Number.isNaN(parsedExp.getTime())) {
        throw new PaymentError({
          code: "validation",
          provider: this.name,
          message: "Invalid expiresAt timestamp.",
        });
      }
      expiresAt = parsedExp.toISOString();
    }

    const providerOrderId = this.nextId("chk");

    let subscriptionId: string | undefined;
    if (paymentType === "subscription") {
      subscriptionId = this.nextId("sub");
      const interval = input.interval ?? "month";
      const periodStart = new Date(this.now());
      const periodEnd = new Date(this.now() + 30 * 24 * 60 * 60 * 1000);
      this.subscriptionsById.set(subscriptionId, {
        provider: this.name,
        subscriptionId,
        customerId: input.customerId?.trim() || `cus_${this.name}_default`,
        productId,
        orderId,
        status: "active",
        cancelAtPeriodEnd: false,
        currentPeriodStart: periodStart.toISOString(),
        currentPeriodEnd: periodEnd.toISOString(),
        interval,
        intervalCount: 1,
        metadata: { ...(input.metadata ?? {}) },
        raw: { mock: true, subscriptionId },
      });
    }

    const order: PaymentOrder = {
      provider: this.name,
      orderId,
      providerOrderId,
      status: "pending",
      money,
      refundedAmount: 0,
      customerId: input.customerId?.trim() || undefined,
      subscriptionId,
      metadata: { ...(input.metadata ?? {}) },
      raw: { mock: true, orderId, providerOrderId, paymentType },
    };

    this.ordersByOrderId.set(orderId, order);
    this.orderIdByProviderId.set(providerOrderId, orderId);

    const session: CheckoutSession = {
      provider: this.name,
      orderId,
      providerOrderId,
      mode,
      ...(mode === "redirect" || mode === "h5"
        ? { checkoutUrl: `https://checkout.mock.paykeel.test/pay/${providerOrderId}` }
        : {}),
      ...(mode === "qrcode" ? { qrCodeUrl: `weixin://wxpay/bizpayurl?pr=${providerOrderId}` } : {}),
      ...(mode === "jsapi"
        ? {
            clientParams: {
              prepayId: providerOrderId,
              nonceStr: `nonce_${providerOrderId}`,
            },
          }
        : {}),
      ...(expiresAt ? { expiresAt } : {}),
      raw: { mock: true, providerOrderId, mode },
    };

    return session;
  }

  async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
    this.checkIntercept("getOrder");
    const order = this.findOrder(input);
    return {
      ...order,
      money: { ...order.money },
      metadata: { ...order.metadata },
    };
  }

  async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
    this.checkIntercept("closeOrder");
    assertCapability(this.name, this.capabilities.closeOrder, "closeOrder");

    const order = this.findOrder(input);
    if (order.status === "closed") {
      return {
        provider: this.name,
        orderId: order.orderId,
        providerOrderId: order.providerOrderId,
        closed: true,
        raw: { mock: true, alreadyClosed: true },
      };
    }
    if (order.status !== "pending") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot close order "${order.orderId}" in status "${order.status}".`,
      });
    }

    order.status = "closed";
    return {
      provider: this.name,
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      closed: true,
      raw: { mock: true, status: "closed" },
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.checkIntercept("refund");
    assertCapability(this.name, this.capabilities.refund, "refund");

    const refundId = input.refundId?.trim();
    if (!refundId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Idempotent refundId is required.",
      });
    }

    const money = normalizeMoney(input.money, {
      provider: this.name,
      fieldName: "refund.money.amount",
    });

    const existing = this.refundsById.get(refundId);
    if (existing) {
      if (existing.money.amount !== money.amount || existing.money.currency !== money.currency) {
        throw new PaymentError({
          code: "conflict",
          provider: this.name,
          message: `Idempotent refundId "${refundId}" was already used with different money parameters.`,
        });
      }
      return { ...existing, money: { ...existing.money } };
    }

    const order = this.findOrder(input);
    if (order.status !== "succeeded" && order.status !== "partially_refunded") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Order "${order.orderId}" in status "${order.status}" cannot be refunded.`,
      });
    }
    if (order.money.currency !== money.currency) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: `Refund currency "${money.currency}" does not match order currency "${order.money.currency}".`,
      });
    }

    const alreadyRefunded = order.refundedAmount ?? 0;
    const remaining = order.money.amount - alreadyRefunded;
    if (money.amount > remaining) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: `Refund amount (${money.amount}) exceeds remaining refundable amount (${remaining}).`,
      });
    }

    order.refundedAmount = alreadyRefunded + money.amount;
    order.status = order.refundedAmount === order.money.amount ? "refunded" : "partially_refunded";

    const providerRefundId = this.nextId("re");
    const result: RefundResult = {
      provider: this.name,
      refundId,
      providerRefundId,
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      status: "succeeded",
      money,
      raw: { mock: true, refundId },
    };

    this.refundsById.set(refundId, result);
    this.refundIdByProviderId.set(providerRefundId, refundId);
    return { ...result, money: { ...result.money } };
  }

  async getRefund(input: GetRefundInput): Promise<RefundResult> {
    this.checkIntercept("getRefund");
    assertCapability(this.name, this.capabilities.refund, "refund");

    const refundId = input.refundId?.trim();
    const providerRefundId = input.providerRefundId?.trim();
    if (!refundId && !providerRefundId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Either refundId or providerRefundId must be provided.",
      });
    }

    const resolvedRefundId =
      refundId || (providerRefundId ? this.refundIdByProviderId.get(providerRefundId) : undefined);

    const existing = resolvedRefundId ? this.refundsById.get(resolvedRefundId) : undefined;
    if (!existing) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Refund "${refundId || providerRefundId}" was not found.`,
      });
    }
    return { ...existing, money: { ...existing.money } };
  }

  async getSubscription(input: GetSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("getSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");

    const subId = input.subscriptionId?.trim();
    const sub = subId ? this.subscriptionsById.get(subId) : undefined;
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${input.subscriptionId}" was not found.`,
      });
    }
    return { ...sub, metadata: { ...sub.metadata } };
  }

  async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("cancelSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");

    const subId = input.subscriptionId?.trim();
    const sub = subId ? this.subscriptionsById.get(subId) : undefined;
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${input.subscriptionId}" was not found.`,
      });
    }

    if (input.cancelAtPeriodEnd) {
      if (sub.status !== "canceled") {
        sub.cancelAtPeriodEnd = true;
      }
    } else {
      sub.status = "canceled";
      sub.cancelAtPeriodEnd = false;
    }

    return { ...sub, metadata: { ...sub.metadata } };
  }

  async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
    this.checkIntercept("createPortalSession");
    assertCapability(this.name, this.capabilities.customerPortal, "customerPortal");

    const customerId = input.customerId?.trim();
    if (!customerId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "customerId is required for createPortalSession.",
      });
    }

    const trimmedReturn = input.returnUrl?.trim();
    const returnQuery = trimmedReturn ? `?return_url=${encodeURIComponent(trimmedReturn)}` : "";

    return {
      provider: this.name,
      url: `https://portal.mock.paykeel.test/session/${encodeURIComponent(customerId)}${returnQuery}`,
      raw: { mock: true, customerId },
    };
  }

  async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
    this.checkIntercept("verifyAndParseWebhook");
    const { headers, rawBytes, rawText } = await extractRawWebhook(input, this.name);

    const sigHeader = headers.get(MOCK_WEBHOOK_SIGNATURE_HEADER);
    if (!sigHeader) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: this.name,
        message: `Missing ${MOCK_WEBHOOK_SIGNATURE_HEADER} webhook signature header.`,
      });
    }

    const { timestamp, v1 } = parseSignatureHeader(sigHeader, this.name);
    let expectedMac: Uint8Array;
    try {
      expectedMac = hexToBytes(v1, this.name);
    } catch (cause) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: this.name,
        message: `Malformed ${MOCK_WEBHOOK_SIGNATURE_HEADER} v1 signature hex.`,
        cause,
      });
    }
    const signedPayload = concatBytes(utf8ToBytes(`${timestamp}.`), rawBytes);

    const valid = await hmacSha256Verify(this.webhookSecret, signedPayload, expectedMac, this.name);
    if (!valid) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: this.name,
        message: "Webhook HMAC-SHA256 signature verification failed.",
      });
    }

    if (this.webhookToleranceSeconds > 0) {
      const nowSeconds = Math.floor(this.now() / 1000);
      if (Math.abs(nowSeconds - timestamp) > this.webhookToleranceSeconds) {
        throw new PaymentError({
          code: "signature_invalid",
          provider: this.name,
          message: `Webhook timestamp ${timestamp} is outside the ${this.webhookToleranceSeconds}s replay tolerance window.`,
        });
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (cause) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Webhook body is not valid JSON.",
        cause,
      });
    }

    if (
      !parsed ||
      typeof parsed !== "object" ||
      typeof (parsed as NormalizedWebhookEvent).eventId !== "string" ||
      typeof (parsed as NormalizedWebhookEvent).type !== "string"
    ) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Webhook JSON payload is missing required eventId or type fields.",
      });
    }

    const evt = parsed as NormalizedWebhookEvent;
    if (!VALID_WEBHOOK_TYPES.has(evt.type)) {
      throw new PaymentError({
        code: "unsupported",
        provider: this.name,
        message: `Unsupported webhook event type "${String(evt.type)}".`,
      });
    }

    return {
      ...evt,
      provider: evt.provider ?? this.name,
      occurredAt: evt.occurredAt ?? new Date(timestamp * 1000).toISOString(),
      metadata: evt.metadata ?? {},
      raw: parsed,
    };
  }

  /**
   * Test helper: transitions a pending mock order to `"succeeded"` and returns
   * a normalized `payment.succeeded` event ready for webhook dispatch.
   */
  completeOrder(orderId: string): NormalizedWebhookEvent {
    const order = this.findOrder({ orderId });
    if (order.status !== "pending") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot complete order "${orderId}" from status "${order.status}".`,
      });
    }
    const occurredAt = this.isoNow();
    order.status = "succeeded";
    order.paidAt = occurredAt;

    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type: "payment.succeeded",
      occurredAt,
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      subscriptionId: order.subscriptionId,
      customerId: order.customerId,
      amount: order.money.amount,
      currency: order.money.currency,
      metadata: { ...order.metadata },
      raw: { mock: true, orderId: order.orderId },
    };
  }

  /**
   * Convenience test helper: builds a signed Web Standard `Request` using this instance's
   * configured `webhookSecret` and clock.
   */
  async createSignedWebhookRequest(
    event: Partial<NormalizedWebhookEvent> & { type: WebhookEventType },
  ): Promise<Request> {
    const timestampSeconds = Math.floor(this.now() / 1000);
    const fullEvent: NormalizedWebhookEvent = {
      eventId: event.eventId ?? this.nextId("evt"),
      provider: event.provider ?? this.name,
      type: event.type,
      occurredAt: event.occurredAt ?? new Date(timestampSeconds * 1000).toISOString(),
      ...(event.orderId !== undefined ? { orderId: event.orderId } : {}),
      ...(event.providerOrderId !== undefined ? { providerOrderId: event.providerOrderId } : {}),
      ...(event.refundId !== undefined ? { refundId: event.refundId } : {}),
      ...(event.providerRefundId !== undefined ? { providerRefundId: event.providerRefundId } : {}),
      ...(event.subscriptionId !== undefined ? { subscriptionId: event.subscriptionId } : {}),
      ...(event.customerId !== undefined ? { customerId: event.customerId } : {}),
      ...(event.cancelAtPeriodEnd !== undefined
        ? { cancelAtPeriodEnd: event.cancelAtPeriodEnd }
        : {}),
      ...(event.currentPeriodEnd !== undefined ? { currentPeriodEnd: event.currentPeriodEnd } : {}),
      ...(event.amount !== undefined ? { amount: event.amount } : {}),
      ...(event.currency !== undefined ? { currency: event.currency } : {}),
      metadata: event.metadata ?? {},
      raw: event.raw ?? { mock: true },
    };

    return createMockWebhookRequest({
      event: fullEvent,
      secret: this.webhookSecret,
      timestampSeconds,
    });
  }
}
