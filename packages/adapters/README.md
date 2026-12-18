# @paykeel/adapters

Zero-dependency Web Standard, Hono, TanStack Start, and Next.js App Router webhook adapters for [Paykeel](https://github.com/AllureCurtain/paykeel).

## Features

- Preserves unmodified raw wire bytes for cryptographic signature verification.
- Enforces configurable `maxBodyBytes` (default `1 MiB`; set `0` to disable; automatically coordinates with a provider's configured `maxWebhookBodyBytes` when omitted) with streaming byte counting and HTTP `413` rejection on oversized payloads.
- Returns provider-compliant ACK/error payloads:
  - Alipay: plain-text `"success"` / `"failure"`.
  - WeChat Pay APIv3: JSON `{ code: "SUCCESS", message: "OK" }` / `{ code: "FAIL", message }`.
  - Stripe, Creem, and others: JSON `{ received: true }` / `{ received: false, code, message }`.
- Sanitizes public HTTP error responses while passing full error objects to `onError`.
- Safely acknowledges ignored valid-signature events (`code === "unsupported"`) with HTTP 200 (or custom `ignoredResponse`) and isolates optional `onIgnored` hook failures so valid ignored events are still acknowledged cleanly.
