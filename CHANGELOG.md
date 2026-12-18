# Changelog

All notable changes to Paykeel will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `PaymentProvider.getRefund(input: GetRefundInput)` contract and implementations across Stripe (`GET /v1/refunds/{id}`), Alipay (`POST /v3/alipay/trade/fastpay/refund/query`), WeChat Pay (`GET /v3/refund/domestic/refunds/{out_refund_no}`), `MockProvider`, and explicit `unsupported` gating on Creem.
- `edgeFetchRaw()` in `@paykeel/core` wrapping both `fetch()` and `response.arrayBuffer()` under a single `timeoutMs` budget with `isWriteUnknown` reporting.
- Zero-dependency ASN.1 DER X.509 certificate SPKI extraction in `@paykeel/core/internal` so `rsaVerifySha256` directly accepts `-----BEGIN CERTIFICATE-----` PEMs, plus a bounded 64-entry LRU `CryptoKey` cache (`clearWebCryptoKeyCache()`).
- Optional `sellerId` webhook verification lock on `@paykeel/provider-alipay`.
- Optional `onIgnored` hook in `@paykeel/adapters` and WeChat Pay APIv3 `{ code: "SUCCESS", message: "OK" }` / `{ code: "FAIL", message }` JSON responses.
- Full Hono + Cloudflare Workers 4-provider example with constant-time Bearer auth on billing APIs (`/api/checkout`, `/api/orders/*`, `/api/refunds/*`, `/api/subscriptions/*`, `/api/portal`), D1-ready atomic `(provider, event_id)` webhook deduplication, and unauthenticated cryptographically verified webhook routes.
- Engineering & release gates: Biome (`biome.json`), `.editorconfig`, Changesets (`version-packages` / `release` scripts + `.github/workflows/release.yml` with npm provenance), `@cloudflare/vitest-plugin` migration, `@vitest/coverage-v8`, `scripts/test-dist-smoke.mjs`, `scripts/check-packages.mjs` (`publint --strict` + `attw --profile esm-only`), and `wrangler deploy --dry-run`.
- Sandbox smoke-test harness under `scripts/sandbox/` with `.env.sandbox.example` and `docs/guides/sandbox-testing.md`.

### Changed

- Moved `createPaymentClient` into `@paykeel/core` with runtime structural validation so both `paykeel` and `paykeel/core` export it.
- Removed unused `"client_params"` from `CheckoutMode`.
- Made `CreateCheckoutInput.money` and `subject` optional for catalog-driven `productId` checkouts (still strictly validated in integer minor units whenever provided).
- Made `CheckoutSession.providerOrderId` optional (`undefined` on Alipay/WeChat before a trade/transaction is created), `PaymentOrder.refundedAmount` optional (`undefined` when gateway order-query APIs omit cumulative refunds), and `CreatePortalSessionInput.returnUrl` optional (required by Stripe, unused by Creem).
- Sanitized public webhook HTTP error responses in `@paykeel/adapters` so internal IDs/serials never leak while preserving full error objects for `onError`.

### Fixed

- **Core / WebCrypto:** Fixed 32-bit signed bitwise overflow in 4-octet ASN.1 DER length parsing; normalized literal escaped `\n` / `\r\n` sequences in PEM keys from single-line edge env stores; guarded out-of-range Date timestamps (`unixSecondsToIso`, `toIsoTimestamp`, `formatRfc3339CstTimestamp`) against uncaught `RangeError`; mapped malformed Base64 AES-GCM ciphertext to `signature_invalid`.
- **Stripe:** Removed non-existent `refund.succeeded` and legacy `charge.refunded` / `invoice.payment_succeeded` mappings (keeping only `refund.created`/`refund.updated` on status transitions/`refund.failed` and `invoice.paid`); ignored `mode: "subscription"` / `"setup"` on `checkout.session.completed` to prevent double-crediting with `invoice.paid`; added `pi_` support to `getOrder`/`closeOrder`, `requires_payment_method` `last_payment_error` distinction, expanded `invoice` `paidAt` for subscription sessions, `cs_`-to-`order_id` propagation in `refund()`, `no_payment_required` handling, `latest_charge.created` for `paidAt`, and `items.data[0].current_period_*` fallback for newer API versions (`basil`+).
- **Creem:** Added `tran_...` transaction query support (`GET /v1/transactions`) to `getOrder()`; ignored recurring `checkout.completed` webhooks so `subscription.paid` is the sole `payment.succeeded` driver; preferred queryable `ch_...` fallback over `ord_...`; checked `object.status` on `refund.created`; mapped malformed hex `creem-signature` to `signature_invalid`; removed requirement for unused `money`/`subject`/`returnUrl` inputs.
- **Alipay:** Strictly required `app_id` on async notifications, fixed `metadata.alipay_target` override precedence, mapped paid `TRADE_CLOSED` (`send_pay_date` present) to `"refunded"`, preferred `send_back_fee` over cumulative `refund_fee` on refund notifications, guarded `yuanToFen` overflow and non-JSON HTTP 200 responses.
- **WeChat Pay:** Sent `transaction_id` / `out_trade_no` mutually exclusively on `/v3/refund/domestic/refunds`; preserved `paidAt` from `success_time` on refunded orders; mapped WeChat business error codes (`ORDERNOTEXIST`, `ORDER_CLOSED`, `SIGN_ERROR`, `FREQUENCY_LIMITED`, etc.); stored `additionalPublicKeys` in a `Map`; stopped sending `Wechatpay-Serial` unconditionally on normal outbound requests; formatted `time_expire` as millisecond-free RFC 3339 CST (`+08:00`); strictly enforced `mchid`, `appid`, and `trade_state === "SUCCESS"` on decrypted webhooks.
- **Testing (`MockProvider`):** Preserved `cancelAtPeriodEnd: false` on already-canceled subscriptions, respected `webhookToleranceSeconds: 0`, trimmed order/refund/subscription IDs consistently with real providers, and mapped malformed signature hex to `signature_invalid`.
