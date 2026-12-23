import {
  type BillingInterval,
  type OrderStatus,
  PaymentError,
  type RefundStatus,
  type Subscription,
  type SubscriptionStatus,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  isRecord,
  type JsonRecord,
  stringOrId,
  toStringRecord,
  unixSecondsToIso,
  validateRuntimeMode,
} from "@paykeel/core/internal";

export const STRIPE_PROVIDER_NAME = "stripe";

export type StripeMode = "test" | "live";

export function detectStripeModeFromApiKey(apiKey: string): StripeMode | undefined {
  if (apiKey.startsWith("sk_test_") || apiKey.startsWith("rk_test_")) return "test";
  if (apiKey.startsWith("sk_live_") || apiKey.startsWith("rk_live_")) return "live";
  return undefined;
}

export function resolveStripeMode(apiKey: string, mode?: StripeMode): StripeMode {
  const validatedMode = validateRuntimeMode(mode, STRIPE_PROVIDER_NAME);
  const keyMode = detectStripeModeFromApiKey(apiKey);
  if (validatedMode && keyMode && validatedMode !== keyMode) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: `Stripe API key prefix indicates "${keyMode}" mode, which conflicts with configured mode "${validatedMode}".`,
    });
  }
  const resolved = validatedMode ?? keyMode;
  if (!resolved) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message:
        'Unrecognized Stripe apiKey prefix (expected "sk_test_", "rk_test_", "sk_live_", or "rk_live_"). Pass mode: "test" or "live" explicitly.',
    });
  }
  return resolved;
}

export function assertStripeLivemode(
  expectedMode: StripeMode | undefined,
  payload: JsonRecord,
  context: string,
  requestId?: string,
): void {
  if (!expectedMode || typeof payload.livemode !== "boolean") return;
  const expectedLive = expectedMode === "live";
  if (payload.livemode !== expectedLive) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: `Stripe livemode mismatch in ${context}.`,
      requestId,
    });
  }
}

export function encodeStripeParams(
  params: Record<string, unknown>,
  prefix = "",
  out = new URLSearchParams(),
): URLSearchParams {
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    const fullKey = prefix ? `${prefix}[${key}]` : key;
    if (Array.isArray(value)) {
      value.forEach((item, index) => {
        if (item === undefined || item === null) return;
        const itemKey = `${fullKey}[${index}]`;
        if (isRecord(item)) {
          encodeStripeParams(item, itemKey, out);
        } else {
          out.append(itemKey, String(item));
        }
      });
    } else if (isRecord(value)) {
      encodeStripeParams(value, fullKey, out);
    } else {
      out.append(fullKey, String(value));
    }
  }
  return out;
}

export function mapStripeSubscriptionStatus(rawStatus: string | undefined): SubscriptionStatus {
  switch (rawStatus) {
    case "active":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
      return "past_due";
    case "paused":
      return "paused";
    case "unpaid":
    case "incomplete":
      return "unpaid";
    case "canceled":
    case "incomplete_expired":
      return "canceled";
    default:
      return "unpaid";
  }
}

export function mapStripeInterval(rawInterval: unknown): BillingInterval | undefined {
  if (
    rawInterval === "day" ||
    rawInterval === "week" ||
    rawInterval === "month" ||
    rawInterval === "year"
  ) {
    return rawInterval;
  }
  return undefined;
}

export function mapStripeRefundStatus(rawStatus: unknown): RefundStatus {
  if (rawStatus === "succeeded") return "succeeded";
  if (rawStatus === "failed" || rawStatus === "canceled") return "failed";
  return "pending";
}

export function mapStripeRefundReason(reason: string | undefined): string | undefined {
  if (!reason) return undefined;
  const allowed = new Set(["duplicate", "fraudulent", "requested_by_customer"]);
  return allowed.has(reason) ? reason : undefined;
}

export function parseStripeSignatureHeader(header: string): {
  timestamp: number;
  v1Signatures: string[];
} {
  let timestamp: number | undefined;
  const v1Signatures: string[] = [];

  for (const part of header.split(",")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (!val) continue;
    if (key === "t") {
      if (/^\d+$/.test(val)) {
        const parsed = Number.parseInt(val, 10);
        if (Number.isSafeInteger(parsed) && parsed > 0) {
          timestamp = parsed;
        }
      }
    } else if (key === "v1") {
      v1Signatures.push(val);
    }
  }

  if (timestamp === undefined || v1Signatures.length === 0) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: STRIPE_PROVIDER_NAME,
      message: "Malformed Stripe-Signature header: missing timestamp (t) or v1 signature.",
    });
  }

  return { timestamp, v1Signatures };
}

export interface StripeInvoicePaymentRefs {
  paymentIntentId?: string;
  chargeId?: string;
  expandedPaymentIntent?: JsonRecord;
  expandedCharge?: JsonRecord;
}

/**
 * Extracts the PaymentIntent / Charge associated with a Stripe Invoice across API versions.
 *
 * - `2025-03-31.basil` and newer: `invoice.payments.data[].payment.payment_intent` / `.charge`
 * - `2025-02-24.acacia` and older: `invoice.payment_intent` / `invoice.charge`
 */
export function extractStripeInvoicePaymentRefs(
  invoice: JsonRecord | undefined,
): StripeInvoicePaymentRefs {
  const refs: StripeInvoicePaymentRefs = {};
  if (!invoice) return refs;

  const payments =
    isRecord(invoice.payments) && Array.isArray(invoice.payments.data) ? invoice.payments.data : [];
  for (const entry of payments) {
    if (!isRecord(entry)) continue;
    const payment = isRecord(entry.payment) ? entry.payment : undefined;
    if (!payment) continue;

    if (!refs.paymentIntentId) {
      const piRaw = payment.payment_intent;
      const piId = stringOrId(piRaw);
      if (piId) {
        refs.paymentIntentId = piId;
        if (isRecord(piRaw)) refs.expandedPaymentIntent = piRaw;
      }
    }
    if (!refs.chargeId) {
      const chargeRaw = payment.charge;
      const chargeId = stringOrId(chargeRaw);
      if (chargeId) {
        refs.chargeId = chargeId;
        if (isRecord(chargeRaw)) refs.expandedCharge = chargeRaw;
      }
    }
    if (refs.paymentIntentId && refs.chargeId) break;
  }

  if (!refs.paymentIntentId) {
    const legacyPi = invoice.payment_intent;
    const piId = stringOrId(legacyPi);
    if (piId) {
      refs.paymentIntentId = piId;
      if (isRecord(legacyPi)) refs.expandedPaymentIntent = legacyPi;
    }
  }
  if (!refs.chargeId) {
    const legacyCharge = invoice.charge;
    const chargeId = stringOrId(legacyCharge);
    if (chargeId) {
      refs.chargeId = chargeId;
      if (isRecord(legacyCharge)) refs.expandedCharge = legacyCharge;
    }
  }
  return refs;
}

export function extractRefundedAmountFromInvoice(invoice: JsonRecord | undefined): number {
  if (!invoice) return 0;
  const refs = extractStripeInvoicePaymentRefs(invoice);
  const fromInvoice = asNumber(invoice.amount_refunded) ?? 0;
  const fromPi = extractRefundedAmountFromPaymentIntent(refs.expandedPaymentIntent);
  const fromCharge = refs.expandedCharge ? (asNumber(refs.expandedCharge.amount_refunded) ?? 0) : 0;
  return Math.max(fromInvoice, fromPi, fromCharge);
}

export function extractInvoiceSubscriptionId(invoice: JsonRecord | undefined): string | undefined {
  if (!invoice) return undefined;
  const parent = isRecord(invoice.parent) ? invoice.parent : undefined;
  const subscriptionDetails =
    parent && isRecord(parent.subscription_details) ? parent.subscription_details : undefined;
  return stringOrId(invoice.subscription) ?? stringOrId(subscriptionDetails?.subscription);
}

export function extractRefundedAmountFromPaymentIntent(pi: JsonRecord | undefined): number {
  if (!pi) return 0;
  const latestCharge = isRecord(pi.latest_charge) ? pi.latest_charge : undefined;
  return asNumber(latestCharge?.amount_refunded) ?? asNumber(pi.amount_refunded) ?? 0;
}

export function extractPaidAtFromPaymentIntent(pi: JsonRecord | undefined): string | undefined {
  if (!pi) return undefined;
  const latestCharge = isRecord(pi.latest_charge) ? pi.latest_charge : undefined;
  return unixSecondsToIso(latestCharge?.created);
}

export function extractPaidAtFromInvoice(invoice: JsonRecord | undefined): string | undefined {
  if (!invoice) return undefined;
  const transitions = isRecord(invoice.status_transitions) ? invoice.status_transitions : undefined;
  return unixSecondsToIso(transitions?.paid_at);
}

export function applyRefundOrderStatus(
  baseStatus: OrderStatus,
  amount: number,
  refundedAmount: number,
): OrderStatus {
  if (baseStatus !== "succeeded" || refundedAmount <= 0) return baseStatus;
  if (amount > 0 && refundedAmount >= amount) return "refunded";
  return "partially_refunded";
}

export function extractSubscriptionPeriodEnd(raw: JsonRecord): string | undefined {
  const topEnd = unixSecondsToIso(raw.current_period_end);
  if (topEnd) return topEnd;
  const items = isRecord(raw.items) && Array.isArray(raw.items.data) ? raw.items.data : [];
  const firstItem = items.length > 0 && isRecord(items[0]) ? items[0] : undefined;
  return unixSecondsToIso(firstItem?.current_period_end);
}

export function extractSubscriptionPeriodStart(raw: JsonRecord): string | undefined {
  const topStart = unixSecondsToIso(raw.current_period_start);
  if (topStart) return topStart;
  const items = isRecord(raw.items) && Array.isArray(raw.items.data) ? raw.items.data : [];
  const firstItem = items.length > 0 && isRecord(items[0]) ? items[0] : undefined;
  return unixSecondsToIso(firstItem?.current_period_start);
}

export function normalizeStripeSubscription(raw: JsonRecord, requestId?: string): Subscription {
  const status = mapStripeSubscriptionStatus(asString(raw.status));
  const cancelAtPeriodEnd =
    status !== "canceled" && Boolean(raw.cancel_at_period_end || raw.cancel_at);
  const items = isRecord(raw.items) && Array.isArray(raw.items.data) ? raw.items.data : [];
  const firstItem = items.length > 0 && isRecord(items[0]) ? items[0] : undefined;
  const price = firstItem && isRecord(firstItem.price) ? firstItem.price : undefined;
  const recurring = price && isRecord(price.recurring) ? price.recurring : undefined;
  const metadata = toStringRecord(raw.metadata);

  return {
    provider: STRIPE_PROVIDER_NAME,
    subscriptionId: asString(raw.id) ?? "",
    customerId: stringOrId(raw.customer),
    productId: asString(price?.id) ?? stringOrId(price?.product),
    orderId: metadata.order_id ?? metadata.orderId,
    status,
    cancelAtPeriodEnd,
    currentPeriodStart: extractSubscriptionPeriodStart(raw),
    currentPeriodEnd: extractSubscriptionPeriodEnd(raw),
    interval: mapStripeInterval(recurring?.interval),
    intervalCount: asNumber(recurring?.interval_count),
    metadata,
    ...(requestId ? { requestId } : {}),
    raw,
  };
}
