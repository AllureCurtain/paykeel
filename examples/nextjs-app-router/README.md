# Paykeel + Next.js App Router Blueprint

Copy-paste reference template for integrating Paykeel into a **Next.js 15 App Router** application with PostgreSQL — including a zero-sandbox local mock checkout simulator so you can test the entire checkout → signed webhook → idempotent database flow in under 5 minutes.

> **Note:** This directory intentionally does **not** include a `package.json` so it stays a clean copy-paste blueprint without affecting the monorepo workspace lockfile. Full architectural walkthrough: [docs/guides/integration.md](../../docs/guides/integration.md).

## Included Files

- `lib/paykeel.ts` — Multi-provider `PaymentRouter` via `compactProviders`, server-side `PRODUCT_CATALOG` priced with `parseMoney`, reusable `webhookEventDispatcher`, and dev-only `MockProvider` + `createMockCheckoutServer` factory.
- `app/api/checkout/route.ts` — Server-side checkout creation (`POST /api/checkout`) that resolves prices strictly from `PRODUCT_CATALOG` (never trusting client amounts).
- `app/api/webhooks/[provider]/route.ts` — Multi-provider webhook endpoint (`POST /api/webhooks/:provider`) built with `createNextWebhookRouter` and atomic PostgreSQL transaction scaffolding.
- `app/api/dev/paykeel/[...slug]/route.ts` — Local visual mock checkout simulator (`GET`/`POST /api/dev/paykeel/...`), strictly gated behind `NODE_ENV !== "production" && PAYKEEL_MOCK === "true"`, dispatching signed webhooks in-process to `app/api/webhooks/[provider]/route.ts` (zero loopback deadlocks).
- `schema.postgres.sql` — PostgreSQL schema (`orders`, `webhook_events`, `ledger_entries`, `subscriptions`) with `BIGINT` minor units, unique deduplication constraints, and single-transaction `BEGIN ... COMMIT` reference pattern.

## Quick Setup (Copy Into Your Next.js App)

1. Install `paykeel` in your Next.js app:

   ```bash
   pnpm add paykeel
   ```

2. Copy `lib/paykeel.ts` and the three `app/api/**` route handlers into your Next.js project (adjust relative import paths or switch to `@/lib/paykeel`).

3. Apply `schema.postgres.sql` to your PostgreSQL database, then replace the pseudocode inside `processWebhookAtomically` in `app/api/webhooks/[provider]/route.ts` with your Drizzle / Prisma / `pg` transaction.

4. Start with zero merchant accounts using the built-in mock checkout simulator:

   ```bash
   # .env.local
   NEXT_PUBLIC_APP_URL=http://localhost:3000
   PAYKEEL_MOCK=true
   ```

   Create a test order:

   ```bash
   curl -X POST http://localhost:3000/api/checkout \
     -H "Content-Type: application/json" \
     -d '{"sku":"pro_monthly_usd","channel":"mock","customerEmail":"dev@example.com"}'
   ```

   Open the returned `checkoutUrl` (`/api/dev/paykeel/checkout/ord_...`) in your browser to simulate payment success, idempotent webhook replay, failure, expiration, refund, and dispute events.

5. When ready for real gateways, configure the corresponding environment variables (`STRIPE_*`, `CREEM_*`, `ALIPAY_*`, `WECHAT_*`) and unset `PAYKEEL_MOCK` in production.
