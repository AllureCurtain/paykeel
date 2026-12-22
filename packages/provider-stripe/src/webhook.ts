import {
  extractRawWebhook,
  type NormalizedWebhookEvent,
  PaymentError,
  type WebhookEventType,
  type WebhookInput,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  type CryptoKeyStore,
  concatBytes,
  hexToBytes,
  hmacSha256Sign,
  isRecord,
  type JsonRecord,
  stringOrId,
  timingSafeEqual,
  toStringRecord,
  unixSecondsToIso,
  utf8ToBytes,
} from "@paykeel/core/internal";
import {
  assertStripeLivemode,
  extractStripeInvoicePaymentRefs,
  extractSubscriptionPeriodEnd,
  mapStripeSubscriptionStatus,
  parseStripeSignatureHeader,
  STRIPE_PROVIDER_NAME,
  type StripeMode,
} from "./helpers.js";

function resolveStripeWebhookEventType(
  eventType: string,
  object: JsonRecord,
  previousAttributes?: JsonRecord,
): WebhookEventType | undefined {
  switch (eventType) {
    case "checkout.session.completed": {
      const mode = asString(object.mode);
      // Setup sessions do not collect payment; subscription sessions emit `invoice.paid`
      // (both initial `subscription_create` and renewals `subscription_cycle`) with full
      // order/subscription metadata, so ignoring `mode === "subscription"` here prevents
      // double-crediting when both `checkout.session.completed` and `invoice.paid` are enabled.
      if (mode === "setup" || mode === "subscription") {
        return undefined;
      }
      const paymentStatus = asString(object.payment_status);
      // Async payment methods (e.g. SEPA / bank transfer) arrive with payment_status="unpaid"
      // and settle later via checkout.session.async_payment_succeeded.
      if (paymentStatus === "unpaid") {
        return undefined;
      }
      return "payment.succeeded";
    }
    case "checkout.session.async_payment_succeeded": {
      const mode = asString(object.mode);
      if (mode === "setup" || mode === "subscription") {
        return undefined;
      }
      return "payment.succeeded";
    }
    case "invoice.paid":
      // Note: Stripe emits both `invoice.paid` and legacy `invoice.payment_succeeded` with distinct
      // event IDs for the same invoice payment. Paykeel intentionally maps ONLY `invoice.paid`
      // so enabling both in the Stripe Dashboard cannot double-credit a ledger.
      return "payment.succeeded";
    case "checkout.session.async_payment_failed":
    case "invoice.payment_failed":
      return "payment.failed";
    case "checkout.session.expired":
      return "payment.closed";
    // Note: Stripe emits both `refund.created` (with exact single-refund delta amount,
    // `refundId`, and `providerRefundId`) and `charge.refunded` (which omits `refunds.data`
    // in modern Stripe API versions and reports cumulative `amount_refunded`). Paykeel
    // intentionally maps ONLY `refund.created` / `refund.updated` / `refund.failed` so
    // enabling all events cannot double-process refunds or report cumulative totals.
    case "refund.created": {
      const refundStatus = asString(object.status);
      if (refundStatus === "succeeded") return "refund.succeeded";
      if (refundStatus === "failed" || refundStatus === "canceled") return "refund.failed";
      return undefined;
    }
    case "refund.updated": {
      const refundStatus = asString(object.status);
      // Stripe frequently emits a follow-up `refund.updated` event after an already-succeeded
      // `refund.created` when card network `destination_details` / `balance_transaction` arrive.
      // When `data.previous_attributes` is present and did NOT change `status`, skip emitting a
      // duplicate terminal refund event while still capturing genuine async `pending -> succeeded`
      // or `pending -> failed|canceled` transitions.
      if (
        previousAttributes &&
        (!("status" in previousAttributes) || previousAttributes.status === refundStatus)
      ) {
        return undefined;
      }
      // Stripe emits a dedicated `refund.failed` event alongside `refund.updated` when an async
      // refund fails. Only map `succeeded` and `canceled` here (canceled does not fire
      // `refund.failed`), so subscribing to both events never double-emits `refund.failed`.
      if (refundStatus === "succeeded") return "refund.succeeded";
      if (refundStatus === "canceled") return "refund.failed";
      return undefined;
    }
    case "refund.failed":
      return "refund.failed";
    case "charge.dispute.created":
      return "dispute.created";
    case "charge.dispute.closed":
      return "dispute.closed";
    case "radar.early_fraud_warning.created":
      return "fraud.warning";
    case "customer.subscription.deleted":
      return "subscription.canceled";
    case "customer.subscription.created":
    case "customer.subscription.updated": {
      const subStatus = asString(object.status);
      if (mapStripeSubscriptionStatus(subStatus) === "canceled") return "subscription.canceled";
      if (
        (subStatus === "active" || subStatus === "trialing") &&
        !object.cancel_at_period_end &&
        !object.cancel_at
      ) {
        return "subscription.active";
      }
      return "subscription.updated";
    }
    default:
      return undefined;
  }
}

export interface VerifyStripeWebhookContext {
  webhookSecrets: readonly string[];
  webhookToleranceSeconds: number;
  maxWebhookBodyBytes?: number;
  expectedMode: StripeMode | undefined;
  nowFn: () => number;
  cryptoStore?: CryptoKeyStore;
}

export async function verifyAndParseStripeWebhook(
  input: WebhookInput,
  ctx: VerifyStripeWebhookContext,
): Promise<NormalizedWebhookEvent> {
  const { headers, rawBytes, rawText } = await extractRawWebhook(input, {
    provider: STRIPE_PROVIDER_NAME,
    maxBodyBytes: ctx.maxWebhookBodyBytes,
  });
  const sigHeader = headers.get("stripe-signature");
  if (!sigHeader) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: STRIPE_PROVIDER_NAME,
      message: "Missing Stripe-Signature header.",
    });
  }

  const { timestamp, v1Signatures } = parseStripeSignatureHeader(sigHeader);

  if (ctx.webhookToleranceSeconds > 0) {
    const nowSeconds = Math.floor(ctx.nowFn() / 1000);
    if (Math.abs(nowSeconds - timestamp) > ctx.webhookToleranceSeconds) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: STRIPE_PROVIDER_NAME,
        message: `Stripe webhook timestamp (${timestamp}) is outside the ${ctx.webhookToleranceSeconds}s replay tolerance window.`,
      });
    }
  }

  const signedPayload = concatBytes(utf8ToBytes(`${timestamp}.`), rawBytes);
  const candidateMacs: Uint8Array[] = [];
  for (const candidate of v1Signatures) {
    try {
      candidateMacs.push(hexToBytes(candidate, STRIPE_PROVIDER_NAME));
    } catch {
      // Ignore malformed candidate signatures; keep checking others for key rotation.
    }
  }

  let matched = false;
  if (candidateMacs.length > 0) {
    for (const secret of ctx.webhookSecrets) {
      const expectedMac = ctx.cryptoStore
        ? await ctx.cryptoStore.hmacSha256Sign(secret, signedPayload, STRIPE_PROVIDER_NAME)
        : await hmacSha256Sign(secret, signedPayload, STRIPE_PROVIDER_NAME);
      for (const candidateBytes of candidateMacs) {
        if (timingSafeEqual(expectedMac, candidateBytes)) {
          matched = true;
          break;
        }
      }
      if (matched) break;
    }
  }

  if (!matched) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe webhook signature verification failed.",
    });
  }

  let event: JsonRecord;
  try {
    const parsed = JSON.parse(rawText);
    if (!isRecord(parsed)) {
      throw new Error("Expected JSON object");
    }
    event = parsed;
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe webhook body is not valid JSON.",
      cause,
    });
  }

  const eventId = asString(event.id);
  const eventType = asString(event.type);
  const dataWrapper = isRecord(event.data) ? event.data : undefined;
  const object = dataWrapper && isRecord(dataWrapper.object) ? dataWrapper.object : undefined;
  const previousAttributes =
    dataWrapper && isRecord(dataWrapper.previous_attributes)
      ? dataWrapper.previous_attributes
      : undefined;

  if (!eventId || !eventType || !object) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe webhook payload is missing id, type, or data.object.",
      raw: event,
    });
  }

  assertStripeLivemode(ctx.expectedMode, event, "webhook");
  assertStripeLivemode(ctx.expectedMode, object, "webhook.data.object");

  const normalizedType = resolveStripeWebhookEventType(eventType, object, previousAttributes);
  if (!normalizedType) {
    throw new PaymentError({
      code: "unsupported",
      provider: STRIPE_PROVIDER_NAME,
      message: `Unhandled Stripe webhook event type "${eventType}".`,
      raw: event,
    });
  }

  const metadata = toStringRecord(object.metadata);
  const parent = isRecord(object.parent) ? object.parent : undefined;
  const parentSubDetails =
    parent && isRecord(parent.subscription_details) ? parent.subscription_details : undefined;
  const topSubDetails = isRecord(object.subscription_details)
    ? object.subscription_details
    : parentSubDetails;
  const subDetailsMeta = toStringRecord(topSubDetails?.metadata);

  const currencyRaw = asString(object.currency);
  const isSubscriptionObject = eventType.startsWith("customer.subscription.");
  const isRefundEvent = eventType.startsWith("refund.");
  const isInvoiceEvent = eventType.startsWith("invoice.");
  const isDisputeOrFraudEvent =
    normalizedType === "dispute.created" ||
    normalizedType === "dispute.closed" ||
    normalizedType === "fraud.warning";
  const invoiceRefs = isInvoiceEvent ? extractStripeInvoicePaymentRefs(object) : undefined;

  const amount =
    normalizedType === "payment.failed"
      ? (asNumber(object.amount_due) ?? asNumber(object.amount_total) ?? asNumber(object.amount))
      : (asNumber(object.amount_total) ??
        asNumber(object.amount_paid) ??
        asNumber(object.amount_refunded) ??
        asNumber(object.amount));

  const subStatus = isSubscriptionObject
    ? mapStripeSubscriptionStatus(asString(object.status))
    : undefined;
  const cancelAtPeriodEnd = isSubscriptionObject
    ? subStatus !== "canceled" && Boolean(object.cancel_at_period_end || object.cancel_at)
    : undefined;

  const resolvedSubscriptionId = isSubscriptionObject
    ? asString(object.id)
    : (stringOrId(object.subscription) ?? stringOrId(parentSubDetails?.subscription));
  const mergedMetadata = { ...subDetailsMeta, ...metadata };

  const providerOrderId = isSubscriptionObject
    ? undefined
    : isRefundEvent
      ? (stringOrId(object.payment_intent) ?? stringOrId(object.charge))
      : isDisputeOrFraudEvent
        ? (stringOrId(object.payment_intent) ?? stringOrId(object.charge) ?? asString(object.id))
        : isInvoiceEvent
          ? (invoiceRefs?.paymentIntentId ?? invoiceRefs?.chargeId ?? asString(object.id))
          : (stringOrId(object.payment_intent) ?? asString(object.id));

  return {
    eventId,
    provider: STRIPE_PROVIDER_NAME,
    type: normalizedType,
    occurredAt: unixSecondsToIso(event.created) ?? new Date(ctx.nowFn()).toISOString(),
    orderId:
      metadata.order_id ??
      metadata.orderId ??
      subDetailsMeta.order_id ??
      subDetailsMeta.orderId ??
      asString(object.client_reference_id),
    providerOrderId,
    refundId: isRefundEvent ? (metadata.refund_id ?? metadata.refundId) : undefined,
    providerRefundId: isRefundEvent ? asString(object.id) : undefined,
    subscriptionId: resolvedSubscriptionId,
    customerId: stringOrId(object.customer),
    cancelAtPeriodEnd,
    currentPeriodEnd: isSubscriptionObject ? extractSubscriptionPeriodEnd(object) : undefined,
    amount,
    currency: amount !== undefined && currencyRaw ? currencyRaw.toUpperCase() : undefined,
    metadata: mergedMetadata,
    raw: event,
  };
}
