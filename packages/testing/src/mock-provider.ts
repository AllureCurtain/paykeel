import {
  assertCapability,
  assertCheckoutModeSupported,
  type CancelSubscriptionInput,
  type CheckoutMode,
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
  type PaymentIntentType,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type ProrationBehavior,
  type ProviderCapabilities,
  type RefundInput,
  type RefundResult,
  type ResumeSubscriptionInput,
  type Subscription,
  type UpdateSubscriptionInput,
  type WebhookEventType,
  type WebhookInput,
} from "@paykeel/core";
import {
  attachProviderMaxWebhookBodyBytes,
  concatBytes,
  getProviderOptionsEntry,
  hexToBytes,
  hmacSha256Verify,
  isRecord,
  normalizeMetadata,
  normalizeSecretList,
  stripTrailingSlashes,
  trimString,
  utf8ToBytes,
  validateBillingInterval,
  validateIdempotencyKey,
  validateMaxBodyBytes,
  validatePaymentType,
  validateQuantity,
  validateWebhookToleranceSeconds,
} from "@paykeel/core/internal";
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
  | "resumeSubscription"
  | "updateSubscription"
  | "createPortalSession"
  | "verifyAndParseWebhook";

export interface MockCheckoutRecord {
  orderId: string;
  subject: string;
  paymentType: PaymentIntentType;
  mode: CheckoutMode;
  quantity: number;
  productId?: string;
  successUrl?: string;
  cancelUrl?: string;
  notifyUrl?: string;
  createdAt: string;
}

export interface MockProviderOptions {
  name?: string;
  /**
   * Webhook signing secret, or a non-empty list of secrets (`[currentSecret, previousSecret]`)
   * for testing zero-downtime secret rotation.
   */
  webhookSecret?: string | readonly string[];
  /** Maximum allowed clock skew in seconds for webhook replay protection. Defaults to 300s (5m). */
  webhookToleranceSeconds?: number;
  /** Maximum allowed raw webhook payload size in bytes (`0` disables limit). Defaults to `1048576` (1 MiB). */
  maxWebhookBodyBytes?: number;
  /** Custom clock returning Unix epoch milliseconds (useful for deterministic replay tests). */
  now?: () => number;
  /**
   * Optional base URL (e.g. `"http://localhost:3000/api/dev/paykeel"` or `"/api/dev/paykeel"`)
   * for local visual mock checkout pages. When set, `createCheckout()` points `checkoutUrl`
   * (redirect/h5) and `qrCodeUrl` (qrcode) to `${checkoutBaseUrl}/checkout/${encodeURIComponent(orderId)}`.
   */
  checkoutBaseUrl?: string;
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
  "resumeSubscription",
  "updateSubscription",
]);

const VALID_PRORATION_BEHAVIORS = new Set<ProrationBehavior>([
  "create_prorations",
  "always_invoice",
  "none",
]);

function normalizeCheckoutBaseUrl(raw: string, provider: string): string {
  const trimmed = trimString(raw);
  if (!trimmed) {
    throw new PaymentError({
      code: "validation",
      provider,
      message:
        "MockProvider checkoutBaseUrl must be a non-empty http(s) URL or root-relative path.",
    });
  }
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch (cause) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `Invalid MockProvider checkoutBaseUrl "${trimmed}".`,
        cause,
      });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new PaymentError({
        code: "validation",
        provider,
        message:
          "MockProvider checkoutBaseUrl must use http://, https://, or a root-relative / path.",
      });
    }
    return stripTrailingSlashes(trimmed);
  }
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    return stripTrailingSlashes(trimmed);
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: "MockProvider checkoutBaseUrl must start with http://, https://, or a single '/'.",
  });
}

const VALID_WEBHOOK_TYPES = new Set<WebhookEventType>([
  "payment.succeeded",
  "payment.failed",
  "payment.closed",
  "refund.succeeded",
  "refund.failed",
  "dispute.created",
  "dispute.closed",
  "fraud.warning",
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

  private readonly webhookSecrets: readonly string[];
  private readonly webhookToleranceSeconds: number;
  private readonly maxWebhookBodyBytes: number;
  private readonly now: () => number;
  private readonly checkoutBaseUrl?: string;

  private sequence = 0;
  private requestSequence = 0;
  private readonly ordersByOrderId = new Map<string, PaymentOrder>();
  private readonly orderIdByProviderId = new Map<string, string>();
  private readonly checkoutRecordsByOrderId = new Map<string, MockCheckoutRecord>();
  private readonly refundsById = new Map<string, RefundResult>();
  private readonly refundIdByProviderId = new Map<string, string>();
  private readonly subscriptionsById = new Map<string, Subscription>();
  private readonly queuedFailures = new Map<MockInterceptableMethod, PaymentErrorInit[]>();

  constructor(options: MockProviderOptions = {}) {
    if (options.name !== undefined) {
      const trimmedName = trimString(options.name);
      if (!trimmedName) {
        throw new PaymentError({
          code: "validation",
          provider: "mock",
          message: "MockProvider name must be a non-empty string when provided.",
        });
      }
      this.name = trimmedName;
    } else {
      this.name = "mock";
    }

    if (options.webhookSecret !== undefined) {
      this.webhookSecrets = normalizeSecretList(
        options.webhookSecret,
        "MockProvider webhookSecret",
        this.name,
      );
    } else {
      this.webhookSecrets = Object.freeze([DEFAULT_MOCK_WEBHOOK_SECRET]);
    }

    this.webhookToleranceSeconds = validateWebhookToleranceSeconds(
      options.webhookToleranceSeconds,
      this.name,
      300,
    );
    this.maxWebhookBodyBytes = validateMaxBodyBytes(options.maxWebhookBodyBytes, this.name);
    this.now = options.now ?? (() => Date.now());
    if (options.checkoutBaseUrl !== undefined) {
      this.checkoutBaseUrl = normalizeCheckoutBaseUrl(options.checkoutBaseUrl, this.name);
    }
    this.capabilities = freezeCapabilities({
      ...DEFAULT_MOCK_CAPABILITIES,
      ...options.capabilities,
      checkoutModes: options.capabilities?.checkoutModes ?? DEFAULT_MOCK_CAPABILITIES.checkoutModes,
    });
    attachProviderMaxWebhookBodyBytes(this, this.maxWebhookBodyBytes);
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
    this.requestSequence = 0;
    this.ordersByOrderId.clear();
    this.orderIdByProviderId.clear();
    this.checkoutRecordsByOrderId.clear();
    this.refundsById.clear();
    this.refundIdByProviderId.clear();
    this.subscriptionsById.clear();
    this.queuedFailures.clear();
  }

  /** Read-only snapshot of stored checkout metadata for an order. */
  getCheckoutRecord(orderId: string): MockCheckoutRecord | undefined {
    const trimmed = trimString(orderId);
    if (!trimmed) return undefined;
    const record = this.checkoutRecordsByOrderId.get(trimmed);
    return record ? { ...record } : undefined;
  }

  /** Read-only snapshot of all mock orders currently stored in memory. */
  listOrders(): readonly PaymentOrder[] {
    return Array.from(this.ordersByOrderId.values(), (order) => ({
      ...order,
      money: { ...order.money },
      metadata: { ...order.metadata },
    }));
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

  private nextRequestId(): string {
    this.requestSequence += 1;
    return `req_${this.name}_${this.requestSequence}`;
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }

  private findOrder(input: { orderId?: string; providerOrderId?: string }): PaymentOrder {
    const orderId = trimString(input.orderId);
    const providerOrderId = trimString(input.providerOrderId);
    const resolvedOrderId =
      orderId ?? (providerOrderId ? this.orderIdByProviderId.get(providerOrderId) : undefined);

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
        message: `Order "${orderId ?? providerOrderId}" was not found.`,
      });
    }
    return order;
  }

  async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
    this.checkIntercept("createCheckout");

    const orderId = trimString(input.orderId);
    if (!orderId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "orderId is required.",
      });
    }

    const productId = trimString(input.productId);
    const hasProductId = Boolean(productId);
    if (!hasProductId && !trimString(input.subject)) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subject is required when productId is not provided.",
      });
    }

    validateQuantity(input.quantity, this.name);
    validateIdempotencyKey(input.idempotencyKey, this.name);
    if (input.providerOptions !== undefined) {
      if (
        this.name === "stripe" ||
        this.name === "creem" ||
        this.name === "alipay" ||
        this.name === "wechat"
      ) {
        getProviderOptionsEntry(input.providerOptions, this.name, this.name);
      } else {
        if (!isRecord(input.providerOptions)) {
          throw new PaymentError({
            code: "validation",
            provider: this.name,
            message: "providerOptions must be a plain object keyed by provider name.",
          });
        }
        const allowedKeys = ["stripe", "creem", "alipay", "wechat"];
        for (const [key, value] of Object.entries(input.providerOptions)) {
          if (!allowedKeys.includes(key)) {
            throw new PaymentError({
              code: "validation",
              provider: this.name,
              message: `Unknown providerOptions key "${key}". Expected one of: ${allowedKeys.join(", ")}.`,
            });
          }
          if (value !== undefined && !isRecord(value)) {
            throw new PaymentError({
              code: "validation",
              provider: this.name,
              message: `providerOptions.${key} must be a plain object.`,
            });
          }
        }
      }
    }

    const paymentType = validatePaymentType(input.paymentType, this.name);
    const validatedInterval = validateBillingInterval(input.interval, this.name);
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
    const customerId = trimString(input.customerId);
    const validatedMetadata = normalizeMetadata(input.metadata, this.name) ?? {};

    let subscriptionId: string | undefined;
    if (paymentType === "subscription") {
      subscriptionId = this.nextId("sub");
      const interval = validatedInterval ?? "month";
      const intervalDays =
        interval === "day" ? 1 : interval === "week" ? 7 : interval === "year" ? 365 : 30;
      const periodStart = new Date(this.now());
      const periodEnd = new Date(this.now() + intervalDays * 24 * 60 * 60 * 1000);
      this.subscriptionsById.set(subscriptionId, {
        provider: this.name,
        subscriptionId,
        customerId: customerId ?? `cus_${this.name}_default`,
        productId,
        orderId,
        status: "active",
        cancelAtPeriodEnd: false,
        currentPeriodStart: periodStart.toISOString(),
        currentPeriodEnd: periodEnd.toISOString(),
        interval,
        intervalCount: 1,
        metadata: { ...validatedMetadata },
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
      customerId,
      subscriptionId,
      metadata: { ...validatedMetadata },
      raw: { mock: true, orderId, providerOrderId, paymentType },
    };

    this.ordersByOrderId.set(orderId, order);
    this.orderIdByProviderId.set(providerOrderId, orderId);
    const subject = trimString(input.subject) ?? productId ?? orderId;
    const successUrl = trimString(input.successUrl);
    const cancelUrl = trimString(input.cancelUrl);
    const notifyUrl = trimString(input.notifyUrl);
    this.checkoutRecordsByOrderId.set(orderId, {
      orderId,
      subject,
      paymentType,
      mode,
      quantity: input.quantity ?? 1,
      ...(productId ? { productId } : {}),
      ...(successUrl ? { successUrl } : {}),
      ...(cancelUrl ? { cancelUrl } : {}),
      ...(notifyUrl ? { notifyUrl } : {}),
      createdAt: this.isoNow(),
    });

    const localCheckoutUrl =
      this.checkoutBaseUrl !== undefined
        ? `${this.checkoutBaseUrl}/checkout/${encodeURIComponent(orderId)}`
        : undefined;

    const session: CheckoutSession = {
      provider: this.name,
      orderId,
      providerOrderId,
      mode,
      ...(mode === "redirect" || mode === "h5"
        ? {
            checkoutUrl:
              localCheckoutUrl ?? `https://checkout.mock.paykeel.test/pay/${providerOrderId}`,
          }
        : {}),
      ...(mode === "qrcode"
        ? { qrCodeUrl: localCheckoutUrl ?? `weixin://wxpay/bizpayurl?pr=${providerOrderId}` }
        : {}),
      ...(mode === "jsapi"
        ? {
            clientParams: {
              prepayId: providerOrderId,
              nonceStr: `nonce_${providerOrderId}`,
            },
          }
        : {}),
      ...(expiresAt ? { expiresAt } : {}),
      requestId: this.nextRequestId(),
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
      requestId: this.nextRequestId(),
    };
  }

  async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
    this.checkIntercept("closeOrder");
    assertCapability(this.name, this.capabilities.closeOrder, "closeOrder");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const order = this.findOrder(input);
    if (order.status === "closed") {
      return {
        provider: this.name,
        orderId: order.orderId,
        providerOrderId: order.providerOrderId,
        closed: true,
        requestId: this.nextRequestId(),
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
      requestId: this.nextRequestId(),
      raw: { mock: true, status: "closed" },
    };
  }

  async refund(input: RefundInput): Promise<RefundResult> {
    this.checkIntercept("refund");
    assertCapability(this.name, this.capabilities.refund, "refund");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const refundId = trimString(input.refundId);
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
    normalizeMetadata(input.metadata, this.name);

    const existing = this.refundsById.get(refundId);
    if (existing) {
      if (existing.money.amount !== money.amount || existing.money.currency !== money.currency) {
        throw new PaymentError({
          code: "conflict",
          provider: this.name,
          message: `Idempotent refundId "${refundId}" was already used with different money parameters.`,
        });
      }
      return { ...existing, money: { ...existing.money }, requestId: this.nextRequestId() };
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
    return { ...result, money: { ...result.money }, requestId: this.nextRequestId() };
  }

  async getRefund(input: GetRefundInput): Promise<RefundResult> {
    this.checkIntercept("getRefund");
    assertCapability(this.name, this.capabilities.refund, "refund");

    const refundId = trimString(input.refundId);
    const providerRefundId = trimString(input.providerRefundId);
    if (!refundId && !providerRefundId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "Either refundId or providerRefundId must be provided.",
      });
    }

    const resolvedRefundId =
      refundId ?? (providerRefundId ? this.refundIdByProviderId.get(providerRefundId) : undefined);

    const existing = resolvedRefundId ? this.refundsById.get(resolvedRefundId) : undefined;
    if (!existing) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Refund "${refundId ?? providerRefundId}" was not found.`,
      });
    }
    return { ...existing, money: { ...existing.money }, requestId: this.nextRequestId() };
  }

  async getSubscription(input: GetSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("getSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");

    const subId = trimString(input.subscriptionId);
    if (!subId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subscriptionId is required for getSubscription.",
      });
    }
    const sub = this.subscriptionsById.get(subId);
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${subId}" was not found.`,
      });
    }
    return { ...sub, metadata: { ...sub.metadata }, requestId: this.nextRequestId() };
  }

  async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("cancelSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const subId = trimString(input.subscriptionId);
    if (!subId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subscriptionId is required for cancelSubscription.",
      });
    }
    const sub = this.subscriptionsById.get(subId);
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${subId}" was not found.`,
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

    return { ...sub, metadata: { ...sub.metadata }, requestId: this.nextRequestId() };
  }

  async resumeSubscription(input: ResumeSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("resumeSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const subId = trimString(input.subscriptionId);
    if (!subId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subscriptionId is required for resumeSubscription.",
      });
    }
    const sub = this.subscriptionsById.get(subId);
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${subId}" was not found.`,
      });
    }
    if (sub.status === "canceled") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot resume canceled subscription "${subId}".`,
      });
    }

    sub.cancelAtPeriodEnd = false;
    if (sub.status === "paused") {
      sub.status = "active";
    }
    return { ...sub, metadata: { ...sub.metadata }, requestId: this.nextRequestId() };
  }

  async updateSubscription(input: UpdateSubscriptionInput): Promise<Subscription> {
    this.checkIntercept("updateSubscription");
    assertCapability(this.name, this.capabilities.subscription, "subscription");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const subId = trimString(input.subscriptionId);
    if (!subId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subscriptionId is required for updateSubscription.",
      });
    }

    let productId: string | undefined;
    if (input.productId !== undefined) {
      productId = trimString(input.productId);
      if (!productId) {
        throw new PaymentError({
          code: "validation",
          provider: this.name,
          message: "productId must be a non-empty string when provided for updateSubscription.",
        });
      }
    }

    validateQuantity(input.quantity, this.name);

    if (
      input.prorationBehavior !== undefined &&
      !VALID_PRORATION_BEHAVIORS.has(input.prorationBehavior)
    ) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: `Invalid prorationBehavior "${String(input.prorationBehavior)}". Expected one of: create_prorations, always_invoice, none.`,
      });
    }

    const normalizedMetadata = normalizeMetadata(input.metadata, this.name);
    if (
      productId === undefined &&
      input.quantity === undefined &&
      normalizedMetadata === undefined
    ) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message:
          "At least one of productId, quantity, or metadata must be provided for updateSubscription.",
      });
    }

    const sub = this.subscriptionsById.get(subId);
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${subId}" was not found.`,
      });
    }
    if (sub.status === "canceled") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot update canceled subscription "${subId}".`,
      });
    }

    if (productId !== undefined) {
      sub.productId = productId;
    }
    if (normalizedMetadata !== undefined) {
      sub.metadata = { ...sub.metadata, ...normalizedMetadata };
    }
    const existingRaw = isRecord(sub.raw) ? sub.raw : {};
    sub.raw = {
      ...existingRaw,
      ...(input.quantity !== undefined ? { quantity: input.quantity } : {}),
      ...(input.prorationBehavior !== undefined
        ? { prorationBehavior: input.prorationBehavior }
        : {}),
      ...(input.subscriptionItemId !== undefined
        ? { subscriptionItemId: trimString(input.subscriptionItemId) }
        : {}),
    };

    return { ...sub, metadata: { ...sub.metadata }, requestId: this.nextRequestId() };
  }

  async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
    this.checkIntercept("createPortalSession");
    assertCapability(this.name, this.capabilities.customerPortal, "customerPortal");
    validateIdempotencyKey(input.idempotencyKey, this.name);

    const customerId = trimString(input.customerId);
    if (!customerId) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "customerId is required for createPortalSession.",
      });
    }

    const trimmedReturn = trimString(input.returnUrl);
    const returnQuery = trimmedReturn ? `?return_url=${encodeURIComponent(trimmedReturn)}` : "";

    return {
      provider: this.name,
      url: `https://portal.mock.paykeel.test/session/${encodeURIComponent(customerId)}${returnQuery}`,
      requestId: this.nextRequestId(),
      raw: { mock: true, customerId },
    };
  }

  async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
    this.checkIntercept("verifyAndParseWebhook");
    const { headers, rawBytes, rawText } = await extractRawWebhook(input, {
      provider: this.name,
      maxBodyBytes: this.maxWebhookBodyBytes,
    });

    const sigHeader = headers.get(MOCK_WEBHOOK_SIGNATURE_HEADER);
    if (!sigHeader) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: this.name,
        message: `Missing ${MOCK_WEBHOOK_SIGNATURE_HEADER} webhook signature header.`,
      });
    }

    const { timestamp, v1 } = parseSignatureHeader(sigHeader, this.name);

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

    let valid = false;
    for (const secret of this.webhookSecrets) {
      if (await hmacSha256Verify(secret, signedPayload, expectedMac, this.name)) {
        valid = true;
        break;
      }
    }
    if (!valid) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: this.name,
        message: "Webhook HMAC-SHA256 signature verification failed.",
      });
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
      !(parsed as NormalizedWebhookEvent).eventId.trim() ||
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
   * Test helper: transitions a pending mock order to `"failed"` and returns
   * a normalized `payment.failed` event ready for webhook dispatch.
   */
  failOrder(orderId: string, overrides?: Partial<NormalizedWebhookEvent>): NormalizedWebhookEvent {
    const order = this.findOrder({ orderId });
    if (order.status !== "pending") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot fail order "${orderId}" from status "${order.status}".`,
      });
    }
    const occurredAt = this.isoNow();
    order.status = "failed";

    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type: "payment.failed",
      occurredAt,
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      subscriptionId: order.subscriptionId,
      customerId: order.customerId,
      amount: order.money.amount,
      currency: order.money.currency,
      metadata: { ...order.metadata },
      raw: { mock: true, orderId: order.orderId, failed: true },
      ...overrides,
    };
  }

  /**
   * Test helper: transitions a pending (or already closed) mock order to `"closed"`
   * and returns a normalized `payment.closed` event ready for webhook dispatch.
   */
  createCloseOrderEvent(orderId: string): NormalizedWebhookEvent {
    const order = this.findOrder({ orderId });
    if (order.status !== "pending" && order.status !== "closed") {
      throw new PaymentError({
        code: "conflict",
        provider: this.name,
        message: `Cannot emit closed event for order "${orderId}" in status "${order.status}".`,
      });
    }
    const occurredAt = this.isoNow();
    order.status = "closed";

    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type: "payment.closed",
      occurredAt,
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      subscriptionId: order.subscriptionId,
      customerId: order.customerId,
      amount: order.money.amount,
      currency: order.money.currency,
      metadata: { ...order.metadata },
      raw: { mock: true, orderId: order.orderId, closed: true },
    };
  }

  /**
   * Test helper: creates a normalized `refund.succeeded` or `refund.failed` event
   * for an existing mock refund created via `refund()`.
   */
  createRefundEvent(
    refundId: string,
    status: "succeeded" | "failed" = "succeeded",
  ): NormalizedWebhookEvent {
    const trimmed = trimString(refundId);
    if (!trimmed) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "refundId is required for createRefundEvent.",
      });
    }
    const refund = this.refundsById.get(trimmed);
    if (!refund) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Refund "${trimmed}" was not found.`,
      });
    }
    const order = refund.orderId ? this.ordersByOrderId.get(refund.orderId) : undefined;
    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type: status === "failed" ? "refund.failed" : "refund.succeeded",
      occurredAt: this.isoNow(),
      orderId: refund.orderId,
      providerOrderId: refund.providerOrderId,
      refundId: refund.refundId,
      providerRefundId: refund.providerRefundId,
      customerId: order?.customerId,
      amount: refund.money.amount,
      currency: refund.money.currency,
      metadata: order ? { ...order.metadata } : {},
      raw: { mock: true, refundId: refund.refundId, status },
    };
  }

  /**
   * Test helper: creates a normalized `subscription.active`, `subscription.updated`, or
   * `subscription.canceled` event for an existing mock subscription.
   */
  createSubscriptionEvent(
    subscriptionId: string,
    type?: "subscription.active" | "subscription.updated" | "subscription.canceled",
  ): NormalizedWebhookEvent {
    const trimmed = trimString(subscriptionId);
    if (!trimmed) {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: "subscriptionId is required for createSubscriptionEvent.",
      });
    }
    const sub = this.subscriptionsById.get(trimmed);
    if (!sub) {
      throw new PaymentError({
        code: "not_found",
        provider: this.name,
        message: `Subscription "${trimmed}" was not found.`,
      });
    }

    const resolvedType =
      type ??
      (sub.status === "canceled"
        ? "subscription.canceled"
        : sub.cancelAtPeriodEnd
          ? "subscription.updated"
          : "subscription.active");

    if (resolvedType === "subscription.canceled") {
      sub.status = "canceled";
      sub.cancelAtPeriodEnd = false;
    }

    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type: resolvedType,
      occurredAt: this.isoNow(),
      orderId: sub.orderId,
      subscriptionId: sub.subscriptionId,
      customerId: sub.customerId,
      cancelAtPeriodEnd: sub.cancelAtPeriodEnd,
      currentPeriodEnd: sub.currentPeriodEnd,
      metadata: { ...sub.metadata },
      raw: { mock: true, subscriptionId: sub.subscriptionId, type: resolvedType },
    };
  }

  /**
   * Test helper: creates a normalized `dispute.created`, `dispute.closed`, or `fraud.warning`
   * risk event for an existing mock order.
   */
  createRiskEvent(
    orderId: string,
    type: "dispute.created" | "dispute.closed" | "fraud.warning",
  ): NormalizedWebhookEvent {
    if (type !== "dispute.created" && type !== "dispute.closed" && type !== "fraud.warning") {
      throw new PaymentError({
        code: "validation",
        provider: this.name,
        message: `Invalid risk event type "${String(type)}". Expected "dispute.created", "dispute.closed", or "fraud.warning".`,
      });
    }
    const order = this.findOrder({ orderId });
    return {
      eventId: this.nextId("evt"),
      provider: this.name,
      type,
      occurredAt: this.isoNow(),
      orderId: order.orderId,
      providerOrderId: order.providerOrderId,
      customerId: order.customerId,
      ...(type !== "fraud.warning"
        ? { amount: order.money.amount, currency: order.money.currency }
        : {}),
      metadata: { ...order.metadata },
      raw: { mock: true, orderId: order.orderId, type },
    };
  }

  /**
   * Convenience test helper: builds a signed Web Standard `Request` using this instance's
   * configured primary `webhookSecret` (or an explicit `options.secret` override for rotation tests)
   * and clock.
   */
  async createSignedWebhookRequest(
    event: Partial<NormalizedWebhookEvent> & { type: WebhookEventType },
    options?: { secret?: string; url?: string },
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
      secret: options?.secret ?? this.webhookSecrets[0]!,
      url: options?.url ?? `https://example.test/api/webhooks/pay/${encodeURIComponent(this.name)}`,
      timestampSeconds,
    });
  }
}
