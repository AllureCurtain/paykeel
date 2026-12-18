# @paykeel/provider-creem

Edge-native Creem Merchant-of-Record provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (HMAC-SHA256) with zero runtime dependencies.

## Usage

```ts
import { createPaymentClient } from "paykeel";
import { createCreemProvider } from "paykeel/creem";

const creem = createPaymentClient(
  createCreemProvider({
    apiKey: env.CREEM_API_KEY,
    webhookSecret: env.CREEM_WEBHOOK_SECRET,
  }),
);
```

See the full Creem guide in `docs/providers/creem.md`.
