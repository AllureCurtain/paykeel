# @paykeel/provider-stripe

Edge-native Stripe provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (HMAC-SHA256) with zero runtime dependencies.

## Usage

```ts
import { createPaymentClient } from "paykeel";
import { createStripeProvider } from "paykeel/stripe";

const stripe = createPaymentClient(
  createStripeProvider({
    apiKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  }),
);
```

See the full Stripe guide in `docs/providers/stripe.md`.
