# paykeel

## 0.2.0

### Minor Changes

- 65ac707: Hardening and production-readiness follow-up across the SDK and Cloudflare Worker example: atomic D1 webhook deduplication/ledger batching with bounded local fallback, default `redirect: "error"` and streaming `maxResponseBytes` cap on `edgeFetchRaw`, Stripe `2026-11-18.endive` + `basil+` invoice dual-path parsing + subscription refunds + `refund.updated`/`refund.failed` de-duplication, strict WeChat refund webhook/header handling, typed `providerOptions`/`quantity`/`requestId`/`PaymentError.toJSON()`/currency exponent helpers, per-instance WebCrypto key stores with stricter DER/X.509 validation, Alipay/Creem protocol edge hardening, AST-based edge purity check, Valibot schemas in the Worker example, and expanded CI/release/security automation.
- d72facc: Add multi-provider payment & webhook routing (`createPaymentRouter`, `createWebhookRouter`, `createHonoWebhookRouter`, `createTanStackWebhookRouter`, `createNextWebhookRouter`), zero-downtime webhook secret and public key rotation (`string | readonly string[]`) across Stripe, Creem, Alipay, and `MockProvider`, and `providerOptions.stripe.invoiceCreation` for one-time Stripe PDF invoice generation.

### Patch Changes

- Updated dependencies [65ac707]
- Updated dependencies [d72facc]
  - @paykeel/core@0.2.0
  - @paykeel/provider-stripe@0.2.0
  - @paykeel/provider-creem@0.2.0
  - @paykeel/provider-alipay@0.2.0
  - @paykeel/provider-wechat@0.2.0
  - @paykeel/adapters@0.2.0
  - @paykeel/testing@0.2.0
