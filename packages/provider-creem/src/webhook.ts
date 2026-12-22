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
  hexToBytes,
  hmacSha256Verify,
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
  mapCreemSubscriptionStatus,
} from "./helpers.js";

function resolveCreemWebhookType(
  eventType: string,
  object: JsonRecord,
): WebhookEventType | undefined {
  switch (eventType) {
    case "checkout.completed": {
      // Recurring subscription checkouts also emit `subscription.paid` (for both initial payment
      // and renewals) and `subscription.active` / `subscription.trialing`. Ignoring recurring
      // `checkout.completed` here prevents double-crediting on initial subscription charges and
      // prevents emitting a $0 `payment.succeeded` during free trials.
      const orderObj = isRecord(object.order) ? object.order : undefined;
      const productObj = isRecord(object.product) ? object.product : undefined;
      const isRecurring =
        Boolean(stringOrId(object.subscription)) ||
        asString(orderObj?.type) === "recurring" ||
        asString(productObj?.billing_type) === "recurring";
      if (isRecurring) {
        return undefined;
      }
      return "payment.succeeded";
    }
    case "subscription.paid":
      return "payment.succeeded";
    case "subscription.active":
    case "subscription.trialing":
      return "subscription.active";
    case "subscription.scheduled_cancel":
    case "subscription.paused":
    case "subscription.past_due":
    case "subscription.unpaid":
    case "subscription.update":
      return "subscription.updated";
    case "subscription.canceled":
    case "subscription.expired":
      return "subscription.canceled";
    case "refund.created": {
      const refundStatus = asString(object.status)?.toLowerCase();
      if (refundStatus === "failed" || refundStatus === "canceled") return "refund.failed";
      if (refundStatus === "pending") return undefined;
      return "refund.succeeded";
    }
    case "dispute.created":
      return "dispute.created";
    default:
      return undefined;
  }
}

export interface VerifyCreemWebhookContext {
  webhookSecrets: readonly string[];
  expectedMode: CreemMode;
  maxWebhookBodyBytes?: number;
  nowFn: () => number;
  /** Optional replay tolerance in seconds for signed `created_at` (default 0 = disabled). */
  webhookToleranceSeconds?: number;
  /** Optional per-provider-instance lazy key cache. */
  cryptoStore?: CryptoKeyStore;
}

export async function verifyAndParseCreemWebhook(
  input: WebhookInput,
  ctx: VerifyCreemWebhookContext,
): Promise<NormalizedWebhookEvent> {
  const { headers, rawBytes, rawText } = await extractRawWebhook(input, {
    provider: CREEM_PROVIDER_NAME,
    maxBodyBytes: ctx.maxWebhookBodyBytes,
  });
  const sigHeader = headers.get("creem-signature");
  if (!sigHeader) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: CREEM_PROVIDER_NAME,
      message: "Missing creem-signature header.",
    });
  }

  const cleanHex = sigHeader
    .trim()
    .toLowerCase()
    .replace(/^sha256=/, "");
  let sigBytes: Uint8Array;
  try {
    sigBytes = hexToBytes(cleanHex, CREEM_PROVIDER_NAME);
  } catch (cause) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: CREEM_PROVIDER_NAME,
      message: "Malformed creem-signature header.",
      cause,
    });
  }
  let valid = false;
  for (const secret of ctx.webhookSecrets) {
    const matched = ctx.cryptoStore
      ? await ctx.cryptoStore.hmacSha256Verify(secret, rawBytes, sigBytes, CREEM_PROVIDER_NAME)
      : await hmacSha256Verify(secret, rawBytes, sigBytes, CREEM_PROVIDER_NAME);
    if (matched) {
      valid = true;
      break;
    }
  }
  if (!valid) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem webhook signature verification failed.",
    });
  }

  let payload: JsonRecord;
  try {
    const json = JSON.parse(rawText);
    if (!isRecord(json)) {
      throw new Error("Expected JSON object");
    }
    payload = json;
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem webhook body is not valid JSON.",
      cause,
    });
  }

  // Optional replay-window check based on the signed `created_at` field. Defaults to 0
  // (disabled) to tolerate legitimate provider retries of delayed events.
  const toleranceSeconds = ctx.webhookToleranceSeconds ?? 0;
  if (toleranceSeconds > 0) {
    const createdAtIso = toIsoTimestamp(payload.created_at);
    const createdAtMs = createdAtIso ? Date.parse(createdAtIso) : Number.NaN;
    if (!Number.isFinite(createdAtMs)) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: CREEM_PROVIDER_NAME,
        message: "Creem webhook created_at is missing or malformed for replay-window validation.",
        raw: payload,
      });
    }
    if (Math.abs(ctx.nowFn() - createdAtMs) > toleranceSeconds * 1000) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: CREEM_PROVIDER_NAME,
        message: `Creem webhook created_at is outside the ${toleranceSeconds}s replay tolerance window.`,
        raw: payload,
      });
    }
  }

  const eventId = asString(payload.id);
  const eventType = asString(payload.eventType);
  const object = isRecord(payload.object) ? payload.object : undefined;

  if (!eventId || !eventType || !object) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: "Creem webhook payload is missing id, eventType, or object.",
      raw: payload,
    });
  }

  assertCreemMode(ctx.expectedMode, payload, "webhook");
  assertCreemMode(ctx.expectedMode, object, "webhook.object");

  const normalizedType = resolveCreemWebhookType(eventType, object);
  if (!normalizedType) {
    throw new PaymentError({
      code: "unsupported",
      provider: CREEM_PROVIDER_NAME,
      message: `Unhandled Creem webhook eventType "${eventType}".`,
      raw: payload,
    });
  }

  const metadata = toStringRecord(object.metadata);
  const orderObj = isRecord(object.order) ? object.order : {};
  const orderMeta = toStringRecord(orderObj.metadata);
  const lastTx = isRecord(object.last_transaction) ? object.last_transaction : {};
  const lastTxMeta = toStringRecord(lastTx.metadata);
  const txObj = isRecord(object.transaction) ? object.transaction : {};
  const txMeta = toStringRecord(txObj.metadata);
  const checkoutObj = isRecord(object.checkout) ? object.checkout : {};
  const checkoutMeta = toStringRecord(checkoutObj.metadata);
  const mergedMetadata = {
    ...checkoutMeta,
    ...orderMeta,
    ...lastTxMeta,
    ...txMeta,
    ...metadata,
  };

  const isSub = eventType.startsWith("subscription.");
  const isRefund = eventType === "refund.created";

  const amount = isRefund
    ? (asNumber(object.refund_amount) ?? asNumber(txObj.refunded_amount))
    : eventType === "subscription.paid"
      ? (asNumber(lastTx.amount_paid) ?? asNumber(lastTx.amount))
      : (asNumber(orderObj.amount) ?? asNumber(object.amount));

  const rawCurrency = isRefund
    ? (asString(object.refund_currency) ?? asString(txObj.currency))
    : eventType === "subscription.paid"
      ? asString(lastTx.currency)
      : (asString(orderObj.currency) ?? asString(object.currency));

  const subStatus = isSub ? mapCreemSubscriptionStatus(asString(object.status)) : undefined;
  const cancelAtPeriodEnd = isSub
    ? subStatus !== "canceled" &&
      Boolean(
        eventType === "subscription.scheduled_cancel" ||
          object.status === "scheduled_cancel" ||
          object.canceled_at,
      )
    : undefined;

  return {
    eventId,
    provider: CREEM_PROVIDER_NAME,
    type: normalizedType,
    occurredAt: toIsoTimestamp(payload.created_at) ?? new Date(ctx.nowFn()).toISOString(),
    orderId:
      asString(object.request_id) ??
      asString(checkoutObj.request_id) ??
      metadata.order_id ??
      metadata.orderId ??
      txMeta.order_id ??
      txMeta.orderId ??
      lastTxMeta.order_id ??
      lastTxMeta.orderId ??
      orderMeta.order_id ??
      orderMeta.orderId ??
      checkoutMeta.order_id ??
      checkoutMeta.orderId,
    providerOrderId: isRefund
      ? (asString(txObj.id) ?? asString(object.transaction_id))
      : eventType === "subscription.paid"
        ? (asString(lastTx.id) ?? asString(object.last_transaction_id))
        : isSub
          ? undefined
          : (asString(orderObj.transaction) ?? asString(object.id) ?? asString(orderObj.id)),
    providerRefundId: isRefund ? asString(object.id) : undefined,
    subscriptionId: isSub ? asString(object.id) : stringOrId(object.subscription),
    customerId: stringOrId(object.customer),
    cancelAtPeriodEnd,
    currentPeriodEnd: isSub
      ? toIsoTimestamp(object.current_period_end_date ?? object.current_period_end)
      : undefined,
    amount,
    currency: amount !== undefined && rawCurrency ? rawCurrency.toUpperCase() : undefined,
    metadata: mergedMetadata,
    raw: payload,
  };
}
