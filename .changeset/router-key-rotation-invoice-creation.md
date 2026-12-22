---

"@paykeel/core": minor
"@paykeel/provider-stripe": minor
"@paykeel/provider-creem": minor
"@paykeel/provider-alipay": minor
"@paykeel/adapters": minor
"@paykeel/testing": minor
"paykeel": minor
---

Add multi-provider payment & webhook routing (`createPaymentRouter`, `createWebhookRouter`, `createHonoWebhookRouter`, `createTanStackWebhookRouter`, `createNextWebhookRouter`), zero-downtime webhook secret and public key rotation (`string | readonly string[]`) across Stripe, Creem, Alipay, and `MockProvider`, and `providerOptions.stripe.invoiceCreation` for one-time Stripe PDF invoice generation.
