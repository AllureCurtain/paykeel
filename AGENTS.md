# AGENTS.md — Paykeel AI Coding Agent Integration & Contributor Guide

Paykeel (`paykeel`) is an MIT-licensed, edge-native, zero-Node-dependency TypeScript unified payment SDK built exclusively on Web Standard APIs (`fetch` + `crypto.subtle`). It runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+.

## 1. Subpath Imports (Tree-Shakeable)

Always import only the subpaths required by the target application:

- `paykeel` / `paykeel/core`: `createPaymentClient`, `PaymentError`, `isPaymentError`, `normalizeMoney`, `assertMinorUnitAmount`, unified TypeScript types.
- `paykeel/stripe`: `createStripeProvider`, `STRIPE_CAPABILITIES`
- `paykeel/creem`: `createCreemProvider`, `CREEM_CAPABILITIES`
- `paykeel/alipay`: `createAlipayProvider`, `ALIPAY_CAPABILITIES`, `fenToYuan`, `yuanToFen`, `formatAlipayCstTimestamp`
- `paykeel/wechat`: `createWechatPayProvider`, `WECHATPAY_CAPABILITIES`
- `paykeel/adapters`: `createWebhookHandler`, `createHonoWebhookHandler`, `createTanStackWebhookHandler`, `createNextWebhookHandler`
- `paykeel/testing`: `MockProvider`, `signMockWebhook`, `createMockWebhookRequest`

> **Strict Boundary:** Never import `@paykeel/core/internal` in application code. WebCrypto primitives are internal to `@paykeel/*` packages.

## 2. Five Mandatory Financial & Runtime Invariants

When integrating or extending Paykeel, NEVER violate these invariants:

1. **Integer Minor Currency Units Only:** Every monetary value (`Money`) MUST be a positive safe integer in minor units (`{ amount: 1990, currency: "USD" }` for `$19.90`, `{ amount: 1990, currency: "CNY" }` for `¥19.90`). Never pass floats (`19.9`). (`money` and `subject` may be omitted for catalog-driven `productId` checkouts on Stripe and Creem; whenever supplied, `money` is still strictly validated.)
2. **Check `provider.capabilities` Before Calling Optional Features:** Subscriptions and customer billing portals are supported on `stripe` and `creem`, NOT on `alipay` or `wechat`. Refunds (`refund` and `getRefund`) and `closeOrder` are NOT supported on `creem`. Unsupported methods throw `PaymentError` with `code === "unsupported"`. Also note `cancelAtPeriodEnd: boolean` is decoupled from terminal `status === "canceled"`.
3. **Never Auto-Retry `isWriteUnknown` Mutations:** When `createCheckout`, `refund`, `closeOrder`, or `cancelSubscription` throws `PaymentError` with `code === "network_error"` and `isWriteUnknown === true`, upstream state is indeterminate. Query `provider.getOrder(...)` or `provider.getRefund(...)` first before retrying with the SAME `orderId` / `refundId`.
4. **Pass Untouched `Request` to Webhook Verification:** Never call `await request.json()` before `verifyAndParseWebhook(request)` or `createWebhookHandler(...)`. Signatures are verified on exact raw wire bytes prior to JSON parsing or AES-256-GCM decryption.
5. **Idempotent Downstream Ledger Settlement:** Paykeel verifies authenticity and normalizes events, while your database layer MUST deduplicate by `(event.provider, event.eventId)` in an atomic transaction before granting credits or entitlements.

## 3. Offline Testing Playbook for AI Agents (`paykeel/testing`)

Never require live payment credentials to test application billing logic. Use `MockProvider` to run deterministic offline integration tests:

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

- Zero `node:*` imports, zero `Buffer`, zero `process.*`, and zero external npm runtime `dependencies` are enforced by `scripts/check-edge-purity.mjs`.
- Always run `pnpm run check` (runs Biome lint/format, builds ESM + `.d.ts` via `tsdown`, runs `tsc --noEmit` across all packages and examples, scans edge purity, runs Vitest on both Node.js and real Cloudflare `workerd` without `nodejs_compat`, runs the direct `dist/` ESM smoke test, verifies packed tarballs with `publint --strict` and `attw`, and runs `wrangler deploy --dry-run`).
