# Security Policy

## Supported Versions

Paykeel is currently in pre-1.0 development (`0.1.x`). Security fixes are applied to the latest `0.x` release on `main`.

## Reporting a Vulnerability

Because Paykeel handles payment gateway signing, webhook signature verification, and `AEAD_AES_256_GCM` decryption, **please do not report security vulnerabilities in public GitHub issues**.

Instead:

1. Use GitHub **Private Vulnerability Reporting** (Security -> Advisories -> Report a vulnerability) on this repository.
2. Include a clear description, affected package/version, minimal reproduction steps or proof of concept, and potential impact.
3. Do not include live merchant private keys, API keys, or real customer payment data.

We aim to acknowledge reports within 48 hours and coordinate a fix and disclosure timeline promptly.

## Security Invariants for Integrators

- **Never pass parsed JSON to webhook verification.** Always pass the untouched Web Standard `Request` so signatures are verified against exact raw wire bytes before JSON parsing or AES-256-GCM decryption.
- **Keep `onError` logs internal.** `@paykeel/adapters` intentionally returns sanitized public error responses and passes unredacted `PaymentError` details only to `onError`.
- **Configure tenant locks.** Set `mode` on Stripe/Creem, `sellerId` (in addition to mandatory `appId`) on Alipay, and `wechatpayPublicKeyId` (in addition to mandatory `appId` / `mchId`) on WeChat Pay.
- **Require response signatures on China gateways.** Set `requireResponseSignature: true` on Alipay V3 and WeChat Pay V3 in production.
- **Protect management routes.** Never expose `/api/checkout`, `/api/orders/*`, or `/api/refunds/*` without authentication; leave webhook routes unauthenticated at the middleware layer so they rely solely on cryptographic signature verification.
- **Deduplicate webhook events atomically.** Record `(event.provider, event.eventId)` inside the same database transaction that grants credits or updates subscription state.
