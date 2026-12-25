import type { CheckoutMode, ProviderCapabilities } from "./capabilities.js";
import type { Money } from "./money.js";

export type PaymentIntentType = "one_time" | "subscription";

export type BillingInterval = "day" | "week" | "month" | "year";

/** Stripe-specific checkout escape-hatch options (whitelisted subset of `checkout.sessions.create` params). */
export interface StripeCheckoutOptions {
  /** Days of free trial for subscription checkouts (`subscription_data[trial_period_days]`). */
  trialDays?: number;
  /** Allow customer-entered promotion codes on Stripe Checkout. */
  allowPromotionCodes?: boolean;
  /** Enable Stripe Tax automatic calculation on the Checkout Session (`automatic_tax[enabled]`). */
  automaticTax?: boolean;
  /**
   * Enable automatic Stripe PDF invoice creation (`invoice_creation[enabled]`) for one-time
   * (`paymentType: "one_time"`) checkouts. Not supported on subscription checkouts (where Stripe
   * generates invoices natively).
   */
  invoiceCreation?: boolean;
  /** Checkout UI locale (e.g. `"auto"`, `"en"`, `"zh"`). */
  locale?: string;
  /** Overrides `StripeProviderConfig.integrationIdentifier` for this checkout. */
  integrationIdentifier?: string;
}

/** Creem-specific checkout escape-hatch options. */
export interface CreemCheckoutOptions {
  /** Optional Creem discount code applied to the checkout. */
  discountCode?: string;
}

/** Alipay-specific checkout escape-hatch options. */
export interface AlipayCheckoutOptions {
  /**
   * Redirect target for `mode: "redirect"`: `"page"` (`alipay.trade.page.pay`) or `"wap"`
   * (`alipay.trade.wap.pay`). Overrides `AlipayProviderConfig.redirectTarget`.
   */
  target?: "page" | "wap";
  /** Comma-separated Alipay `disable_pay_channels` value (e.g. `"credit_group,debit_card"`). */
  disablePayChannels?: string;
}

/** WeChat Pay H5 `h5_info` scene descriptor (`type`, `wap_url`, `wap_name`, etc.). */
export interface WechatH5Info {
  /** Scene type, e.g. `"Wap"`, `"iOS"`, `"Android"`. */
  type: string;
  /** Website URL (required for `type: "Wap"`). */
  wapUrl?: string;
  /** Website name (required for `type: "Wap"`). */
  wapName?: string;
  /** App name (for `iOS` / `Android`). */
  appName?: string;
  /** App URL (for `iOS` / `Android`). */
  appUrl?: string;
  /** Android package name. */
  packageName?: string;
}

/** WeChat Pay-specific checkout escape-hatch options. */
export interface WechatCheckoutOptions {
  /** Custom `h5_info` payload for H5 mode (defaults to `{ type: "Wap" }`). */
  h5Info?: WechatH5Info;
}

/**
 * Typed provider-specific escape hatch. Only options for the provider being called are accepted;
 * unknown keys or options targeting a different provider are rejected with `PaymentError("validation")`.
 */
export interface ProviderOptions {
  stripe?: StripeCheckoutOptions;
  creem?: CreemCheckoutOptions;
  alipay?: AlipayCheckoutOptions;
  wechat?: WechatCheckoutOptions;
}

export interface CreateCheckoutInput {
  /** Merchant-side unique order ID (used for downstream reconciliation & idempotency). */
  orderId: string;
  /**
   * Monetary amount in integer minor units (e.g. cents / fen) and 3-letter ISO currency.
   * Required for inline-priced checkouts (Alipay, WeChat Pay, and Stripe without `productId`).
   * Optional for catalog-driven checkouts (`productId` provided on Creem or Stripe).
   * When provided, integer minor-unit validation is always enforced.
   */
  money?: Money;
  /**
   * Product or order title displayed on the payment page.
   * Required unless `productId` is provided on a catalog-driven provider (Creem / Stripe).
   */
  subject?: string;
  /** Optional description for the line item or order. */
  description?: string;
  /** Payment type: defaults to `"one_time"`. */
  paymentType?: PaymentIntentType;
  /** Preferred checkout presentation mode; defaults to the provider's primary `checkoutModes[0]`. */
  mode?: CheckoutMode;
  /** Provider-specific product or price identifier (required by Creem; optional for Stripe). */
  productId?: string;
  /** Recurring interval when `paymentType === "subscription"`. */
  interval?: BillingInterval;
  /** Number of line items / seats / units (positive integer, defaults to `1`). */
  quantity?: number;
  /** Redirect URL after successful payment (required for Stripe redirect checkout; optional for others). */
  successUrl?: string;
  /** Redirect URL when customer cancels checkout. */
  cancelUrl?: string;
  /** Explicit asynchronous webhook notification URL (used by Alipay / WeChat Pay per-order notify_url). */
  notifyUrl?: string;
  /** Existing provider customer ID or buyer info. */
  customerId?: string;
  customerEmail?: string;
  /** Payer identifier required for JSAPI checkouts (e.g. WeChat OpenID). */
  payerOpenId?: string;
  /** Client IP required by certain H5 mobile flows (e.g. WeChat H5 `payer_client_ip`). */
  clientIp?: string;
  /** Optional expiration timestamp (ISO 8601 UTC string or Date). */
  expiresAt?: string | Date;
  /** Key-value string metadata echoed back in webhooks and order queries where supported. */
  metadata?: Record<string, string>;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
  /** Typed provider-specific escape-hatch options. */
  providerOptions?: ProviderOptions;
}

export interface CheckoutSession {
  provider: string;
  orderId: string;
  /**
   * Upstream checkout or order identifier when created synchronously (e.g. Stripe `cs_...`,
   * Creem `chk_...`, WeChat H5 `prepay_id`). Undefined for channels like Alipay / WeChat Pay QR
   * that only issue an upstream transaction ID (`trade_no` / `transaction_id`) after settlement.
   */
  providerOrderId?: string;
  mode: CheckoutMode;
  checkoutUrl?: string;
  qrCodeUrl?: string;
  clientParams?: Record<string, unknown>;
  expiresAt?: string;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

/**
 * Normalized order status.
 *
 * WeChat Pay note: WeChat's `trade_state === "REFUND"` (transferred to refund) is mapped to
 * `"refunded"` for compatibility, but WeChat sets `REFUND` for BOTH partial and full refunds and
 * its query API does not return cumulative refunded amounts. Do not assume a full refund from
 * `status === "refunded"` alone — reconcile via your local refund ledger, `getRefund()`, and
 * refund webhooks.
 */
export type OrderStatus =
  "pending" | "succeeded" | "failed" | "closed" | "refunded" | "partially_refunded";

export interface GetOrderInput {
  orderId?: string;
  providerOrderId?: string;
}

export interface PaymentOrder {
  provider: string;
  orderId: string;
  providerOrderId: string;
  status: OrderStatus;
  money: Money;
  /**
   * Cumulative refunded amount in integer minor units when exposed by the provider's order query
   * endpoint (e.g. Stripe, MockProvider). Undefined on channels whose order query API does not
   * report cumulative refund totals (e.g. Alipay, WeChat Pay — use `getRefund()` to reconcile
   * individual refunds). For WeChat Pay, `status === "refunded"` can mean a partial refund.
   */
  refundedAmount?: number;
  paidAt?: string;
  customerId?: string;
  subscriptionId?: string;
  metadata: Record<string, string>;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

export interface CloseOrderInput {
  orderId?: string;
  providerOrderId?: string;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export interface CloseOrderResult {
  provider: string;
  orderId?: string;
  providerOrderId?: string;
  closed: boolean;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

export type RefundStatus = "pending" | "succeeded" | "failed";

export interface RefundInput {
  /** Mandatory merchant-generated idempotent refund identifier. */
  refundId: string;
  orderId?: string;
  providerOrderId?: string;
  /** Amount to refund in integer minor units. */
  money: Money;
  /** Total original order amount (optional optimization for WeChat Pay APIv3 refund payloads). */
  totalOrderAmount?: number;
  reason?: string;
  notifyUrl?: string;
  metadata?: Record<string, string>;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export interface GetRefundInput {
  /** Merchant-generated idempotent refund identifier (Alipay `out_request_no`, WeChat `out_refund_no`). */
  refundId?: string;
  /** Upstream refund identifier (e.g. Stripe `re_...`). */
  providerRefundId?: string;
  /** Associated merchant order ID (required by Alipay when `providerOrderId` is omitted). */
  orderId?: string;
  /** Associated upstream order ID (e.g. Alipay `trade_no`). */
  providerOrderId?: string;
}

export interface RefundResult {
  provider: string;
  refundId: string;
  providerRefundId: string;
  orderId?: string;
  providerOrderId?: string;
  status: RefundStatus;
  money: Money;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

export type SubscriptionStatus =
  "active" | "trialing" | "past_due" | "paused" | "unpaid" | "canceled";

export interface GetSubscriptionInput {
  subscriptionId: string;
}

export interface CancelSubscriptionInput {
  subscriptionId: string;
  /**
   * When true, schedules cancellation at the end of the current billing period
   * (`status` remains `"active"` and `cancelAtPeriodEnd` becomes `true`).
   * Defaults to `false` (immediate cancellation where supported).
   */
  cancelAtPeriodEnd?: boolean;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export type ProrationBehavior = "create_prorations" | "always_invoice" | "none";

/**
 * Resumes a subscription scheduled for cancellation at period end (or paused where supported).
 */
export interface ResumeSubscriptionInput {
  subscriptionId: string;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export interface UpdateSubscriptionInput {
  subscriptionId: string;
  /** Target price/product ID for plan upgrade or downgrade. */
  productId?: string;
  /** Positive safe integer seat/unit count. */
  quantity?: number;
  /** Optional explicit item ID for multi-item subscriptions (e.g. Stripe `si_...` or Creem `item_...`). */
  subscriptionItemId?: string;
  /** Controls proration behavior when changing plan or quantity. */
  prorationBehavior?: ProrationBehavior;
  /** Key-value string metadata updates where supported. */
  metadata?: Record<string, string>;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export interface Subscription {
  provider: string;
  subscriptionId: string;
  customerId?: string;
  productId?: string;
  orderId?: string;
  status: SubscriptionStatus;
  /**
   * Explicitly separated from `status` so `"canceled"` strictly represents a terminal state.
   */
  cancelAtPeriodEnd: boolean;
  currentPeriodStart?: string;
  currentPeriodEnd?: string;
  interval?: BillingInterval;
  intervalCount?: number;
  metadata: Record<string, string>;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

export interface CreatePortalSessionInput {
  customerId: string;
  /** Return URL after exiting the portal (required by Stripe; ignored by Creem). */
  returnUrl?: string;
  /** Optional caller-provided idempotency key override (Stripe; max 255 UTF-8 bytes). */
  idempotencyKey?: string;
}

export interface PortalSession {
  provider: string;
  url: string;
  /** Upstream request ID when exposed by the provider response headers. */
  requestId?: string;
  raw: unknown;
}

export interface RawWebhookInput {
  headers: Headers | Record<string, string | readonly string[] | undefined>;
  rawBody: string | Uint8Array | ArrayBuffer;
}

export type WebhookInput = Request | RawWebhookInput;

export type WebhookEventType =
  | "payment.succeeded"
  | "payment.failed"
  | "payment.closed"
  | "refund.succeeded"
  | "refund.failed"
  | "dispute.created"
  | "dispute.closed"
  | "fraud.warning"
  | "subscription.active"
  | "subscription.updated"
  | "subscription.canceled";

export interface NormalizedWebhookEvent {
  /** Unique provider event ID for downstream idempotency deduplication. */
  eventId: string;
  provider: string;
  type: WebhookEventType;
  /** ISO 8601 UTC timestamp when the event occurred. */
  occurredAt: string;
  orderId?: string;
  providerOrderId?: string;
  refundId?: string;
  providerRefundId?: string;
  subscriptionId?: string;
  customerId?: string;
  /** Present on subscription lifecycle events; decoupled from terminal `"subscription.canceled"`. */
  cancelAtPeriodEnd?: boolean;
  currentPeriodEnd?: string;
  /** Integer minor currency units when event carries a monetary settlement or refund amount. */
  amount?: number;
  /** Uppercase 3-letter ISO 4217 currency code when `amount` is present. */
  currency?: string;
  metadata: Record<string, string>;
  raw: unknown;
}

export interface PaymentProvider {
  readonly name: string;
  readonly capabilities: Readonly<ProviderCapabilities>;

  createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession>;
  getOrder(input: GetOrderInput): Promise<PaymentOrder>;
  closeOrder(input: CloseOrderInput): Promise<CloseOrderResult>;
  refund(input: RefundInput): Promise<RefundResult>;
  getRefund(input: GetRefundInput): Promise<RefundResult>;

  getSubscription(input: GetSubscriptionInput): Promise<Subscription>;
  cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription>;
  resumeSubscription(input: ResumeSubscriptionInput): Promise<Subscription>;
  updateSubscription(input: UpdateSubscriptionInput): Promise<Subscription>;
  createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession>;

  verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent>;
}
