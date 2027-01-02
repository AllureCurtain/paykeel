import type { NormalizedWebhookEvent } from "paykeel";
import { getDb, type SqlExecutor, type SqlTransaction } from "./database";
import {
  getPaymentRouter,
  PRODUCT_CATALOG,
  type WebhookTxContext,
  webhookEventDispatcher,
} from "./paykeel";

interface SettledOrderRow extends Record<string, unknown> {
  user_id: string | null;
  amount: string | number;
  currency: string;
  sku: string;
}

interface PendingOrderRow extends Record<string, unknown> {
  order_id: string;
  provider: string;
  provider_order_id: string | null;
  created_at: Date | string;
}

async function settlePendingOrder(
  tx: SqlTransaction,
  event: NormalizedWebhookEvent,
): Promise<SettledOrderRow | undefined> {
  if (!event.orderId) {
    return undefined;
  }

  const orders = await tx.unsafe<SettledOrderRow>(
    "UPDATE orders SET status = 'succeeded', provider_order_id = COALESCE($1, provider_order_id), paid_at = $2, updated_at = NOW() WHERE order_id = $3 AND provider = $4 AND status = 'pending' RETURNING user_id, amount, currency, sku",
    [event.providerOrderId ?? null, event.occurredAt, event.orderId, event.provider],
  );
  const order = orders[0];
  if (!order) {
    return undefined;
  }

  const ledgerId = `${event.provider}:${event.eventId}`;
  await tx.unsafe(
    "INSERT INTO ledger_entries (entry_id, order_id, user_id, amount, currency, reason, event_id) VALUES ($1, $2, $3, $4, $5, 'payment.succeeded', $6) ON CONFLICT (order_id, reason, event_id) DO NOTHING",
    [ledgerId, event.orderId, order.user_id, Number(order.amount), order.currency, ledgerId],
  );
  return order;
}

async function updatePendingOrderStatus(
  tx: SqlTransaction,
  event: NormalizedWebhookEvent,
  status: "failed" | "closed",
): Promise<void> {
  if (!event.orderId) {
    return;
  }
  await tx.unsafe(
    "UPDATE orders SET status = $1, updated_at = NOW() WHERE order_id = $2 AND provider = $3 AND status = 'pending'",
    [status, event.orderId, event.provider],
  );
}

function createWebhookTxContext(tx: SqlTransaction): WebhookTxContext {
  return {
    async markOrderSucceeded(event: NormalizedWebhookEvent): Promise<void> {
      const order = await settlePendingOrder(tx, event);
      if (!order) {
        return;
      }

      const product = Object.hasOwn(PRODUCT_CATALOG, order.sku)
        ? PRODUCT_CATALOG[order.sku]
        : undefined;
      const passDays = product?.passDays ?? 0;

      if (order.user_id && passDays > 0) {
        await tx.unsafe(
          "INSERT INTO entitlements (user_id, expires_at) VALUES ($1, NOW() + make_interval(days => $2)) ON CONFLICT (user_id) DO UPDATE SET expires_at = GREATEST(entitlements.expires_at, NOW()) + make_interval(days => $2), updated_at = NOW()",
          [order.user_id, passDays],
        );
      }
    },

    async extendSubscription(event: NormalizedWebhookEvent): Promise<void> {
      const settledOrder = await settlePendingOrder(tx, event);
      let userId = settledOrder?.user_id ?? (event.metadata.user_id || null);

      if (event.subscriptionId) {
        const subRows = await tx.unsafe<{ user_id: string | null }>(
          "INSERT INTO subscriptions (provider, subscription_id, customer_id, user_id, status, cancel_at_period_end, current_period_end) VALUES ($1, $2, $3, $4, 'active', $5, $6) ON CONFLICT (provider, subscription_id) DO UPDATE SET customer_id = COALESCE(EXCLUDED.customer_id, subscriptions.customer_id), user_id = COALESCE(EXCLUDED.user_id, subscriptions.user_id), status = 'active', cancel_at_period_end = EXCLUDED.cancel_at_period_end, current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end), updated_at = NOW() RETURNING user_id",
          [
            event.provider,
            event.subscriptionId,
            event.customerId ?? null,
            userId,
            event.cancelAtPeriodEnd ?? false,
            event.currentPeriodEnd ?? null,
          ],
        );
        userId = subRows[0]?.user_id ?? userId;
      }

      if (userId && event.currentPeriodEnd) {
        await tx.unsafe(
          "INSERT INTO entitlements (user_id, expires_at) VALUES ($1, $2::timestamptz) ON CONFLICT (user_id) DO UPDATE SET expires_at = GREATEST(entitlements.expires_at, $2::timestamptz), updated_at = NOW()",
          [userId, event.currentPeriodEnd],
        );
      }
    },

    async markOrderFailed(event: NormalizedWebhookEvent): Promise<void> {
      await updatePendingOrderStatus(tx, event, "failed");
    },

    async markOrderClosed(event: NormalizedWebhookEvent): Promise<void> {
      await updatePendingOrderStatus(tx, event, "closed");
    },

    async recordRefundSucceeded(event: NormalizedWebhookEvent): Promise<void> {
      const amount = event.amount ?? 0;
      if (!event.orderId || !Number.isSafeInteger(amount) || amount <= 0) {
        return;
      }
      const orders = await tx.unsafe<{ user_id: string | null; currency: string }>(
        "UPDATE orders SET refunded_amount = LEAST(amount, refunded_amount + $1), status = CASE WHEN refunded_amount + $1 >= amount THEN 'refunded' ELSE 'partially_refunded' END, updated_at = NOW() WHERE order_id = $2 AND provider = $3 AND amount > 0 RETURNING user_id, currency",
        [amount, event.orderId, event.provider],
      );
      const order = orders[0];
      if (!order) {
        return;
      }
      const ledgerId = `${event.provider}:${event.eventId}`;
      await tx.unsafe(
        "INSERT INTO ledger_entries (entry_id, order_id, user_id, amount, currency, reason, event_id) VALUES ($1, $2, $3, $4, $5, 'refund.succeeded', $6) ON CONFLICT (order_id, reason, event_id) DO NOTHING",
        [ledgerId, event.orderId, order.user_id, -amount, order.currency, ledgerId],
      );
    },

    async syncSubscriptionState(event: NormalizedWebhookEvent): Promise<void> {
      if (!event.subscriptionId) {
        return;
      }
      const status = event.type === "subscription.canceled" ? "canceled" : "active";
      await tx.unsafe(
        "INSERT INTO subscriptions (provider, subscription_id, customer_id, user_id, status, cancel_at_period_end, current_period_end) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (provider, subscription_id) DO UPDATE SET customer_id = COALESCE(EXCLUDED.customer_id, subscriptions.customer_id), user_id = COALESCE(EXCLUDED.user_id, subscriptions.user_id), status = EXCLUDED.status, cancel_at_period_end = EXCLUDED.cancel_at_period_end, current_period_end = COALESCE(EXCLUDED.current_period_end, subscriptions.current_period_end), updated_at = NOW()",
        [
          event.provider,
          event.subscriptionId,
          event.customerId ?? null,
          event.metadata.user_id || null,
          status,
          event.cancelAtPeriodEnd ?? false,
          event.currentPeriodEnd ?? null,
        ],
      );
    },

    async recordRiskEvent(event: NormalizedWebhookEvent): Promise<void> {
      await tx.unsafe(
        "INSERT INTO risk_events (provider, event_id, order_id, event_type, occurred_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (provider, event_id) DO NOTHING",
        [event.provider, event.eventId, event.orderId ?? null, event.type, event.occurredAt],
      );
    },
  };
}

/**
 * Atomically deduplicates a verified webhook event and applies all order, ledger, entitlement,
 * subscription, and risk updates within a single database transaction.
 */
export async function processWebhookAtomically(
  event: NormalizedWebhookEvent,
  db: SqlExecutor = getDb(),
): Promise<{ deduplicated: boolean }> {
  return db.begin(async (tx) => {
    const inserted = await tx.unsafe<{ event_id: string }>(
      "INSERT INTO webhook_events (provider, event_id, event_type, order_id) VALUES ($1, $2, $3, $4) ON CONFLICT (provider, event_id) DO NOTHING RETURNING event_id",
      [event.provider, event.eventId, event.type, event.orderId ?? null],
    );
    if (inserted.length === 0) {
      return { deduplicated: true };
    }

    await webhookEventDispatcher(event, createWebhookTxContext(tx));
    return { deduplicated: false };
  });
}

export interface ReconcileOptions {
  staleMinutes?: number;
  closeAfterMinutes?: number;
  limit?: number;
  db?: SqlExecutor;
}

export interface ReconcileSummary {
  scanned: number;
  settled: number;
  closed: number;
  failed: number;
  errors: number;
}

/**
 * Queries stale pending orders and reconciles them against upstream provider state.
 */
export async function reconcileStalePendingOrders(
  options: ReconcileOptions = {},
): Promise<ReconcileSummary> {
  const staleMinutes = options.staleMinutes ?? 15;
  const closeAfterMinutes = options.closeAfterMinutes ?? 60;
  const limit = options.limit ?? 50;
  const db = options.db ?? getDb();
  const router = getPaymentRouter();

  const pendingOrders = await db.unsafe<PendingOrderRow>(
    "SELECT order_id, provider, provider_order_id, created_at FROM orders WHERE status = 'pending' AND created_at <= NOW() - make_interval(mins => $1) ORDER BY created_at ASC LIMIT $2",
    [staleMinutes, limit],
  );

  let scanned = 0;
  let settled = 0;
  let closed = 0;
  let failed = 0;
  let errors = 0;

  for (const order of pendingOrders) {
    scanned += 1;
    if (!router.has(order.provider)) {
      errors += 1;
      continue;
    }

    try {
      const upstream = await router.getOrder(order.provider, {
        orderId: order.order_id,
        providerOrderId: order.provider_order_id ?? undefined,
      });

      if (upstream.status === "succeeded") {
        const result = await processWebhookAtomically(
          {
            eventId: `reconcile:succeeded:${order.order_id}`,
            provider: order.provider,
            type: "payment.succeeded",
            occurredAt: upstream.paidAt ?? new Date().toISOString(),
            orderId: order.order_id,
            providerOrderId: upstream.providerOrderId,
            subscriptionId: upstream.subscriptionId,
            customerId: upstream.customerId,
            amount: upstream.money.amount,
            currency: upstream.money.currency,
            metadata: upstream.metadata,
            raw: upstream.raw,
          },
          db,
        );
        if (!result.deduplicated) {
          settled += 1;
        }
        continue;
      }

      if (upstream.status === "failed" || upstream.status === "closed") {
        await db.unsafe(
          "UPDATE orders SET status = $1, updated_at = NOW() WHERE order_id = $2 AND provider = $3 AND status = 'pending'",
          [upstream.status, order.order_id, order.provider],
        );
        if (upstream.status === "failed") {
          failed += 1;
        } else {
          closed += 1;
        }
        continue;
      }

      if (upstream.status === "pending") {
        const createdAtMs =
          order.created_at instanceof Date
            ? order.created_at.getTime()
            : Date.parse(order.created_at);
        const ageMs = Date.now() - createdAtMs;
        if (
          Number.isFinite(ageMs) &&
          ageMs >= closeAfterMinutes * 60_000 &&
          router.capabilities(order.provider).closeOrder
        ) {
          const closeResult = await router.closeOrder(order.provider, {
            orderId: order.order_id,
            providerOrderId: order.provider_order_id ?? undefined,
          });
          if (closeResult.closed) {
            await db.unsafe(
              "UPDATE orders SET status = 'closed', updated_at = NOW() WHERE order_id = $1 AND provider = $2 AND status = 'pending'",
              [order.order_id, order.provider],
            );
            closed += 1;
          }
        }
      }
    } catch {
      errors += 1;
    }
  }

  return { scanned, settled, closed, failed, errors };
}
