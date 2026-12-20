# @paykeel/provider-stripe

Edge-native Stripe provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (HMAC-SHA256) with zero runtime dependencies.

## Install

```bash
pnpm add paykeel
# or: npm install paykeel
```

To import the standalone provider package directly instead of the `paykeel/stripe` subpath:

```bash
pnpm add @paykeel/core @paykeel/provider-stripe
```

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

Direct provider-package import:

```ts
import { createPaymentClient } from "@paykeel/core";
import { createStripeProvider } from "@paykeel/provider-stripe";
```

See the full Stripe guide in [docs/providers/stripe.md](https://github.com/AllureCurtain/paykeel/blob/main/docs/providers/stripe.md).
