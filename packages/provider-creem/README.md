# @paykeel/provider-creem

Edge-native Creem Merchant-of-Record provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (HMAC-SHA256) with zero runtime dependencies.

## Install

```bash
pnpm add paykeel
# or: npm install paykeel
```

To import the standalone provider package directly instead of the `paykeel/creem` subpath:

```bash
pnpm add @paykeel/core @paykeel/provider-creem
```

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

Direct provider-package import:

```ts
import { createPaymentClient } from "@paykeel/core";
import { createCreemProvider } from "@paykeel/provider-creem";
```

See the full Creem guide in [docs/providers/creem.md](https://github.com/AllureCurtain/paykeel/blob/main/docs/providers/creem.md).
