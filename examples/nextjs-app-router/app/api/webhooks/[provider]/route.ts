import type { NormalizedWebhookEvent } from "paykeel";
import { createNextWebhookRouter } from "paykeel/adapters";
import {
  getPaymentRouter,
  type WebhookTxContext,
  webhookEventDispatcher,
} from "../../../../lib/paykeel";

// Paykeel is 100% Web Standard and Edge-ready.
// Uncomment the line below if your PostgreSQL driver supports the Edge runtime (e.g. Neon / Hyperdrive):
// export const runtime = "edge";
export const dynamic = "force-dynamic";

/**
 * Replace the body of this helper with your PostgreSQL transaction (`db.transaction` in Drizzle,
 * `prisma.$transaction`, or `pg.Pool` `BEGIN ... COMMIT`).
 *
 * CRITICAL: Deduplication (`INSERT INTO webhook_events ... ON CONFLICT DO NOTHING`) and
 * order/ledger updates MUST run inside the SAME database transaction so a crash can never leave
 * an event marked processed without crediting the user.
 */
async function processWebhookAtomically(
  event: NormalizedWebhookEvent,
  providerKey: string,
): Promise<void> {
  // Pseudocode for your PostgreSQL transaction:
  // await db.transaction(async (tx) => {
  //   const inserted = await tx.query(
  //     `INSERT INTO webhook_events (provider, event_id, event_type, order_id)
  //      VALUES ($1, $2, $3, $4)
  //      ON CONFLICT (provider, event_id) DO NOTHING
  //      RETURNING event_id`,
  //     [providerKey, event.eventId, event.type, event.orderId ?? null],
  //   );
  //   if (inserted.rows.length === 0) return;
  //   await webhookEventDispatcher(event, buildTxContext(tx));
  // });

  const txContext: WebhookTxContext = {
    async markOrderSucceeded(e) {
      console.info(
        `[paykeel:${providerKey}] order succeeded: order=${e.orderId} amount=${e.amount} ${e.currency}`,
      );
    },
    async extendSubscription(e) {
      console.info(
        `[paykeel:${providerKey}] subscription paid: sub=${e.subscriptionId} periodEnd=${e.currentPeriodEnd}`,
      );
    },
    async markOrderFailed(e) {
      console.warn(`[paykeel:${providerKey}] order failed: order=${e.orderId}`);
    },
    async markOrderClosed(e) {
      console.info(`[paykeel:${providerKey}] order closed: order=${e.orderId}`);
    },
    async recordRefundSucceeded(e) {
      console.info(
        `[paykeel:${providerKey}] refund succeeded: order=${e.orderId} refund=${e.refundId} amount=${e.amount}`,
      );
    },
    async syncSubscriptionState(e) {
      console.info(
        `[paykeel:${providerKey}] subscription state: type=${e.type} sub=${e.subscriptionId} cancelAtPeriodEnd=${e.cancelAtPeriodEnd}`,
      );
    },
    async flagDispute(e) {
      console.warn(
        `[paykeel:${providerKey}] dispute created: order=${e.orderId} event=${e.eventId}`,
      );
    },
  };

  await webhookEventDispatcher(event, txContext);
}

export const POST = createNextWebhookRouter({
  providers: getPaymentRouter(),
  onEvent: async (event, _request, providerKey) => {
    await processWebhookAtomically(event, providerKey);
  },
  onError: (error, _request, providerKey) => {
    console.error(`[paykeel:${providerKey ?? "router"}] webhook error:`, error);
  },
});
