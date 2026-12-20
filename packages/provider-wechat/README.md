# @paykeel/provider-wechat

Edge-native WeChat Pay APIv3 provider for [Paykeel](https://github.com/AllureCurtain/paykeel), built strictly on Web Standard `fetch` and `crypto.subtle` (RSA-SHA256 + AEAD_AES_256_GCM, supporting both WeChat Pay Public Key `PUB_KEY_ID_...` and legacy X.509 platform certificate PEMs) with zero runtime dependencies.

## Install

```bash
pnpm add paykeel
# or: npm install paykeel
```

To import the standalone provider package directly instead of the `paykeel/wechat` subpath:

```bash
pnpm add @paykeel/core @paykeel/provider-wechat
```

## Usage

```ts
import { createPaymentClient } from "paykeel";
import { createWechatPayProvider } from "paykeel/wechat";

const wechat = createPaymentClient(
  createWechatPayProvider({
    appId: env.WECHAT_APP_ID,
    mchId: env.WECHAT_MCH_ID,
    mchSerialNo: env.WECHAT_MCH_SERIAL_NO,
    privateKey: env.WECHAT_PRIVATE_KEY,
    apiV3Key: env.WECHAT_API_V3_KEY,
    wechatpayPublicKey: env.WECHAT_PUBLIC_KEY,
    wechatpayPublicKeyId: env.WECHAT_PUBLIC_KEY_ID,
    defaultNotifyUrl: "https://example.com/api/webhooks/pay/wechat",
  }),
);
```

Direct provider-package import:

```ts
import { createPaymentClient } from "@paykeel/core";
import { createWechatPayProvider } from "@paykeel/provider-wechat";
```

See the full WeChat Pay guide in [docs/providers/wechat.md](https://github.com/AllureCurtain/paykeel/blob/main/docs/providers/wechat.md).
