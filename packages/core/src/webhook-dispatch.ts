import { PaymentError } from "./errors.js";
import type { NormalizedWebhookEvent } from "./types.js";

export type PaymentSucceededWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "payment.succeeded";
};

export type PaymentFailedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "payment.failed";
};

export type PaymentClosedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "payment.closed";
};

export type RefundSucceededWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "refund.succeeded";
};

export type RefundFailedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "refund.failed";
};

export type DisputeCreatedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "dispute.created";
};

export type DisputeClosedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "dispute.closed";
};

export type FraudWarningWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "fraud.warning";
};

export type SubscriptionActiveWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "subscription.active";
};

export type SubscriptionUpdatedWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "subscription.updated";
};

export type SubscriptionCanceledWebhookEvent = NormalizedWebhookEvent & {
  readonly type: "subscription.canceled";
};

export type TypedWebhookEvent =
  | PaymentSucceededWebhookEvent
  | PaymentFailedWebhookEvent
  | PaymentClosedWebhookEvent
  | RefundSucceededWebhookEvent
  | RefundFailedWebhookEvent
  | DisputeCreatedWebhookEvent
  | DisputeClosedWebhookEvent
  | FraudWarningWebhookEvent
  | SubscriptionActiveWebhookEvent
  | SubscriptionUpdatedWebhookEvent
  | SubscriptionCanceledWebhookEvent;

export type WebhookEventHandler<TEvent extends NormalizedWebhookEvent, TContext = void> = (
  event: TEvent,
  ctx: TContext,
) => Promise<void> | void;

export interface WebhookEventHandlers<TContext = void> {
  "payment.succeeded"?: WebhookEventHandler<PaymentSucceededWebhookEvent, TContext>;
  "payment.failed"?: WebhookEventHandler<PaymentFailedWebhookEvent, TContext>;
  "payment.closed"?: WebhookEventHandler<PaymentClosedWebhookEvent, TContext>;
  "refund.succeeded"?: WebhookEventHandler<RefundSucceededWebhookEvent, TContext>;
  "refund.failed"?: WebhookEventHandler<RefundFailedWebhookEvent, TContext>;
  "dispute.created"?: WebhookEventHandler<DisputeCreatedWebhookEvent, TContext>;
  "dispute.closed"?: WebhookEventHandler<DisputeClosedWebhookEvent, TContext>;
  "fraud.warning"?: WebhookEventHandler<FraudWarningWebhookEvent, TContext>;
  "subscription.active"?: WebhookEventHandler<SubscriptionActiveWebhookEvent, TContext>;
  "subscription.updated"?: WebhookEventHandler<SubscriptionUpdatedWebhookEvent, TContext>;
  "subscription.canceled"?: WebhookEventHandler<SubscriptionCanceledWebhookEvent, TContext>;
  onUnhandled?: WebhookEventHandler<NormalizedWebhookEvent, TContext>;
}

/**
 * Returns `true` when a payment settlement or failure event is associated with a recurring
 * subscription (e.g. initial subscription invoice or renewal charge).
 */
export function isSubscriptionPaymentEvent(event: NormalizedWebhookEvent): boolean {
  if (!event || typeof event !== "object") {
    return false;
  }
  return (
    (event.type === "payment.succeeded" || event.type === "payment.failed") &&
    typeof event.subscriptionId === "string" &&
    event.subscriptionId.trim().length > 0
  );
}

function validateHandlers<TContext>(
  handlers: unknown,
): asserts handlers is WebhookEventHandlers<TContext> {
  if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) {
    throw new PaymentError({
      code: "validation",
      message: "Webhook event handlers must be a non-null plain object.",
    });
  }
  const record = handlers as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const value = record[key];
    if (value !== undefined && typeof value !== "function") {
      throw new PaymentError({
        code: "validation",
        message: `Invalid webhook handler for "${key}": expected a function or undefined.`,
      });
    }
  }
}

function validateEvent(event: unknown): asserts event is NormalizedWebhookEvent {
  if (
    !event ||
    typeof event !== "object" ||
    Array.isArray(event) ||
    typeof (event as { type?: unknown }).type !== "string" ||
    (event as { type: string }).type.trim().length === 0
  ) {
    throw new PaymentError({
      code: "validation",
      message: "NormalizedWebhookEvent with a non-empty string `type` is required.",
    });
  }
}

/**
 * Dispatches a normalized webhook event to the matching typed handler on `handlers`, falling back
 * to `handlers.onUnhandled` when no specific handler is registered. Uses `Object.hasOwn` so
 * prototype properties (such as `toString` or `constructor`) can never be invoked as handlers.
 */
export async function dispatchWebhookEvent<TContext = void>(
  event: NormalizedWebhookEvent,
  handlers: WebhookEventHandlers<TContext>,
  ctx?: TContext,
): Promise<void> {
  validateEvent(event);
  validateHandlers<TContext>(handlers);

  if (Object.hasOwn(handlers, event.type)) {
    const handler = handlers[event.type];
    if (typeof handler === "function") {
      await (handler as WebhookEventHandler<NormalizedWebhookEvent, TContext>)(
        event,
        ctx as TContext,
      );
      return;
    }
  }

  if (Object.hasOwn(handlers, "onUnhandled") && typeof handlers.onUnhandled === "function") {
    await handlers.onUnhandled(event, ctx as TContext);
  }
}

/**
 * Validates `handlers` eagerly and returns a reusable async dispatcher compatible with
 * `createWebhookHandler({ onEvent })` and database transaction callbacks.
 */
export function createWebhookEventDispatcher<TContext = void>(
  handlers: WebhookEventHandlers<TContext>,
): (event: NormalizedWebhookEvent, ctx: TContext) => Promise<void> {
  validateHandlers<TContext>(handlers);
  return async (event: NormalizedWebhookEvent, ctx: TContext): Promise<void> => {
    await dispatchWebhookEvent(event, handlers, ctx);
  };
}
