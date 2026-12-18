# Paykeel

Edge-native, zero-Node-dependency TypeScript unified payment SDK built exclusively on Web Standard APIs (`fetch` + `crypto.subtle`), connecting directly to official payment APIs:

- **Global providers:** Stripe (`paykeel/stripe`), Creem (`paykeel/creem`)
- **China direct providers:** Alipay OpenAPI V3 (`paykeel/alipay`), WeChat Pay APIv3 (`paykeel/wechat`)
- **Framework webhook adapters:** Web Standard, Hono, TanStack Start, Next.js App Router (`paykeel/adapters`)
- **Offline testing & AI Agent harness:** `MockProvider` + signed WebCrypto webhook generator (`paykeel/testing`)

## Core Design Principles

1. **100% Web Standard Runtime:** Zero `node:*` imports, zero `Buffer`, zero `process.env`, zero external npm runtime dependencies. Runs natively on Cloudflare Workers (without `nodejs_compat`), Vercel Edge, Deno, Bun, and Node.js 20+.
2. **Integer Minor Units Only:** All monetary amounts use positive safe integers in minor units (`{ amount: 1990, currency: "USD" }` or `{ amount: 1990, currency: "CNY" }`), eliminating floating-point precision bugs. (`money` and `subject` may be omitted for catalog-driven `productId` checkouts on Stripe and Creem.)
3. **Explicit Capability Gating:** Every provider exposes a frozen `capabilities` matrix; unsupported operations fail deterministically with `PaymentError` (`code === "unsupported"`).
4. **Never Auto-Retry Payment Writes:** Mutating calls (`createCheckout`, `refund`, `closeOrder`, `cancelSubscription`) never retry automatically on network or response-body timeout; they throw `PaymentError` (`code === "network_error"`, `isWriteUnknown === true`) so business logic reconciles via `getOrder()` or `getRefund()` first.
5. **Raw-Byte Webhook Verification First:** `verifyAndParseWebhook` verifies signatures against unmodified wire bytes before JSON parsing or `AEAD_AES_256_GCM` decryption.

## Provider Capability Matrix

| Capability             | Stripe (`paykeel/stripe`) | Creem (`paykeel/creem`) | Alipay V3 (`paykeel/alipay`) | WeChat Pay V3 (`paykeel/wechat`) |
| ---------------------- | ------------------------- | ----------------------- | ---------------------------- | -------------------------------- |
| `checkoutModes`        | `redirect`                | `redirect`              | `qrcode`, `redirect`         | `qrcode`, `jsapi`, `h5`          |
| `oneTimePayment`       | Yes                       | Yes                     | Yes                          | Yes                              |
| `subscription`         | Yes                       | Yes                     | No (`unsupported`)           | No (`unsupported`)               |
| `customerPortal`       | Yes                       | Yes                     | No (`unsupported`)           | No (`unsupported`)               |
| `refund` / `getRefund` | Yes                       | No (`unsupported`)      | Yes                          | Yes                              |
| `closeOrder`           | Yes                       | No (`unsupported`)      | Yes                          | Yes                              |
| `webhookVerify`        | `hmac-sha256`             | `hmac-sha256`           | `rsa-sha256`                 | `rsa-sha256+aes-256-gcm`         |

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
    privateKey: env.WECHAT_PRIVATE_KEY, // PKCS#8 or PKCS#1 PEM / bare Base64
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

// 2. Mount verified + AES-256-GCM decrypted webhook in one line (Hono / Cloudflare Workers)
app.post(
  "/api/webhooks/pay/wechat",
  createHonoWebhookHandler({
    provider: wechat,
    onEvent: async (event) => {
      // Deduplicate by (event.provider, event.eventId) and credit user account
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
│   ├── adapters/         # @paykeel/adapters — Zero-dep Web Standard / Hono / TanStack Start / Next.js webhook helpers
│   ├── testing/          # @paykeel/testing — Offline MockProvider & HMAC webhook signer
│   └── paykeel/          # paykeel — Tree-shakeable aggregator (./core, ./stripe, ./creem, ./alipay, ./wechat, ./adapters, ./testing)
├── examples/
│   └── cloudflare-worker/ # Zero-nodejs_compat Cloudflare Worker + Hono 4-provider example
├── docs/
│   ├── guides/
│   │   ├── cloudflare-waf.md
│   │   └── sandbox-testing.md
│   └── providers/{stripe,creem,alipay,wechat}.md
├── scripts/
│   ├── check-edge-purity.mjs
│   ├── check-packages.mjs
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
pnpm run check:packages # Packed tarball verification via publint --strict and attw (esm-only)
pnpm run check:example  # Cloudflare Worker dry-run bundle via Wrangler
```

## Live Sandbox Verification

| Provider                             | Verification Status                                         | Verified Flows                                                                                                                                                                                                                                                                         |
| ------------------------------------ | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Stripe** (`paykeel/stripe`)        | Live Test Mode verified on Cloudflare `workerd`             | One-time & subscription Checkout, `getOrder`, `closeOrder`, partial/full `refund`, `getRefund`, `getSubscription`, `cancelSubscription`, live `createPortalSession`, live `Stripe-Signature` webhooks                                                                                  |
| **Creem** (`paykeel/creem`)          | Live Test Mode verified on Cloudflare `workerd`             | One-time & recurring subscription Checkout, `getOrder` (`ch_...` & `tran_...`), live `creem-signature` webhooks (with recurring `checkout.completed` ignored so `subscription.paid` credits once), `getSubscription`, live Customer Portal, scheduled & immediate `cancelSubscription` |
| **Alipay V3** (`paykeel/alipay`)     | Live Open Platform Sandbox verified on Cloudflare `workerd` | `alipay.trade.page.pay` browser payment, `alipay.trade.precreate` QR + `closeOrder`, live RSA2-signed `TRADE_SUCCESS` & refund async notifications (`passback_params` metadata round-trip + `"success"` ack), partial & full `refund`, `getRefund`, `getOrder`                         |
| **WeChat Pay V3** (`paykeel/wechat`) | Offline Node.js & `workerd` verified                        | RSA-SHA256 signing/verification, Public Key & X.509 certificate extraction, `AEAD_AES_256_GCM` decryption, Native/JSAPI/H5/refund/close flows (live merchant-account E2E pending business `mch_id`)                                                                                    |

See [docs/guides/sandbox-testing.md](docs/guides/sandbox-testing.md) and `.env.sandbox.example` for runnable real-gateway smoke tests across all four providers.
