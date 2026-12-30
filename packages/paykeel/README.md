# Paykeel

[![CI](https://github.com/AllureCurtain/paykeel/actions/workflows/ci.yml/badge.svg)](https://github.com/AllureCurtain/paykeel/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/paykeel.svg)](https://www.npmjs.com/package/paykeel)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](https://github.com/AllureCurtain/paykeel/blob/main/LICENSE)

Edge-native, zero-Node-dependency TypeScript unified payment SDK built exclusively on Web Standard APIs (`fetch` + `crypto.subtle`), connecting directly to official payment APIs:

- **Global providers:** Stripe (`paykeel/stripe`), Creem (`paykeel/creem`)
- **China direct providers:** Alipay OpenAPI V3 (`paykeel/alipay`), WeChat Pay APIv3 (`paykeel/wechat`)
- **Framework webhook adapters:** Web Standard, Hono, TanStack Start, Next.js App Router, Node.js / Express / Fastify (`paykeel/adapters`)
- **Zero-sandbox local testing & AI Agent harness:** `MockProvider` + visual Mock Checkout simulator (`createMockCheckoutServer`) + signed WebCrypto webhook generator (`paykeel/testing`)

New to Paykeel? Start with the [15-Minute Integration Guide](docs/guides/integration.md) or explore the [Next.js App Router example](examples/nextjs-app-router) and [Cloudflare Worker example](examples/cloudflare-worker).

## Installation

```bash
pnpm add paykeel
# or: npm install paykeel
# or: bun add paykeel
# or: deno add npm:paykeel
```

The umbrella `paykeel` package exposes tree-shakeable subpaths (`paykeel/core`, `paykeel/stripe`, `paykeel/creem`, `paykeel/alipay`, `paykeel/wechat`, `paykeel/adapters`, `paykeel/testing`). Each package is also published individually as `@paykeel/core`, `@paykeel/provider-*`, `@paykeel/adapters`, and `@paykeel/testing` for direct standalone imports.

## Core Design Principles

1. **100% Web Standard Runtime:** Zero `node:*` imports, zero `Buffer`, zero `process.env`, zero external npm runtime dependencies. Runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+. CI exercises Node.js 20/22/24, real Cloudflare `workerd` (without `nodejs_compat`), Deno, and Bun.
2. **Integer Minor Units Only:** All monetary amounts use positive safe integers in minor units, eliminating floating-point precision bugs. (`money` and `subject` may be omitted for catalog-driven `productId` checkouts on Stripe and Creem.) Minor-unit exponents differ by ISO 4217 currency — never assume every currency is `÷100`; use `getCurrencyExponent(currency)` or `CURRENCY_EXPONENTS` when converting display prices:

   | Exponent | Example currencies                                                                                                    | Example                                                                                             |
   | -------- | --------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
   | `0`      | `BIF`, `CLP`, `DJF`, `GNF`, `ISK`, `JPY`, `KMF`, `KRW`, `PYG`, `RWF`, `UGX`, `UYI`, `VND`, `VUV`, `XAF`, `XOF`, `XPF` | `{ amount: 100, currency: "JPY" }` = `¥100` (not `¥1.00`)                                           |
   | `2`      | `USD`, `CNY`, `EUR`, `GBP` (default)                                                                                  | `{ amount: 1990, currency: "USD" }` = `$19.90`; `{ amount: 1990, currency: "CNY" }` = `¥19.90`      |
   | `3`      | `BHD`, `IQD`, `JOD`, `KWD`, `LYD`, `OMR`, `TND`                                                                       | `{ amount: 1000, currency: "KWD" }` = `1.000 KWD`; `{ amount: 100, currency: "BHD" }` = `0.100 BHD` |
   | `4`      | `CLF`, `UYW`                                                                                                          | `{ amount: 10000, currency: "CLF" }` = `1.0000 CLF`                                                 |

   ```ts
   import { CURRENCY_EXPONENTS, formatMinorUnits, formatMoney, getCurrencyExponent, parseMoney } from "paykeel";
   getCurrencyExponent("JPY"); // 0
   getCurrencyExponent("KWD"); // 3
   parseMoney("19.99", "USD"); // { amount: 1999, currency: "USD" }
   formatMoney({ amount: 1999, currency: "USD" }); // "$19.99"
   formatMinorUnits({ amount: 1000, currency: "KWD" }); // "1.000"
   ```

3. **Explicit Capability Gating:** Every provider exposes a frozen `capabilities` matrix; unsupported operations fail deterministically with `PaymentError` (`code === "unsupported"`).
4. **Never Auto-Retry Payment Writes:** Mutating calls (`createCheckout`, `refund`, `closeOrder`, `cancelSubscription`) never retry automatically on network or response-body timeout; they throw `PaymentError` (`code === "network_error"`, `isWriteUnknown === true`) so business logic reconciles via `getOrder()` or `getRefund()` first. Outbound requests reject 30x redirects by default (`redirect: "error"`), stream responses under a 4 MiB cap, and support explicit `redirect` / `maxResponseBytes` overrides on `edgeFetchRaw`.
5. **Raw-Byte Webhook Verification First:** `verifyAndParseWebhook` verifies signatures against unmodified wire bytes before JSON parsing or `AEAD_AES_256_GCM` decryption.

## Provider Extensions, Multi-Provider Routing & Key Rotation

- **Multi-provider routing (`createPaymentRouter`, `compactProviders` & `createWebhookRouter`):**
  - `createPaymentRouter(compactProviders({ stripe, creem, alipay, wechat }), { defaultProvider: "stripe" })` from `paykeel` / `paykeel/core` strips unconfigured (`undefined`/`null`) providers, validates every registered provider, exposes `.capabilities(provider?)`, `.listChannels()`, and `.listEligibleChannels({ paymentType?, checkoutMode? })` (for filtering compatible checkout buttons by one-time/subscription and redirect/qrcode/h5/jsapi), and dispatches `createCheckout`, `getOrder`, `closeOrder`, `refund`, `getRefund`, `getSubscription`, `cancelSubscription`, `resumeSubscription`, `updateSubscription`, `createPortalSession`, and `verifyAndParseWebhook` by provider key.
- **Zero-dependency QR code renderer (`renderQrSvg` & `encodeQrMatrix`):**
  - Render `session.qrCodeUrl` (WeChat Pay Native, Alipay precreate, or HTTPS URLs) directly on Edge Workers or in React with `renderQrSvg(url, { size, margin, darkColor, lightColor, title, ecc })` or inspect raw modules with `encodeQrMatrix(url, { ecc })` from `paykeel` / `paykeel/core` (ISO/IEC 18004 Byte-mode Versions 1–10, zero external dependencies).
  - `createWebhookRouter`, `createHonoWebhookRouter`, `createTanStackWebhookRouter`, `createNextWebhookRouter`, and `createNodeWebhookRouter` (plus `createNodeWebhookHandler` for Express/Fastify — pure Web Standard, zero `node:*`/`Buffer`, with `express.json()` consumed-stream detection) from `paykeel/adapters` mount dynamic `/webhooks/:provider` endpoints while preserving each gateway's native ACK format (`"success"` for Alipay, `{ code: "SUCCESS", message: "OK" }` for WeChat Pay, `{ received: true }` for Stripe/Creem).
- **Typed webhook event dispatcher (`createWebhookEventDispatcher`):**
  - Dispatch all 11 narrowed webhook event types cleanly with `createWebhookEventDispatcher(handlers)` / `dispatchWebhookEvent(event, handlers)` from `paykeel` / `paykeel/core`, and distinguish subscription payments from one-time payments via `isSubscriptionPaymentEvent(event)`.
- **Offline config diagnostics (`diagnose*Config` & `verifyRsaKeyPair`):**
  - Run `diagnoseStripeConfig`, `diagnoseCreemConfig`, `diagnoseAlipayConfig`, `diagnoseWechatConfig`, and `verifyRsaKeyPair` at startup with zero network calls to catch key-prefix, `mode`, PEM, or URL misconfigurations before live traffic hits.
- **Zero-sandbox local visual checkout (`createMockCheckoutServer`):**
  - Mount `createMockCheckoutServer` from `paykeel/testing` in local dev to render an interactive HTML checkout page (`GET /checkout/:orderId`) and trigger signed `complete`, `fail`, `expire`, `replay`, `refund`, `dispute`, and `fraud` webhooks directly against your real local webhook handler.
- **Zero-downtime secret & public key rotation:**
  - `StripeProviderConfig.webhookSecret`, `CreemProviderConfig.webhookSecret`, `AlipayProviderConfig.alipayPublicKey` (both synchronous V3 `alipay-signature` responses and asynchronous RSA2 webhooks), and `MockProviderOptions.webhookSecret` accept `string | readonly string[]` (`[currentKey, previousKey]`); WeChat Pay supports `additionalPublicKeys`.
- **Typed `providerOptions` escape hatch (whitelist-validated):**
  - `providerOptions.stripe`: `trialDays`, `allowPromotionCodes`, `automaticTax`, `invoiceCreation` (one-time checkouts only, maps to `invoice_creation.enabled`), `locale`, `integrationIdentifier` (exact static string without random suffix, max 200 chars, `[A-Za-z0-9_.-]`).
  - `providerOptions.creem`: `discountCode`.
  - `providerOptions.alipay`: `target` (`"page" | "wap"`), `disablePayChannels` (the legacy `metadata.alipay_target` remains accepted but is stripped from `passback_params`).
  - `providerOptions.wechat`: `h5Info` (`type`, `wapUrl`, `wapName`, `appName`, `appUrl`, `packageName`, H5 mode only).
  - Unknown option keys or options for another provider are rejected with `validation`.
- **`quantity?: number`** (positive safe integer, default `1`): mapped to Stripe line-item `quantity` and Creem `units`; Alipay and WeChat reject `quantity > 1` with `validation` (encode the total in `money.amount`).
- **Upstream `requestId`:** result objects and `PaymentError` carry `requestId` extracted from `Stripe-Request-Id`, `Wechatpay-Request-Id`, `Alipay-Trace-Id`, `Request-Id`, or `X-Request-Id` when present. `PaymentError.toJSON()` omits `raw` so `JSON.stringify(err)` is safe for logs while `err.raw` remains available for explicit debugging.
- **Webhook risk events & provider caveats:** normalized `WebhookEventType` includes `dispute.created`, `dispute.closed`, and `fraud.warning` (mapped from Stripe `charge.dispute.*` / `radar.early_fraud_warning.created`, Creem `dispute.created`, and offline `MockProvider.createRiskEvent(...)`). Alipay ignores async `TRADE_FINISHED` webhooks by default (`unsupported`, adapter ACKs `"success"` 200) to prevent 3-month delayed double-crediting after `TRADE_SUCCESS` (opt in via `acceptTradeFinished: true` for legacy non-refundable contracts; `getOrder()` still maps `TRADE_FINISHED` to `"succeeded"`). Stripe auto-synthesizes `Idempotency-Key` only for `createCheckout`, `refund`, and `closeOrder` (not `createPortalSession` or `cancelSubscription`) and requires explicit `mode` when given an unrecognized `apiKey` prefix.

## Provider Capability Matrix

| Capability                                  | Stripe (`paykeel/stripe`) | Creem (`paykeel/creem`) | Alipay V3 (`paykeel/alipay`) | WeChat Pay V3 (`paykeel/wechat`) |
| ------------------------------------------- | ------------------------- | ----------------------- | ---------------------------- | -------------------------------- |
| `checkoutModes`                             | `redirect`                | `redirect`              | `qrcode`, `redirect`         | `qrcode`, `jsapi`, `h5`          |
| `oneTimePayment`                            | Yes                       | Yes                     | Yes                          | Yes                              |
| `subscription`                              | Yes                       | Yes                     | No (`unsupported`)           | No (`unsupported`)               |
| `resumeSubscription` / `updateSubscription` | Yes                       | Yes                     | No (`unsupported`)           | No (`unsupported`)               |
| `customerPortal`                            | Yes                       | Yes                     | No (`unsupported`)           | No (`unsupported`)               |
| `refund` / `getRefund`                      | Yes                       | No (`unsupported`)      | Yes                          | Yes                              |
| `closeOrder`                                | Yes                       | No (`unsupported`)      | Yes                          | Yes                              |
| `quantity > 1`                              | Yes                       | Yes                     | No (`validation`)            | No (`validation`)                |
| `webhookVerify`                             | `hmac-sha256`             | `hmac-sha256`           | `rsa-sha256`                 | `rsa-sha256+aes-256-gcm`         |

## Quickstart

```ts
import { createPaymentClient } from "paykeel";
import { createHonoWebhookHandler } from "paykeel/adapters";
import { createWechatPayProvider } from "paykeel/wechat";

const wechat = createPaymentClient(
  createWechatPayProvider({
    appId: env.WECHAT_APP_ID,
    mchId: env.WECHAT_MCH_ID,
    mchSerialNo: env.WECHAT_MCH_SERIAL_NO,
    privateKey: env.WECHAT_PRIVATE_KEY, // PKCS#8 or PKCS#1 PEM / bare Base64 / escaped \n
    apiV3Key: env.WECHAT_API_V3_KEY,
    wechatpayPublicKey: env.WECHAT_PUBLIC_KEY, // SPKI / PKCS#1 / X.509 CERTIFICATE PEM / bare Base64
    wechatpayPublicKeyId: env.WECHAT_PUBLIC_KEY_ID, // PUB_KEY_ID_...
    requireResponseSignature: true,
    defaultNotifyUrl: `${env.PUBLIC_ORIGIN}/api/webhooks/pay/wechat`,
  }),
);

// 1. Create Native QR checkout (¥19.90 = 1990 fen)
const session = await wechat.createCheckout({
  orderId: "ord_20261217_001",
  money: { amount: 1990, currency: "CNY" },
  subject: "Pro Annual Plan",
  mode: "qrcode",
});
console.log(session.requestId); // upstream Wechatpay-Request-Id when present

// 2. Mount verified + AES-256-GCM decrypted webhook in one line (Hono / Cloudflare Workers)
app.post(
  "/api/webhooks/pay/wechat",
  createHonoWebhookHandler({
    provider: wechat,
    onEvent: async (event) => {
      // Deduplicate by (event.provider, event.eventId) in an atomic DB transaction and credit user
    },
    onError: (error) => {
      // Inspect full diagnostic error internally; HTTP response is automatically sanitized
      console.error(error);
    },
  }),
);
```

## Monorepo Layout

```text
paykeel/
├── packages/
│   ├── core/             # @paykeel/core — Unified contracts, createPaymentClient, edgeFetchRaw, error model, internal WebCrypto
│   ├── provider-stripe/  # @paykeel/provider-stripe — Pure fetch + HMAC-SHA256 Stripe REST provider
│   ├── provider-creem/   # @paykeel/provider-creem — Pure fetch + HMAC-SHA256 Creem REST provider
│   ├── provider-alipay/  # @paykeel/provider-alipay — Pure fetch + RSA2 Alipay OpenAPI V3 provider
│   ├── provider-wechat/  # @paykeel/provider-wechat — Pure fetch + RSA-SHA256 + AES-256-GCM WeChat Pay APIv3 provider
│   ├── adapters/         # @paykeel/adapters — Zero-dep Web Standard / Hono / TanStack Start / Next.js / Node.js (Express/Fastify) webhook helpers
│   ├── testing/          # @paykeel/testing — Offline MockProvider, createMockCheckoutServer visual simulator & HMAC webhook signer
│   └── paykeel/          # paykeel — Tree-shakeable aggregator (./core, ./stripe, ./creem, ./alipay, ./wechat, ./adapters, ./testing)
├── examples/
│   ├── cloudflare-worker/ # Zero-nodejs_compat Cloudflare Worker + Hono + Valibot + D1 atomic ledger example (schema.sql included)
│   └── nextjs-app-router/ # Next.js App Router multi-provider checkout + webhook + local Mock Checkout simulator example
├── docs/
│   ├── guides/
│   │   ├── integration.md
│   │   ├── cloudflare-waf.md
│   │   └── sandbox-testing.md
│   └── providers/{stripe,creem,alipay,wechat}.md
├── scripts/
│   ├── check-edge-purity.mjs
│   ├── check-packages.mjs
│   ├── check-ts5-consumer.mjs
│   ├── test-dist-smoke.mjs
│   └── sandbox/{stripe,creem,alipay,wechat}.mjs
├── AGENTS.md             # AI Coding Agent integration & offline testing guide
├── llms.txt              # Compact LLM documentation index
├── SECURITY.md           # Vulnerability disclosure & security invariants
├── CONTRIBUTING.md       # Contributor guide & repository rules
└── CHANGELOG.md          # Release history
```

## Verification Commands

```bash
pnpm run check          # Full CI gate: lint, build, typecheck, edge purity, Node & workerd tests, dist smoke, publint/attw, wrangler dry-run
pnpm run lint:fix       # Auto-fix Biome formatting and lint rules
pnpm run test           # Unit test suite on Node.js
pnpm run test:workers   # Real Cloudflare workerd runtime suite (without nodejs_compat)
pnpm run test:coverage  # V8 coverage report
pnpm run test:dist      # Direct Node ESM smoke test against built dist/ outputs
pnpm run check:packages # Packed tarball verification via publint --strict and attw (esm-only) + root/package README sync
pnpm run check:ts5      # Downstream TypeScript 5.x consumer type-check against built .d.ts files
pnpm run check:example  # Cloudflare Worker dry-run bundle via Wrangler
```

CI additionally runs the `dist/` smoke suite on Deno and Bun, plus CodeQL and Dependabot checks.

## Live Sandbox Verification

| Provider                             | Verification Status                                              | Verified Flows                                                                                                                                                                                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stripe** (`paykeel/stripe`)        | Live Test Mode / Sandbox verified on Cloudflare `workerd`        | One-time & subscription Checkout, `getOrder` (`cs_`/`pi_`/`in_`), `closeOrder`, partial/full `refund` (`cs_` subscription invoice resolution), `getRefund`, `getSubscription`, `cancelSubscription`, live `createPortalSession`, live `Stripe-Signature` webhooks incl. dispute/fraud events |
| **Creem** (`paykeel/creem`)          | Live Test Mode verified on Cloudflare `workerd`                  | One-time & recurring subscription Checkout, `getOrder` (`ch_...` & `tran_...`), live `creem-signature` webhooks (with recurring `checkout.completed` ignored so `subscription.paid` credits once), `getSubscription`, live Customer Portal, scheduled & immediate `cancelSubscription`       |
| **Alipay V3** (`paykeel/alipay`)     | Live Open Platform Sandbox verified on Cloudflare `workerd`      | `alipay.trade.page.pay` / `wap.pay` browser payment, `alipay.trade.precreate` QR + `closeOrder`, live RSA2-signed `TRADE_SUCCESS` & refund async notifications (`passback_params` metadata round-trip + `"success"` ack), partial & full `refund`, `getRefund`, `getOrder`                   |
| **WeChat Pay V3** (`paykeel/wechat`) | Offline Node.js & `workerd` verified (live merchant E2E pending) | RSA-SHA256 signing/verification, Public Key & X.509 certificate extraction, `AEAD_AES_256_GCM` decryption, Native/JSAPI/H5/refund/close flows (live 1-fen merchant-account E2E pending business `mch_id`; see sandbox checklist)                                                             |

See [docs/guides/sandbox-testing.md](docs/guides/sandbox-testing.md) and `.env.sandbox.example` for runnable real-gateway smoke tests across all four providers.
