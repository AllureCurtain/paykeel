import {
  type BillingInterval,
  PaymentError,
  type Subscription,
  type SubscriptionStatus,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  isRecord,
  type JsonRecord,
  stringOrId,
  toIsoTimestamp,
  toStringRecord,
  validateRuntimeMode,
} from "@paykeel/core/internal";

export const CREEM_PROVIDER_NAME = "creem";

export type CreemMode = "test" | "live";

export function detectCreemModeFromApiKey(apiKey: string): CreemMode | undefined {
  if (apiKey.startsWith("creem_test_")) return "test";
  if (apiKey.startsWith("creem_live_")) return "live";
  return undefined;
}

export function resolveCreemMode(apiKey: string, mode?: CreemMode): CreemMode {
  const validatedMode = validateRuntimeMode(mode, CREEM_PROVIDER_NAME);
  const keyMode = detectCreemModeFromApiKey(apiKey);
  if (validatedMode && keyMode && validatedMode !== keyMode) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: `Creem API key prefix indicates "${keyMode}" mode, which conflicts with configured mode "${validatedMode}".`,
    });
  }
  if (!validatedMode && !keyMode) {
    // Never silently default unknown-prefix keys to live production. Require explicit mode.
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message:
        'Unrecognized Creem apiKey prefix (expected "creem_test_" or "creem_live_"). Pass mode: "test" or "live" explicitly.',
    });
  }
  return validatedMode ?? keyMode!;
}

/**
 * Creem API & webhook payloads encode environment mode as `"prod" | "test" | "sandbox"`
 * (not `"live"`). Normalize before comparing against Paykeel's `"live" | "test"` mode.
 */
export function normalizeCreemObjectMode(rawMode: string | undefined): CreemMode | undefined {
  if (!rawMode) return undefined;
  if (rawMode === "prod" || rawMode === "live") return "live";
  if (rawMode === "test" || rawMode === "sandbox") return "test";
  return undefined;
}

export function assertCreemMode(
  expectedMode: CreemMode,
  payload: JsonRecord,
  context: string,
): void {
  const rawMode = asString(payload.mode);
  if (!rawMode) return;
  const normalized = normalizeCreemObjectMode(rawMode);
  if (!normalized || normalized !== expectedMode) {
    throw new PaymentError({
      code: "validation",
      provider: CREEM_PROVIDER_NAME,
      message: `Creem environment mode mismatch in ${context}.`,
    });
  }
}

export function mapCreemInterval(rawPeriod: unknown): BillingInterval | undefined {
  if (rawPeriod === "every-year" || rawPeriod === "year") return "year";
  if (
    rawPeriod === "every-month" ||
    rawPeriod === "every-three-months" ||
    rawPeriod === "every-six-months" ||
    rawPeriod === "month"
  ) {
    return "month";
  }
  if (rawPeriod === "every-week" || rawPeriod === "week") return "week";
  if (rawPeriod === "every-day" || rawPeriod === "day") return "day";
  return undefined;
}

function inferCreemIntervalCount(
  rawPeriod: unknown,
  interval: BillingInterval | undefined,
): number | undefined {
  if (!interval) return undefined;
  if (rawPeriod === "every-three-months") return 3;
  if (rawPeriod === "every-six-months") return 6;
  return 1;
}

export function mapCreemSubscriptionStatus(rawStatus: string | undefined): SubscriptionStatus {
  switch (rawStatus) {
    case "active":
    case "scheduled_cancel":
      return "active";
    case "trialing":
      return "trialing";
    case "past_due":
      return "past_due";
    case "paused":
      return "paused";
    case "unpaid":
      return "unpaid";
    case "canceled":
    case "expired":
      return "canceled";
    default:
      return "unpaid";
  }
}

export function normalizeCreemSubscription(raw: JsonRecord, requestId?: string): Subscription {
  const rawStatus = asString(raw.status);
  const status = mapCreemSubscriptionStatus(rawStatus);
  const cancelAtPeriodEnd =
    status !== "canceled" && Boolean(rawStatus === "scheduled_cancel" || raw.canceled_at);

  const metadata = toStringRecord(raw.metadata);
  const productObj = isRecord(raw.product) ? raw.product : undefined;
  const rawPeriod =
    productObj?.recurring_interval ??
    raw.recurring_interval ??
    productObj?.billing_period ??
    raw.billing_period;
  const interval = mapCreemInterval(rawPeriod);
  const explicitCount = asNumber(
    productObj?.recurring_interval_count ?? raw.recurring_interval_count,
  );
  const intervalCount =
    explicitCount !== undefined && explicitCount > 0
      ? explicitCount
      : inferCreemIntervalCount(
          productObj?.billing_period ?? raw.billing_period ?? rawPeriod,
          interval,
        );

  return {
    provider: CREEM_PROVIDER_NAME,
    subscriptionId: asString(raw.id) ?? "",
    customerId: stringOrId(raw.customer),
    productId: stringOrId(raw.product),
    orderId: metadata.order_id ?? metadata.orderId ?? asString(raw.request_id),
    status,
    cancelAtPeriodEnd,
    currentPeriodStart: toIsoTimestamp(raw.current_period_start_date ?? raw.current_period_start),
    currentPeriodEnd: toIsoTimestamp(raw.current_period_end_date ?? raw.current_period_end),
    interval,
    intervalCount,
    metadata,
    ...(requestId !== undefined ? { requestId } : {}),
    raw,
  };
}
