import type { CheckoutMode, ProviderCapabilities } from "./capabilities.js";
import type { Money } from "./money.js";

export type PaymentIntentType = "one_time" | "subscription";

export type BillingInterval = "day" | "week" | "month" | "year";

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
}

export interface CheckoutSession {
  provider: string;
  orderId: string;
  /**
   * Upstream checkout or order identifier when created synchronously (e.g. Stripe `cs_...`,
   * Creem `chk_...`). Undefined for channels like Alipay / WeChat Pay that only issue an
   * upstream transaction ID (`trade_no` / `transaction_id`) after payment settlement.
   */
  providerOrderId?: string;
  mode: CheckoutMode;
  checkoutUrl?: string;
  qrCodeUrl?: string;
  clientParams?: Record<string, unknown>;
  expiresAt?: string;
  raw: unknown;
}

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
   * individual refunds).
   */
  refundedAmount?: number;
  paidAt?: string;
  customerId?: string;
  subscriptionId?: string;
  metadata: Record<string, string>;
  raw: unknown;
}

export interface CloseOrderInput {
  orderId?: string;
  providerOrderId?: string;
}

export interface CloseOrderResult {
  provider: string;
  orderId?: string;
  providerOrderId?: string;
  closed: boolean;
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
  raw: unknown;
}

export interface CreatePortalSessionInput {
  customerId: string;
  /** Return URL after exiting the portal (required by Stripe; ignored by Creem). */
  returnUrl?: string;
}

export interface PortalSession {
  provider: string;
  url: string;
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
  createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession>;

  verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent>;
}
