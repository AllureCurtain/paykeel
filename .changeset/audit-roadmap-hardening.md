---

"@paykeel/core": minor
"@paykeel/provider-stripe": minor
"@paykeel/provider-creem": minor
"@paykeel/provider-alipay": minor
"@paykeel/provider-wechat": minor
"@paykeel/adapters": minor
"@paykeel/testing": minor
"paykeel": minor
---

Hardening and production-readiness follow-up across the SDK and Cloudflare Worker example: atomic D1 webhook deduplication/ledger batching with bounded local fallback, default `redirect: "error"` and streaming `maxResponseBytes` cap on `edgeFetchRaw`, Stripe `2026-11-18.endive` + `basil+` invoice dual-path parsing + subscription refunds + `refund.updated`/`refund.failed` de-duplication, strict WeChat refund webhook/header handling, typed `providerOptions`/`quantity`/`requestId`/`PaymentError.toJSON()`/currency exponent helpers, per-instance WebCrypto key stores with stricter DER/X.509 validation, Alipay/Creem protocol edge hardening, AST-based edge purity check, Valibot schemas in the Worker example, and expanded CI/release/security automation.
