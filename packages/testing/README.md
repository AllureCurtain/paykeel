# @paykeel/testing

Offline `MockProvider` and signed WebCrypto webhook request helpers for deterministic testing of [Paykeel](https://github.com/AllureCurtain/paykeel) integrations without live credentials.

## Exports

- `MockProvider` (supports configurable `capabilities`, `webhookSecret` single secret or `[current, previous]` rotation array, `maxWebhookBodyBytes`, `requestId` on returned results, strict `quantity` / `idempotencyKey` / `providerOptions` validation, `failNext(...)` fault injection including `isWriteUnknown: true`, `completeOrder(...)`, `createSubscriptionEvent(...)`, `createRiskEvent(...)`, `closeOrder(...)`, `refund(...)`, `getRefund(...)`, `getSubscription(...)`, `cancelSubscription(...)`, `createPortalSession(...)`, `createSignedWebhookRequest(...)`, and `reset()`)
- `signMockWebhook`, `createMockWebhookRequest`, `MOCK_WEBHOOK_SIGNATURE_HEADER`, `DEFAULT_MOCK_WEBHOOK_SECRET`
