# @paykeel/core

Edge-native core contracts, error model, money helpers, typed webhook dispatching, offline config diagnostics, multi-provider routing, and WebCrypto internals for [Paykeel](https://github.com/AllureCurtain/paykeel).

## Installation

For application code, prefer installing the umbrella package `paykeel` and importing from `paykeel` or `paykeel/core`:

```bash
pnpm add paykeel
```

## Exports

- **Client & Router:** `createPaymentClient`, `createPaymentRouter`, `compactProviders`, `router.listChannels()`, `PaymentRouter`, `PaymentChannelDescriptor`
- **Money Helpers:** `parseMoney`, `formatMinorUnits`, `formatMoney`, `FormatMoneyOptions`, `normalizeMoney`, `assertMinorUnitAmount`, `normalizeCurrency`, `CURRENCY_EXPONENTS`, `getCurrencyExponent`
- **Typed Webhook Dispatch:** `createWebhookEventDispatcher`, `dispatchWebhookEvent`, `isSubscriptionPaymentEvent`, `WebhookEventHandlers`, `WebhookEventHandler`, `TypedWebhookEvent`, and all 11 narrowed event types (`PaymentSucceededWebhookEvent`, `PaymentFailedWebhookEvent`, `PaymentClosedWebhookEvent`, `RefundSucceededWebhookEvent`, `RefundFailedWebhookEvent`, `DisputeCreatedWebhookEvent`, `DisputeClosedWebhookEvent`, `FraudWarningWebhookEvent`, `SubscriptionActiveWebhookEvent`, `SubscriptionUpdatedWebhookEvent`, `SubscriptionCanceledWebhookEvent`)
- **Offline Config Diagnostics:** `verifyRsaKeyPair`, `diagnoseStripeConfig`, `diagnoseCreemConfig`, `diagnoseAlipayConfig`, `diagnoseWechatConfig`, `ConfigDiagnosticResult`, `DiagnosticCheck`, `DiagnosticLevel`
- **Subscription Lifecycle & Contracts:** `PaymentProvider` (including `resumeSubscription` & `updateSubscription`), `ResumeSubscriptionInput`, `UpdateSubscriptionInput`, `ProrationBehavior`, `ProviderOptions`, `CheckoutSession`, `PaymentOrder`, `RefundResult`, `GetRefundInput`, `Subscription`, `NormalizedWebhookEvent`
- **Errors & HTTP/Webhook Primitives:** `PaymentError` (with `requestId` and `PaymentError.toJSON()` excluding `raw` by default), `isPaymentError`, `PAYMENT_ERROR_CODES`, `extractRawWebhook`, `extractRequestId`, `edgeFetch`, `edgeFetchRaw`, capability helpers
- **Internal (`@paykeel/core/internal`):** Internal WebCrypto (`rsaSignSha256`, `rsaVerifySha256`, `hmacSha256Sign`, `hmacSha256Verify`, `aes256GcmDecrypt`, `createCryptoKeyStore`, `clearWebCryptoKeyCache`) and encoding helpers shared across official `@paykeel/*` packages. **Do not import `@paykeel/core/internal` in application code.**

## Quick Examples

```ts
import {
  compactProviders,
  createPaymentRouter,
  createWebhookEventDispatcher,
  diagnoseStripeConfig,
  formatMinorUnits,
  formatMoney,
  parseMoney,
} from "paykeel";

// 1. Exact decimal <-> integer minor-unit conversion (zero floating-point drift)
const money = parseMoney("19.90", "USD"); // { amount: 1990, currency: "USD" }
formatMinorUnits(money); // "19.90"
formatMoney(money, { locale: "en-US" }); // "$19.90"

// 2. Typed webhook event dispatcher
const dispatch = createWebhookEventDispatcher({
  "payment.succeeded": async (event) => {
    console.log("Paid:", event.orderId, event.amount);
  },
  "subscription.canceled": async (event) => {
    console.log("Canceled:", event.subscriptionId);
  },
});

// 3. Offline config preflight (catches swapped RSA keys, bad prefixes, non-32-byte apiV3Key)
const diag = await diagnoseStripeConfig({
  apiKey: env.STRIPE_API_KEY,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET,
});
if (!diag.ok) console.error(diag.checks);

// 4. Conditional provider registration + frontend channel discovery
const router = createPaymentRouter(compactProviders({ stripe, alipay: undefined }));
const channels = router.listChannels(); // [{ key: "stripe", provider: "stripe", capabilities }]
```

## Runtime Guarantees

- Zero `node:*` imports, zero `Buffer`, zero `process.*`, zero external runtime npm dependencies.
- Runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+.
