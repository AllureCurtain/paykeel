# Creem 渠道接入与密钥配置指南（`paykeel/creem`）

`@paykeel/provider-creem`（或 `paykeel/creem`）直连 Creem Merchant-of-Record 官方 REST API，支持测试网关（`test-api.creem.io`）与生产网关（`api.creem.io`）自动切换及 `creem-signature` HMAC-SHA256 原始字节验签。

## 所需密钥配置

1. **`apiKey`**：在 Creem Dashboard -> **Settings -> API Keys** 生成（测试环境前缀为 `creem_test_...`，生产环境为 `creem_live_...`）。
   - **未知前缀必须显式指定 `mode`**：若 `apiKey` 既不以 `creem_test_` 也不以 `creem_live_` 开头，且未显式传入 `mode: "test" | "live"`，SDK 会抛出 `PaymentError { code: "validation" }`，**不再静默落入 `live` 生产环境**，防止误用新格式/自定义 key 连到生产。显式 `mode` 与密钥前缀冲突时同样报错。
2. **`webhookSecret`**：在 Creem Dashboard -> **Developers / Webhooks** 创建回调端点（路径如 `/api/webhooks/pay/creem`），获取 Signing Secret。支持传入单个密钥字符串或数组 `[currentSecret, previousSecret]` 以实现零停机密钥轮换。
3. **`productId`**：Creem 采用商品目录驱动（Catalog-driven）结账模式，`createCheckout` 必须传入在 Creem 后台创建好的 `prod_...` 商品 ID。

## 初始化示例

```ts
import { createPaymentClient } from "paykeel";
import { createCreemProvider } from "paykeel/creem";

const creem = createPaymentClient(
  createCreemProvider({
    apiKey: env.CREEM_API_KEY,
    webhookSecret: env.CREEM_WEBHOOK_SECRET,
    mode: "test", // "test" | "live"；标准前缀可自动推断，非标准前缀必须显式传入
  }),
);
```

## 能力边界与注意事项

- **无需伪造定价与回跳字段**：
  - `createCheckout` 只需 `orderId` 与 `productId`，无需传入占位的 `money` 或 `subject`（若仍传入 `money`，SDK 仍会严格校验其为正整数最小货币单位）。
  - `createPortalSession` 只需 `customerId`，`returnUrl` 为可选（Creem 账单门户接口不使用 `returnUrl`）。
- **数量与类型安全渠道参数**：
  - `CreateCheckoutInput.quantity`（正整数，默认 `1`）映射为 Creem `units`。
  - `providerOptions.creem` 支持且仅支持 `discountCode`（非空字符串，自动 trim 后映射 `discount_code`）；未知键会被白名单校验拒绝。
- **幂等与重试说明（不使用 `Idempotency-Key` 头）**：
  - Creem 的 `/v1/checkouts` 并不按 `Idempotency-Key` 请求头做服务端幂等去重，Paykeel **不发送**该未文档化请求头，而是把 `orderId` 写入请求体 `request_id` 供关联查询。
  - 若创建结账超时（`isWriteUnknown`），请先通过 `getOrder({ providerOrderId: "ch_..." })` 或按 `request_id` 核对，或接受重试可能生成新的 checkout session；不要假设重发同一 `orderId` 会被 Creem 服务端去重。
- **能力声明（`CREEM_CAPABILITIES`）**：
  - 支持：`checkoutModes: ["redirect"]`、`oneTimePayment: true`、`subscription: true`、`customerPortal: true`。
  - 显式门控：`closeOrder: false`、`refund: false`（`closeOrder`、`refund` 与 `getRefund` 均会抛出 `PaymentError { code: "unsupported" }`）。
  - 在 Creem 商户后台发起退款后，Creem 会推送 `refund.created` Webhook：Paykeel 会检查 `object.status`（`failed`/`canceled` -> `refund.failed`，`pending` -> 忽略并返回 200，其余 -> `refund.succeeded`）。
  - 争议事件 `dispute.created` 映射为统一事件 `dispute.created`；其他未映射事件会以 `unsupported` 拒绝（适配器返回 200 并可按需走 `onIgnored`）。
- **订阅恢复与升降配（`resumeSubscription` / `updateSubscription`）**：
  - `resumeSubscription({ subscriptionId })`：调用 `POST /v1/subscriptions/{id}/resume`（空 JSON 请求体 `{}`）恢复订阅。
  - `updateSubscription({ subscriptionId, productId?, quantity?, subscriptionItemId?, prorationBehavior? })`：
    - **不支持 `metadata` 更新**：传入 `metadata` 会抛出 `PaymentError { code: "unsupported" }`。
    - **方案升级与席位数量变更需分开调用**：传入 `productId` 调用 `POST /v1/subscriptions/{id}/upgrade`（请求体 `{ product_id, update_behavior? }`）；传入 `quantity` 调用 `POST /v1/subscriptions/{id}`（请求体 `{ items: [{ id, units }], update_behavior? }`），若省略 `subscriptionItemId` 会先 `GET /v1/subscriptions?subscription_id={id}` 自动解析单一条目，多条目订阅需显式传入 `subscriptionItemId`。同时传入 `productId` 与 `quantity` 会抛出 `validation` 错误。
    - **`prorationBehavior` 映射为 Creem `update_behavior`**：`"always_invoice"` -> `"proration-charge-immediately"`、`"create_prorations"` -> `"proration-charge"`、`"none"` -> `"proration-none"`。
- **离线配置诊断（`diagnoseCreemConfig`）**：可从 `paykeel` 或 `paykeel/core` 调用 `diagnoseCreemConfig(config)` 进行零网络启动前预检，校验 `apiKey` 前缀（`creem_test_` / `creem_live_`）、`mode` 一致性、`webhookSecret` 与 `baseUrl`。
- **环境字段映射**：Creem API 与 Webhook 载荷中的 `mode` 字段返回 `"prod" | "test" | "sandbox"`，Paykeel 内部已自动将 `"prod"` 对齐校验为 `"live"`、将 `"sandbox"` 对齐校验为 `"test"`，严防测试回调串入生产账本。
- **查单 ID 前缀校验**：
  - `getOrder({ providerOrderId })` 传入结账会话 ID（`ch_...` / `chk_...`）时查询 `GET /v1/checkouts`，传入交易 ID（`tran_...`）时自动查询 `GET /v1/transactions` 并归一化退款状态与 `refundedAmount`。
  - 传入 `ord_...`（Creem Order ID）或无法识别的前缀会直接抛出清晰的 `validation` 错误，而不会把错误 ID 透传给上游换来晦涩 404/400。
- **待支付查单金额占位说明**：Creem `GET /v1/checkouts` 在订单处于 `pending` 状态时不会返回 `order` 对象（`product` 仅返回商品 ID 字符串），因此 `getOrder()` 在未支付阶段可能返回占位值 `money: { amount: 0, currency: "USD" }`；若 `product` 为已展开对象则按 `price * units` 推导。待结账完成后返回实际订单金额与币种。**切勿将 pending 占位金额用于对账/记账**，请改查 `tran_...` 交易或等待 `checkout.completed` / `subscription.paid` Webhook。
- **Webhook 重放窗口**：可选配置 `webhookToleranceSeconds`（**默认 `0` 表示禁用**，以兼容延迟重试）。配置为正数后，SDK 会基于已验签的 `created_at` 校验时间戳；若开启窗口但 `created_at` 缺失或格式非法，会抛出 `signature_invalid`。
- **订阅首付防重复入账说明**：用户首次完成订阅结账时，Creem 会同时推送 `checkout.completed`（含 `object.subscription` / `recurring` 标记）与 `subscription.paid`（首付及每次续费均推送）。与 Stripe 保持一致，Paykeel 会将订阅类 `checkout.completed` 显式忽略（`unsupported`，由适配器返回 HTTP 200），使一次性付款由 `checkout.completed` 唯一驱动、订阅首付及续费由 `subscription.paid` 唯一驱动，同时避免免费试用期产生 `$0` 的误报 `payment.succeeded`。
- **请求追踪与安全日志**：结果对象与 `PaymentError` 在响应存在 `Request-Id` / `X-Request-Id` 等头时附带 `requestId`；`PaymentError.toJSON()` 默认排除 `raw`，防止敏感上游报文写入日志。
- **币种提示**：Creem 返回的金额为整数最小货币单位；不同币种小数位数不同（`USD`/`EUR`/`CNY` 为 2，`JPY`/`KRW`/`VND` 为 0，`KWD`/`BHD`/`OMR` 为 3，`CLF`/`UYW` 为 4），可用 `getCurrencyExponent(currency)` 查询。
