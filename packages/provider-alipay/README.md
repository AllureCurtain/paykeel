# @paykeel/provider-alipay

Edge-native Alipay OpenAPI V3 provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (RSA2 / SHA256withRSA, supporting PKCS#1, PKCS#8, SPKI, and X.509 certificate PEMs) with zero runtime dependencies.

## Install

```bash
pnpm add paykeel
# or: npm install paykeel
```

To import the standalone provider package directly instead of the `paykeel/alipay` subpath:

```bash
pnpm add @paykeel/core @paykeel/provider-alipay
```

## Usage

```ts
import { createPaymentClient } from "paykeel";
import { createAlipayProvider } from "paykeel/alipay";

const alipay = createPaymentClient(
  createAlipayProvider({
    appId: env.ALIPAY_APP_ID,
    privateKey: env.ALIPAY_PRIVATE_KEY,
    alipayPublicKey: env.ALIPAY_PUBLIC_KEY,
    sellerId: env.ALIPAY_SELLER_ID,
    defaultNotifyUrl: "https://example.com/api/webhooks/pay/alipay",
  }),
);
```

Direct provider-package import:

```ts
import { createPaymentClient } from "@paykeel/core";
import { createAlipayProvider } from "@paykeel/provider-alipay";
```

See the full Alipay guide in [docs/providers/alipay.md](https://github.com/AllureCurtain/paykeel/blob/main/docs/providers/alipay.md).
