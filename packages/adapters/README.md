# @paykeel/adapters

Zero-dependency Web Standard, Hono, TanStack Start, Next.js App Router, and Node.js / Express / Fastify webhook adapters for [Paykeel](https://github.com/AllureCurtain/paykeel).

## Features

- Preserves unmodified raw wire bytes for cryptographic signature verification.
- Enforces configurable `maxBodyBytes` (default `1 MiB`; set `0` to disable; automatically coordinates with a provider's configured `maxWebhookBodyBytes` when omitted) with streaming byte counting and HTTP `413` rejection on oversized payloads.
- Returns provider-compliant ACK/error payloads:
  - Alipay: plain-text `"success"` / `"failure"`.
  - WeChat Pay APIv3: JSON `{ code: "SUCCESS", message: "OK" }` / `{ code: "FAIL", message }`.
  - Stripe, Creem, and others: JSON `{ received: true }` / `{ received: false, code, message }`.
- Sanitizes public HTTP error responses while passing full error objects to `onError`.
- Safely acknowledges ignored valid-signature events (`code === "unsupported"`) with HTTP 200 (or custom `ignoredResponse`) and isolates optional `onIgnored` hook failures so valid ignored events are still acknowledged cleanly.
- Multi-provider webhook routers (`createWebhookRouter`, `createHonoWebhookRouter`, `createTanStackWebhookRouter`, `createNextWebhookRouter`, `createNodeWebhookRouter`) dispatch dynamic channel routes (e.g. `/api/webhooks/pay/:provider`) to the matching provider:
  - Supports route `params` extraction across Hono (`c.req.param(...)`), TanStack Start (`params`), Next.js App Router (both synchronous and Next.js 15+ async `Promise<params>`), and Express / Fastify (`req.params.provider` / `req.params.channel`), falling back to the trailing URL path segment.
  - Returns sanitized HTTP `404` for unknown channels and propagates provider-compliant `500` / error responses (passing full errors to `onError`) without leaking internal configuration details.
- **Node.js / Express / Fastify / Koa / NestJS adapter (`createNodeWebhookHandler`, `createNodeWebhookRouter`):**
  - 100% pure Web Standard (`NodeIncomingMessageLike` / `NodeServerResponseLike` structural types, zero `node:*` imports and zero `Buffer`).
  - Reads raw bytes from `req.rawBody`, `express.raw()` (`Uint8Array` `req.body`), or the async-iterable request stream directly.
  - Detects streams already drained by `express.json()` and fails deterministically with a clear `PaymentError("validation")` pointing to `express.raw({ type: "*/*" })` or route-mounting order.

## Node.js / Express Example

```ts
import express from "express";
import { createNodeWebhookRouter } from "paykeel/adapters";

const app = express();

// Mount webhook route BEFORE app.use(express.json()) so raw wire bytes stay intact
app.post(
  "/api/webhooks/pay/:provider",
  createNodeWebhookRouter({
    providers: paymentRouter,
    onEvent: async (event, _req, providerKey) => {
      console.log(providerKey, event.type, event.orderId);
    },
  }),
);

app.use(express.json());
```
