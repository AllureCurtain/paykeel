# Creem 渠道接入与密钥配置指南（`paykeel/creem`）

`@paykeel/provider-creem`（或 `paykeel/creem`）直连 Creem Merchant-of-Record 官方 REST API，支持测试网关（`test-api.creem.io`）与生产网关（`api.creem.io`）自动切换及 `creem-signature` HMAC-SHA256 原始字节验签。

## 所需密钥配置

1. **`apiKey`**：在 Creem Dashboard -> **Settings -> API Keys** 生成（测试环境前缀通常为 `creem_test_...`，生产环境为 `creem_live_...` 或 `creem_...`）。
2. **`webhookSecret`**：在 Creem Dashboard -> **Developers / Webhooks** 创建回调端点（路径如 `/api/webhooks/pay/creem`），获取 Signing Secret。
3. **`productId`**：Creem 采用商品目录驱动（Catalog-driven）结账模式，`createCheckout` 必须传入在 Creem 后台创建好的 `prod_...` 商品 ID。

## 初始化示例

```ts
import { createPaymentClient } from "paykeel";
import { createCreemProvider } from "paykeel/creem";

const creem = createPaymentClient(
  createCreemProvider({
    apiKey: env.CREEM_API_KEY,
    webhookSecret: env.CREEM_WEBHOOK_SECRET,
    mode: "test", // "test" | "live"
  }),
);
```

## 能力边界与注意事项

- **无需伪造定价与回跳字段**：
  - `createCheckout` 只需 `orderId` 与 `productId`，无需传入占位的 `money` 或 `subject`（若仍传入 `money`，SDK 仍会严格校验其为正整数最小货币单位）。
  - `createPortalSession` 只需 `customerId`，`returnUrl` 为可选（Creem 账单门户接口不使用 `returnUrl`）。
- **能力声明（`CREEM_CAPABILITIES`）**：
  - 支持：`checkoutModes: ["redirect"]`、`oneTimePayment: true`、`subscription: true`、`customerPortal: true`。
  - 显式门控：`closeOrder: false`、`refund: false`（`closeOrder`、`refund` 与 `getRefund` 均会抛出 `PaymentError { code: "unsupported" }`）。
  - 在 Creem 商户后台发起退款后，Creem 会推送 `refund.created` Webhook：Paykeel 会检查 `object.status`（`failed`/`canceled` -> `refund.failed`，`pending` -> 忽略并返回 200，其余 -> `refund.succeeded`）。
- **环境字段映射**：Creem API 与 Webhook 载荷中的 `mode` 字段返回 `"prod" | "test" | "sandbox"`，Paykeel 内部已自动将 `"prod"` 对齐校验为 `"live"`、将 `"sandbox"` 对齐校验为 `"test"`，严防测试回调串入生产账本。
- **查单同时支持 `ch_...` 与 `tran_...`**：`getOrder({ providerOrderId })` 传入结账会话 ID（`ch_...` / `chk_...`）时查询 `GET /v1/checkouts`，传入 Webhook 归一化给出的交易 ID（`tran_...`）时自动查询 `GET /v1/transactions` 并归一化退款状态与 `refundedAmount`。
- **待支付查单金额说明**：Creem `GET /v1/checkouts` 在订单处于 `pending` 状态时不会返回 `order` 对象（`product` 仅返回商品 ID 字符串），因此 `getOrder()` 在未支付阶段返回 `money: { amount: 0, currency: "USD" }`，待结账完成后返回实际订单金额与币种（避免额外请求 `/v1/products`）。
- **订阅首付防重复入账说明**：用户首次完成订阅结账时，Creem 会同时推送 `checkout.completed`（含 `object.subscription` / `recurring` 标记）与 `subscription.paid`（首付及每次续费均推送）。与 Stripe 保持一致，Paykeel 会将订阅类 `checkout.completed` 显式忽略（`unsupported`，由适配器返回 HTTP 200），使一次性付款由 `checkout.completed` 唯一驱动、订阅首付及续费由 `subscription.paid` 唯一驱动，同时避免免费试用期产生 `$0` 的误报 `payment.succeeded`。
