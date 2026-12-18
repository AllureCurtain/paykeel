# @paykeel/testing

Offline `MockProvider` and signed WebCrypto webhook request helpers for deterministic testing of [Paykeel](https://github.com/AllureCurtain/paykeel) integrations without live credentials.

## Exports

- `MockProvider` (supports configurable `capabilities`, `failNext(...)` fault injection including `isWriteUnknown: true`, `completeOrder(...)`, `getRefund(...)`, and `createSignedWebhookRequest(...)`)
- `signMockWebhook`, `createMockWebhookRequest`, `MOCK_WEBHOOK_SIGNATURE_HEADER`, `DEFAULT_MOCK_WEBHOOK_SECRET`
