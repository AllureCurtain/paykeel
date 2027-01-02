# Paykeel Cloudflare Worker example

The worker includes a server-priced catalogue, order persistence, verified webhooks, idempotent D1 ledger settlement, entitlement and subscription state, user-owned order and subscription queries, privilege-separated auth, and scheduled pending-order reconciliation.

## Local run

Install dependencies from the monorepo root and copy `.dev.vars.example` to `.dev.vars`. Keep `PAYKEEL_MOCK=true` and set a long `API_AUTH_TOKEN` for admin routes. Apply `schema.sql` to a local D1 database if you want durable settlement. The built-in `/demo` checkout (`POST /demo/checkout`) also works without D1 using bounded in-isolate fallback memory for local development and does not require `API_AUTH_TOKEN`.

Start the worker from the repository root with `pnpm --filter @paykeel/example-cloudflare-worker exec wrangler dev`. Open `/demo`, create a mock checkout, and complete it. The verified event updates `paykeel_orders`, `paykeel_ledger_entries`, and `paykeel_entitlements` / `paykeel_subscriptions` in the same D1 batch, and `/api/orders/mock?orderId=...` reads saved application state for the owner.

## API authentication

Authentication is split into two privilege tiers:

- **Admin / integration routes (`API_AUTH_TOKEN` only):** `GET /api/admin/orders/:channel`, `POST /api/admin/reconcile`, `POST /api/orders/:channel/close`, `POST /api/refunds`, `GET /api/refunds/:channel`, `GET /api/subscriptions/:channel/:subscriptionId`, `POST /api/subscriptions/:channel/:subscriptionId/{cancel,resume,update}`, and `POST /api/portal`.
- **User-facing routes (`API_USER_TOKENS` or `API_AUTH_TOKEN`):** `POST /api/checkout`, `GET /api/orders/:channel`, and `GET /api/subscription-status/:subscriptionId`. Caller bearer tokens are matched in constant time against the JSON object in `API_USER_TOKENS` (`{ "<token>": "<userId>" }`) and enforced against stored `user_id` ownership. User tokens are rejected with `401` on all admin routes. When authenticating on user-facing routes with `API_AUTH_TOKEN` outside `PAYKEEL_MOCK=true`, pass `x-paykeel-user-id` to identify the acting user. Replace `API_USER_TOKENS` with your application's trusted session or identity provider before public deployment, and never expose `API_AUTH_TOKEN` to browser code.

Real payment channels require a server-owned `sku` from `src/index.ts`. Client-supplied amounts are used only for the local `mock` channel.

## Reconciliation

When checkout returns `isWriteUnknown: true`, the persisted order remains `pending`. Query the provider (`GET /api/admin/orders/:channel`) or trigger reconciliation before issuing another checkout.

The exported `reconcilePendingOrders(env)` helper (wired to the Worker `scheduled` handler and `POST /api/admin/reconcile`) scans stale `pending` orders (default `15` minutes old, limit `20`), queries upstream `getOrder()`, settles upstream-paid orders idempotently via `recordAtomicWebhookEvent` (`reconcile:succeeded:<orderId>`), syncs `failed`/`closed` orders, and closes expired `pending` orders older than `closeAfterMinutes` (default `60`) when supported by the provider. Keep the D1 webhook batch atomic so provider retries and reconciliation runs remain safe.
