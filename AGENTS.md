# AGENTS.md — Paykeel AI Coding Agent Integration & Contributor Guide

Paykeel (`paykeel`) is an MIT-licensed, edge-native, zero-Node-dependency TypeScript unified payment SDK built exclusively on Web Standard APIs (`fetch` + `crypto.subtle`). It runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+.

## 1. Subpath Imports (Tree-Shakeable)

Always import only the subpaths required by the target application:

- `paykeel` / `paykeel/core`: `createPaymentClient`, `createPaymentRouter`, `compactProviders`, `PaymentError` (`requestId`, `toJSON()` excluding `raw`), `isPaymentError`, `normalizeMoney`, `assertMinorUnitAmount`, `parseMoney`, `formatMinorUnits`, `formatMoney`, `CURRENCY_EXPONENTS`, `getCurrencyExponent`, `createWebhookEventDispatcher`, `dispatchWebhookEvent`, `isSubscriptionPaymentEvent`, `verifyRsaKeyPair`, `diagnoseStripeConfig`, `diagnoseCreemConfig`, `diagnoseAlipayConfig`, `diagnoseWechatConfig`, `extractRequestId`, `edgeFetchRaw`, unified TypeScript types (including `providerOptions`, `quantity`, `requestId` on results, `PaymentRouter` with `listChannels()`/`resumeSubscription`/`updateSubscription`, `PaymentChannelDescriptor`, `ProrationBehavior`, `WebhookEventHandlers`, and all 11 narrowed webhook event types).
- `paykeel/stripe`: `createStripeProvider`, `STRIPE_CAPABILITIES`
- `paykeel/creem`: `createCreemProvider`, `CREEM_CAPABILITIES`
- `paykeel/alipay`: `createAlipayProvider`, `ALIPAY_CAPABILITIES`, `fenToYuan`, `yuanToFen`, `formatAlipayCstTimestamp`
- `paykeel/wechat`: `createWechatPayProvider`, `WECHATPAY_CAPABILITIES`
- `paykeel/adapters`: `createWebhookHandler`, `createHonoWebhookHandler`, `createTanStackWebhookHandler`, `createNextWebhookHandler`, `createNodeWebhookHandler`, `createWebhookRouter`, `createHonoWebhookRouter`, `createTanStackWebhookRouter`, `createNextWebhookRouter`, `createNodeWebhookRouter` (plus `NodeIncomingMessageLike`, `NodeServerResponseLike`)
- `paykeel/testing`: `MockProvider` (incl. `checkoutBaseUrl`, `getCheckoutRecord`, `listOrders`, `failOrder`, `resumeSubscription`, `updateSubscription`, `createRiskEvent(...)`), `createMockCheckoutServer` (zero-sandbox local visual checkout & webhook simulator), `signMockWebhook`, `createMockWebhookRequest` (supports normalized risk events `dispute.created`, `dispute.closed`, `fraud.warning`)

> **Strict Boundary:** Never import `@paykeel/core/internal` in application code. WebCrypto primitives are internal to `@paykeel/*` packages.

## 2. Five Mandatory Financial & Runtime Invariants

When integrating or extending Paykeel, NEVER violate these invariants:

1. **Integer Minor Currency Units Only:** Every monetary value (`Money`) MUST be a positive safe integer in minor units (`{ amount: 1990, currency: "USD" }` for `$19.90`, `{ amount: 1990, currency: "CNY" }` for `¥19.90`). Never pass floats (`19.9`). (`money` and `subject` may be omitted for catalog-driven `productId` checkouts on Stripe and Creem; whenever supplied, `money` is still strictly validated.) Use `parseMoney("19.99", "USD")` for safe string-to-minor-unit parsing and `formatMoney(money)` / `formatMinorUnits(money)` for display formatting. **Check the ISO 4217 exponent before converting display prices:** `JPY`/`KRW`/`VND` (and other 0-decimal currencies) use exponent `0` so `100` = `¥100`/`₩100`/`₫100` (not `1.00`); `BHD`/`KWD`/`OMR` use exponent `3`; `CLF`/`UYW` use exponent `4`; default is `2`. Use `getCurrencyExponent(currency)` / `CURRENCY_EXPONENTS`.
2. **Check `provider.capabilities` Before Calling Optional Features:** Subscriptions (including `resumeSubscription` and `updateSubscription`) and customer billing portals are supported on `stripe` and `creem`, NOT on `alipay` or `wechat`. Refunds (`refund` and `getRefund`) and `closeOrder` are NOT supported on `creem`. Unsupported methods throw `PaymentError` with `code === "unsupported"`. Also note `cancelAtPeriodEnd: boolean` is decoupled from terminal `status === "canceled"`.
3. **Never Auto-Retry `isWriteUnknown` Mutations:** When `createCheckout`, `refund`, `closeOrder`, `cancelSubscription`, `resumeSubscription`, or `updateSubscription` throws `PaymentError` with `code === "network_error"` and `isWriteUnknown === true`, upstream state is indeterminate. Query `provider.getOrder(...)`, `provider.getRefund(...)`, or `provider.getSubscription(...)` first before retrying with the SAME `orderId` / `refundId`.
4. **Pass Untouched `Request` to Webhook Verification:** Never call `await request.json()` before `verifyAndParseWebhook(request)` or `createWebhookHandler(...)`. On Node.js / Express / Fastify, use `createNodeWebhookHandler` / `createNodeWebhookRouter` (pure Web Standard, zero `node:*`/`Buffer`) mounted BEFORE `express.json()` or any body-parser middleware — if `req.readableEnded` is already true, the adapter rejects the consumed stream instead of silently failing verification. Signatures are verified on exact raw wire bytes prior to JSON parsing or AES-256-GCM decryption.
5. **Idempotent Downstream Ledger Settlement:** Paykeel verifies authenticity and normalizes events, while your database layer MUST deduplicate by `(event.provider, event.eventId)` in an atomic transaction before granting credits or entitlements. Do not use non-atomic `INSERT OR IGNORE` followed by a separate ledger write; on Cloudflare D1 use `env.DB.batch([insertEvent, insertLedger])` and treat a UNIQUE constraint conflict as an already-processed duplicate (HTTP 200). See `examples/cloudflare-worker/schema.sql`.

### Provider Extensions, Quantity & Tracing

- **`quantity?: number`** (positive safe integer, default `1`): mapped to Stripe line-item `quantity` and Creem `units`; Alipay and WeChat reject `quantity > 1` with `validation` (put the total in `money.amount`).
- **Typed `providerOptions`** (whitelisted, unknown keys or other-provider keys fail with `validation`): `stripe` (`trialDays`, `allowPromotionCodes`, `automaticTax`, `invoiceCreation`, `locale`, `integrationIdentifier`), `creem` (`discountCode`), `alipay` (`target`, `disablePayChannels`; deprecated `metadata.alipay_target` still accepted but stripped from `passback_params`), `wechat` (`h5Info`, H5 mode only).
- **Zero-downtime secret & public key rotation:** `StripeProviderConfig.webhookSecret`, `CreemProviderConfig.webhookSecret`, `AlipayProviderConfig.alipayPublicKey`, and `MockProviderOptions.webhookSecret` accept `string | readonly string[]` (`[currentKey, previousKey]`); WeChat Pay supports `additionalPublicKeys`.
- **`requestId`:** result objects and `PaymentError` preserve upstream request/trace IDs (`Stripe-Request-Id`, `Wechatpay-Request-Id`, `Alipay-Trace-Id`, `Request-Id`, `X-Request-Id`). `PaymentError.toJSON()` omits `raw`, so `JSON.stringify(err)` is log-safe; read `err.raw` explicitly when debugging.
- **Routing, Webhook Dispatch & Offline Diagnostics:** Use `compactProviders({ stripe, creem, ... })` with `createPaymentRouter(...)` to register only configured providers and `router.listChannels()` to drive checkout UIs. Use `createWebhookEventDispatcher(handlers)` (or `dispatchWebhookEvent`) with `isSubscriptionPaymentEvent(event)` to handle all 11 narrowed webhook event types cleanly. Run `diagnoseStripeConfig` / `diagnoseCreemConfig` / `diagnoseAlipayConfig` / `diagnoseWechatConfig` (and `verifyRsaKeyPair`) offline at boot to catch key-prefix, mode, PEM, or URL misconfigurations before making network calls.
- **Provider-specific caveats:** WeChat `trade_state: "REFUND"` (mapped to status `"refunded"`) includes **partial** refunds and `refundedAmount` is always `undefined`; reconcile exact refunds via local ledger + `getRefund()` + refund webhooks. Alipay ignores async `TRADE_FINISHED` webhooks by default (`unsupported`, adapter ACKs `"success"` 200) to prevent 3-month delayed double-crediting after `TRADE_SUCCESS` (new `notify_id`), with `acceptTradeFinished: true` opt-in for legacy non-refundable contracts (`getOrder()` still maps `TRADE_FINISHED` to `"succeeded"`); `fund_change: "N"` is `pending` unless `gmt_refund_pay` is present; `webhookToleranceSeconds` defaults to `0`. Creem unknown API key prefixes without explicit `mode` throw `validation`; `getOrder` rejects `ord_...`; pending orders may return placeholder `{ amount: 0, currency: "USD" }` (never use for accounting); `webhookToleranceSeconds` defaults to `0`; Creem `updateSubscription` rejects `metadata` (`unsupported`) and requires separate calls for plan upgrade (`productId` -> `/upgrade`) vs seat quantity (`quantity` -> `/{id}`). Stripe uses API version `2026-11-18.endive`, supports `basil+` invoice payment paths (`expand[]=payments.data.payment.payment_intent`) and `cs_`/`in_` order/refund resolution (`getOrder("in_...")` uses `amount_due` for unpaid/failed invoices), sends `integrationIdentifier` as an exact static string without a random suffix (max 200 chars, `[A-Za-z0-9_.-]`), auto-synthesizes `Idempotency-Key` only for `createCheckout`/`refund`/`closeOrder` (NOT `createPortalSession`, `cancelSubscription`, `resumeSubscription`, or `updateSubscription`), requires explicit `mode` for unrecognized `apiKey` prefixes, and prefers restricted `rk_*` keys + Stripe Sandboxes; when enabling `automaticTax`, configure Stripe Tax registrations first or tax is silently `$0`.

## 3. Offline Testing Playbook for AI Agents (`paykeel/testing`)

Never require live payment credentials to test application billing logic. Use `MockProvider` for deterministic unit/integration tests, or mount `createMockCheckoutServer({ provider: mock, webhookUrl, basePath: "/api/dev/paykeel" })` for a zero-sandbox local visual checkout simulator that serves an interactive HTML checkout page (`GET /checkout/:orderId`) and triggers signed webhooks (`complete`, `fail`, `expire`, `replay`, `refund`, `dispute`, `fraud`) against your real local webhook handler:

```ts
import { createPaymentClient } from "paykeel";
import { createWebhookHandler } from "paykeel/adapters";
import { MockProvider } from "paykeel/testing";

const mock = new MockProvider({
  // Simulate target provider constraints (e.g. Alipay / WeChat without subscriptions)
  capabilities: { checkoutModes: ["qrcode"], subscription: false, customerPortal: false },
});
const client = createPaymentClient(mock);

// 1. Create checkout
const session = await client.createCheckout({
  orderId: "ord_test_1",
  money: { amount: 2900, currency: "CNY" },
  subject: "Credits Pack",
  mode: "qrcode",
});

// 2. Simulate payment settlement + signed webhook delivery
const paidEvent = mock.completeOrder("ord_test_1");
const signedReq = await mock.createSignedWebhookRequest(paidEvent);

const handler = createWebhookHandler({
  provider: client,
  onEvent: async (event) => {
    // Invoke your application's idempotent ledger grant here
  },
});
const res = await handler(signedReq); // HTTP 200

// 3. Fault injection for write-timeout recovery tests
mock.failNext("refund", "network_error"); // throws PaymentError { code: "network_error", isWriteUnknown: true }
```

## 4. Repository Verification Commands (For Contributors)

- Zero `node:*` imports, zero `Buffer`, zero `process.*`, and zero external npm runtime `dependencies` are enforced by `scripts/check-edge-purity.mjs` using the TypeScript Compiler AST (`ts.createSourceFile`), not regex/lexer heuristics.
- Always run `pnpm run check` (runs Biome lint/format, builds ESM + `.d.ts` via `tsdown`, runs `tsc --noEmit` across all packages and examples, scans edge purity, runs Vitest on both Node.js and real Cloudflare `workerd` without `nodejs_compat`, runs the direct `dist/` ESM smoke test, verifies packed tarballs with `publint --strict` and `attw`, and runs `wrangler deploy --dry-run`). Also run `pnpm run check:ts5` for downstream TypeScript 5.x `.d.ts` compatibility. CI additionally runs the smoke suite on Deno and Bun, CodeQL, and Dependabot; root `README.md` must stay byte-identical to `packages/paykeel/README.md` (enforced by `check:packages`).
