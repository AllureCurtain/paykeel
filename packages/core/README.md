# @paykeel/core

Edge-native core contracts, error model, currency normalization, raw-body webhook extraction, and WebCrypto internals for [Paykeel](https://github.com/AllureCurtain/paykeel).

## Installation

For application code, prefer installing the umbrella package `paykeel` and importing from `paykeel` or `paykeel/core`:

```bash
pnpm add paykeel
```

## Exports

- `@paykeel/core`: `createPaymentClient`, `createPaymentRouter`, `PaymentRouter`, `PaymentError` (with `requestId` and `PaymentError.toJSON()` excluding `raw` by default), `isPaymentError`, `normalizeMoney`, `assertMinorUnitAmount`, `normalizeCurrency`, `CURRENCY_EXPONENTS`, `getCurrencyExponent`, `extractRawWebhook`, `extractRequestId`, `edgeFetch`, `edgeFetchRaw`, capability helpers, and unified TypeScript types (`PaymentProvider`, `ProviderOptions`, `CheckoutSession`, `PaymentOrder`, `RefundResult`, `GetRefundInput`, `Subscription`, `NormalizedWebhookEvent`, etc., with `requestId` surfaced on results when returned by upstream).
- `@paykeel/core/internal`: Internal WebCrypto (`rsaSignSha256`, `rsaVerifySha256`, `hmacSha256Sign`, `hmacSha256Verify`, `aes256GcmDecrypt`, `createCryptoKeyStore`, `clearWebCryptoKeyCache`) and encoding helpers shared across official `@paykeel/*` packages. **Do not import `@paykeel/core/internal` in application code.**

## Runtime Guarantees

- Zero `node:*` imports, zero `Buffer`, zero `process.*`, zero external runtime npm dependencies.
- Runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+.
