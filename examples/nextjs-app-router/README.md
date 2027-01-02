# Paykeel + Next.js App Router Blueprint

Copy-paste reference template for integrating Paykeel into a **Next.js 15 App Router** application with PostgreSQL — including a zero-sandbox local mock checkout simulator so you can test the entire checkout → signed webhook → idempotent database flow in under 5 minutes.

The example is runnable from this monorepo and uses PostgreSQL for orders, webhook idempotency, ledger entries, subscriptions, entitlements, and risk events. Full architectural walkthrough: [docs/guides/integration.md](../../docs/guides/integration.md).

## Included Files

- `lib/database.ts` — Lazy PostgreSQL `SqlExecutor` wrapper (`getDb()`) plus `setDbForTesting()` for in-memory transactional tests (safe during `next build` without `DATABASE_URL`).
- `lib/session.ts` — WebCrypto HMAC-SHA256 demo session cookie signing/verification (`createSessionCookie`, `getUserIdFromCookie`, `getRequestUserId`) and `constantTimeEqual` helper.
- `lib/paykeel.ts` — Multi-provider `PaymentRouter` via `compactProviders`, server-side `PRODUCT_CATALOG` priced with `parseMoney`, reusable `webhookEventDispatcher`, and dev-only `MockProvider` + `createMockCheckoutServer` factory.
- `lib/billing.ts` — Transactional `processWebhookAtomically` (deduplication, ledger posting, entitlement granting, subscription sync, refunds, risk events) and `reconcileStalePendingOrders`.
- `app/api/channels/route.ts` — Returns configured payment channels (`router.listChannels()`) for the checkout UI.
- `app/api/checkout/route.ts` — User-scoped checkout creation that saves a pending order before contacting a provider, saves provider IDs after creation, and preserves unknown-write orders for reconciliation.
- `app/api/webhooks/[provider]/route.ts` — Verified webhook endpoint that atomically deduplicates and updates order, ledger, entitlement, subscription, refund, and risk state.
- `app/api/orders/[orderId]/route.ts` — Authenticated polling endpoint that reads local order and entitlement state for its owner.
- `app/api/reconcile/route.ts` — Bearer-authenticated (`RECONCILE_AUTH_TOKEN`) endpoint that reconciles stale pending orders against upstream provider state.
- `app/api/dev/session/route.ts` — Development-only signed demo cookie (`GET` and `POST`, disabled with `404` in production). Replace this route with the application's authentication provider.
- `app/api/dev/paykeel/[...slug]/route.ts` — Local visual mock checkout simulator (`GET`/`POST /api/dev/paykeel/...`), strictly gated behind `NODE_ENV !== "production" && PAYKEEL_MOCK === "true"`, dispatching signed webhooks in-process to `app/api/webhooks/[provider]/route.ts` (zero loopback deadlocks).
- `app/page.tsx` & `app/checkout-cards.tsx` — Product catalog formatted with `formatMoney()` and channel selector backed by `/api/channels`.
- `app/checkout/return/page.tsx` — Browser return page that polls `/api/orders/[orderId]` instead of trusting gateway redirects.
- `schema.postgres.sql` — PostgreSQL schema (`orders`, `webhook_events`, `ledger_entries`, `risk_events`, `subscriptions`, `entitlements`) with `BIGINT` minor units and unique deduplication constraints.
- `test/nextjs.test.ts` — Vitest integration suite using an in-memory transactional `SqlExecutor`.

## Quick Setup (Copy Into Your Next.js App)

1. Install `paykeel` in your Next.js app:

   ```bash
   pnpm add paykeel
   ```

2. Copy `lib/*`, `app/api/**`, and `schema.postgres.sql` into your Next.js project (adjust relative import paths or switch to `@/lib/...`).

3. Start PostgreSQL and apply `schema.postgres.sql`.

4. Start with zero merchant accounts using the built-in mock checkout simulator:

   ```bash
   # .env.local
   NEXT_PUBLIC_APP_URL=http://localhost:3000
   DATABASE_URL=postgres://postgres:postgres@localhost:5432/paykeel_example
   PAYKEEL_SESSION_SECRET=replace-with-at-least-32-random-characters
   RECONCILE_AUTH_TOKEN=replace-with-cron-reconcile-bearer-token
   PAYKEEL_MOCK=true
   ```

   Sign in as the local demo user and create a test order:

   ```bash
   curl -i -c /tmp/paykeel-cookies.txt -X POST http://localhost:3000/api/dev/session

   curl -b /tmp/paykeel-cookies.txt -X POST http://localhost:3000/api/checkout \
     -H "Content-Type: application/json" \
     -d '{"sku":"pro_monthly_usd","channel":"mock","customerEmail":"dev@example.com"}'
   ```

   Open the returned `checkoutUrl` (`/api/dev/paykeel/checkout/ord_...`) in your browser to simulate payment success, idempotent webhook replay, failure, expiration, refund, and dispute events.

5. Run `pnpm --filter @paykeel/example-nextjs-app-router dev` from the monorepo root. The browser page offers a local demo sign-in and mock checkout. Configure provider keys and set `PAYKEEL_MOCK=false` to create real checkouts. Replace demo sign-in with the application's authentication bridge before production.

## Reconciliation

The checkout route leaves an order pending when Paykeel reports `isWriteUnknown`, preserving its `orderId` for lookup. `reconcileStalePendingOrders` in `lib/billing.ts` scans stale `pending` orders, checks upstream state via `router.getOrder`, applies settled orders through `processWebhookAtomically` (preventing double-crediting if a webhook already arrived), and closes expired pending orders when supported by the provider.

Trigger reconciliation from a cron job or scheduler using `RECONCILE_AUTH_TOKEN`:

```bash
curl -X POST http://localhost:3000/api/reconcile \
  -H "Authorization: Bearer $RECONCILE_AUTH_TOKEN"
```
