# @paykeel/testing

Offline `MockProvider`, local visual Mock Checkout simulator (`createMockCheckoutServer`), and signed WebCrypto webhook request helpers for deterministic testing of [Paykeel](https://github.com/AllureCurtain/paykeel) integrations without live credentials or merchant sandboxes.

## Exports

- **`MockProvider`**:
  - Supports configurable `capabilities`, `checkoutBaseUrl`, `webhookSecret` (single secret or `[current, previous]` rotation array), `maxWebhookBodyBytes`, `requestId` on returned results, and strict `quantity` / `idempotencyKey` / `providerOptions` validation.
  - Full lifecycle helpers: `createCheckout(...)`, `getCheckoutRecord(orderId)`, `listOrders()`, `completeOrder(...)`, `failOrder(orderId, overrides?)`, `createCloseOrderEvent(...)`, `createRefundEvent(...)`, `createSubscriptionEvent(...)`, `createRiskEvent(...)`, `closeOrder(...)`, `refund(...)`, `getRefund(...)`, `getSubscription(...)`, `cancelSubscription(...)`, `resumeSubscription(...)`, `updateSubscription(...)`, `createPortalSession(...)`, `createSignedWebhookRequest(...)`, `failNext(...)` fault injection (including `isWriteUnknown: true`), and `reset()`.
- **Local Visual Mock Checkout Simulator (`createMockCheckoutServer`)**:
  - Pure Web Standard `(request: Request) => Promise<Response>` handler (zero `node:*`, zero external deps) exporting `MockCheckoutServerOptions`, `MockCheckoutAction`, `MockWebhookDeliveryLog`, and `MockCheckoutRecord`.
  - Mount under a dev-only route prefix (default `"/api/dev/paykeel"`) to render interactive HTML checkout pages (`GET /checkout/:orderId`), JSON order-polling responses (`GET /api/orders/:orderId`), and signed webhook delivery actions (`POST /action/:orderId` supporting `complete`, `fail`, `expire`, `replay`, `refund`, `dispute`, and `fraud`).
- **Low-level Webhook Helpers:** `signMockWebhook`, `createMockWebhookRequest`, `MOCK_WEBHOOK_SIGNATURE_HEADER`, `DEFAULT_MOCK_WEBHOOK_SECRET`.

## Local Visual Checkout Simulator Example

```ts
import { createWebhookHandler } from "paykeel/adapters";
import { createMockCheckoutServer, MockProvider } from "paykeel/testing";

const mock = new MockProvider({
  checkoutBaseUrl: "http://localhost:3000/api/dev/paykeel",
});

const webhookHandler = createWebhookHandler({
  provider: mock,
  onEvent: async (event) => {
    console.log("Verified signed mock webhook:", event.type, event.orderId);
  },
});

export const devCheckoutHandler = createMockCheckoutServer({
  provider: mock,
  onWebhookRequest: webhookHandler, // In-process dispatch avoids loopback deadlocks
});
```
