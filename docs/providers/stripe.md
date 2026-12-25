# Stripe 渠道接入与密钥配置指南（`paykeel/stripe`）

`@paykeel/provider-stripe`（或 `paykeel/stripe`）直接通过标准 `fetch` 与 WebCrypto `HMAC-SHA256` 对接 Stripe 官方 REST API，零 `stripe` npm 包依赖。默认 API 版本为 **`2026-11-18.endive`**。

## 所需密钥配置（最小权限受限密钥 `rk_*` + 独立 Sandbox）

1. **`apiKey`**：在 Stripe Dashboard -> **Developers -> API keys** 优先创建**最小权限受限密钥（Restricted Key）**：
   - 测试/Sandbox 环境：`rk_test_...`（或临时使用 `sk_test_...`）
   - 生产环境：`rk_live_...`（或临时使用 `sk_live_...`）
   - 推荐按需仅授予以下最小权限（Dashboard 中的实际权限名称可能随版本略有差异）：
     - **Checkout Sessions**：读/写（`createCheckout`、`getOrder`、`closeOrder`）
     - **PaymentIntents**：读/写（`getOrder`、`closeOrder` 取消、解析账单支付）
     - **Charges**：读（展开 `latest_charge`、退款目标与已退金额）
     - **Invoices**：读（订阅首付与 `in_...` 查单/退款解析）
     - **Refunds**：读/写（`refund`、`getRefund`）
     - **Subscriptions**：读/写（`getSubscription`、`cancelSubscription`、`resumeSubscription`、`updateSubscription`）
     - **Customers**：读/写（`createPortalSession` 及订阅客户解析）
     - **Billing Portal Sessions**：写（`createPortalSession`）
   - 生产与测试请使用**独立的 Stripe Sandboxes**（`https://dashboard.stripe.com/sandboxes`）而非共享旧 Test Mode 数据，避免测试数据/Webhook 与生产配置混淆。
2. **`webhookSecret`**：在 **Developers -> Webhooks** 添加回调端点（路径如 `/api/webhooks/pay/stripe`），订阅以下事件并复制签名密钥 `whsec_...`：
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `invoice.paid` / `invoice.payment_failed`
   - `customer.subscription.created` / `customer.subscription.updated` / `customer.subscription.deleted`
   - `refund.created` / `refund.updated` / `refund.failed`（唯一退款事件源，携带精确的 `refundId`、`providerRefundId` 与单笔退款金额）
   - `charge.dispute.created` / `charge.dispute.closed`（归一化为 `dispute.created` / `dispute.closed`）
   - `radar.early_fraud_warning.created`（归一化为 `fraud.warning`，需启用 Stripe Radar）
3. **`integrationIdentifier`**（可选）：调用 `checkout.sessions.create` 时作为 `integration_identifier` 发送的静态标识（默认 `"paykeel"`）。SDK **按原样发送该静态字符串，不会追加随机后缀**（确保 Edge 环境下相同 `Idempotency-Key` 重试请求体完全确定一致），并校验其长度不超过 **200 个字符**且仅包含 `[A-Za-z0-9_.-]`。
4. **`mode` 与密钥前缀校验**：当 `apiKey` 为无法识别的非标准前缀（非 `sk_test_`/`rk_test_`/`sk_live_`/`rk_live_`）且未显式传入 `mode` 时，SDK 会直接抛出 `validation` 错误，防止静默跳过 `livemode` 环境校验。

> **Stripe Tax 税务注册地避坑提示：** 当启用 `providerOptions.stripe.automaticTax: true`（映射为 `automatic_tax: { enabled: true }`）时，必须先在 Stripe Dashboard -> **Tax -> Registrations**（或经 Registrations API）配置有效的税务注册地。若未配置注册地，Stripe 不会报错，而是会**静默按 `$0` 税额**结账。上线自动计税前请务必核对注册地与商品 tax code。

## 初始化示例

```ts
import { createPaymentClient } from "paykeel";
import { createStripeProvider } from "paykeel/stripe";

const stripe = createPaymentClient(
  createStripeProvider({
    apiKey: env.STRIPE_SECRET_KEY, // 推荐 rk_test_... / rk_live_...
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    mode: "live", // 可选："test" | "live"；非标准密钥前缀必须显式指定
    integrationIdentifier: "acme-billing", // 可选静态标识，<=200 字符 [A-Za-z0-9_.-]
  }),
);
```

## 关键行为说明

- **金额单位与目录商品**：统一使用整数最小货币单位（如美元美分 `{ amount: 1999, currency: "USD" }` 表示 `$19.99`）。若传入已有 Stripe Price ID（`productId: "price_..."`），可省略 `money` 与 `subject`。注意零/三/四小数货币：`JPY`/`KRW`/`VND` 无小数（`100` 即 `¥100`/`₩100`/`₫100`），`BHD`/`KWD`/`OMR` 为 3 位小数（`1000` 即 `1.000 KWD`），`CLF`/`UYW` 为 4 位小数；可用 `getCurrencyExponent(currency)` 查询 ISO 4217 小数位数，切勿一律按 `÷100` 换算。
- **数量与类型安全渠道参数**：
  - `CreateCheckoutInput.quantity`（正整数，默认 `1`）映射为 `line_items[0].quantity`。
  - `providerOptions.stripe` 支持且仅支持：`trialDays`（正整数，仅订阅模式，映射 `subscription_data.trial_period_days`）、`allowPromotionCodes`（布尔，映射 `allow_promotion_codes`）、`automaticTax`（布尔，映射 `automatic_tax: { enabled }`，启用前请核对税务注册地）、`invoiceCreation`（布尔，仅单次付款模式，映射 `invoice_creation: { enabled }` 以自动开具 PDF 发票）、`locale`（非空字符串）、`integrationIdentifier`（按单覆盖静态标识，不追加随机后缀，<=200 字符且仅限 `[A-Za-z0-9_.-]`）。未知键会被白名单校验拒绝。
- **幂等保护（核心写操作自动生成 + 255 字节上限）**：
  - 自动默认幂等键**仅应用于**：`createCheckout` -> `paykeel:checkout:${orderId}`、`refund` -> `paykeel:refund:${refundId}`、`closeOrder` -> `paykeel:closeOrder:${id}`。
  - `createPortalSession`、`cancelSubscription`、`resumeSubscription` 与 `updateSubscription` **不会自动合成默认幂等键**（避免 24 小时内返回已过期的 Billing Portal 会话，或吞掉取消后又恢复的重复生命周期变更）；调用方仍可按需显式传入 `idempotencyKey`。
  - 所有写操作的显式 `idempotencyKey` 均会校验为非空字符串且不超过 Stripe 的 **255 UTF-8 字节**限制。
- **订阅恢复与升降配（`resumeSubscription` / `updateSubscription`）**：
  - `resumeSubscription({ subscriptionId, idempotencyKey? })`：调用 `POST /v1/subscriptions/{id}` 设置 `cancel_at_period_end: false`，撤销期末取消并恢复续费。
  - `updateSubscription({ subscriptionId, productId?, quantity?, subscriptionItemId?, prorationBehavior?, metadata?, idempotencyKey? })`：支持变更 Price ID（`productId`）、席位数量（`quantity`）、按比例计费策略（`prorationBehavior`: `"create_prorations" | "always_invoice" | "none"` 映射为 `proration_behavior`）及 `metadata`，以单次原子 `POST /v1/subscriptions/{id}` 提交。
  - 当传入 `productId` 或 `quantity` 且省略 `subscriptionItemId` 时，SDK 会先调用 `GET /v1/subscriptions/{id}` 自动解析唯一的 `si_...` 条目；若订阅包含多个 item 则抛出 `validation` 要求显式传入 `subscriptionItemId`。若已传入 `subscriptionItemId` 或仅更新 `metadata`，则直接跳过 `GET` 请求。
- **离线配置诊断（`diagnoseStripeConfig`）**：可从 `paykeel` 或 `paykeel/core` 调用 `diagnoseStripeConfig(config)` 在启动前零网络预检配置——检查 `apiKey` 前缀（`rk_*` 通过、`sk_*` 告警建议使用最小权限受限密钥）、`mode` 与密钥前缀一致性、`webhookSecret`（`whsec_` 前缀）、`baseUrl` 与 `integrationIdentifier`。
- **查单与关单兼容**：
  - `getOrder` 支持 `cs_...`（Checkout Session）、`pi_...`（PaymentIntent）与 `in_...`（Invoice）；`closeOrder` 支持 `cs_...` 与 `pi_...`。
  - 同时兼容 `basil`+ 新版 Invoice（`invoice.payments.data[].payment.payment_intent` / `.charge`）与旧版顶层 `invoice.payment_intent` / `invoice.charge` 双路径解析；必要时会对订阅/发票单补发 `GET /v1/invoices/{id}?expand[]=payments.data.payment.payment_intent`（严格遵守 Stripe 最多 4 层 expand 限制），并在需要时再请求 `GET /v1/payment_intents/{id}?expand[]=latest_charge`。
  - `getOrder({ providerOrderId: "in_..." })` 对未支付/失败的发票使用 `amount_due` 作为订单金额。
  - 订阅 Checkout Session 的 `session.payment_intent` 为 `null` 时，`getOrder({ providerOrderId: "cs_..." })` 会自动解析 `session.invoice` 下的支付引用来计算 `refundedAmount`、`paidAt` 与 `subscriptionId`。
  - `requires_payment_method` 仅在存在 `last_payment_error` 时映射为 `failed`；`payment_status === "no_payment_required"` 映射为 `succeeded`；`paidAt` 优先取自展开的 `latest_charge.created` 或 `invoice.status_transitions.paid_at`。
- **退款与退款对账**：
  - `refund({ providerOrderId })` 支持 `pi_...`、`ch_...`、`cs_...` 与 `in_...`；订阅 `cs_...` 且无 `payment_intent` 时自动通过 Invoice 解析底层 `pi_...` / `ch_...` 再发起退款；无法解析时给出明确 `validation` 错误。
  - 调用 `getRefund({ providerRefundId: "re_..." })` 可查询单笔退款状态，完成 `isWriteUnknown` 对账闭环。
- **退款事件防双发**：`refund.updated` 仅在状态跃迁且结果为 `succeeded`（-> `refund.succeeded`）或 `canceled`（-> `refund.failed`）时映射；`failed` 状态由独立的 `refund.failed` 事件映射，避免 Stripe 同时发送 `refund.updated` 与 `refund.failed`（不同 `evt_` ID）导致下游两次触发。
- **请求追踪与安全日志**：所有结果对象在响应含 `Stripe-Request-Id` 时附带 `requestId`；`PaymentError` 同样携带 `requestId`，且 `PaymentError.toJSON()` 默认**排除 `raw`**，可直接 `JSON.stringify(err)` 记录日志而不会泄露完整上游报文（调试时仍可显式读取 `err.raw`）。
- **新版本 API 订阅周期兼容**：读取订阅 `currentPeriodStart` / `currentPeriodEnd` 时，自动兼容 `basil` 及更新 API 版本将周期字段移至 `items.data[0]` 的结构。
- **零停机密钥轮换**：`webhookSecret` 支持传入单个密钥字符串或密钥数组 `[currentSecret, previousSecret]`，且 Webhook 验签原生支持同一 `Stripe-Signature` 请求头中包含多个 `v1=...` 签名，平滑兼容多端点迁移与 Stripe 滚动轮换密钥窗口。
- **防重复入账说明**：
  - **订阅首付**：`checkout.session.completed`（`mode: "subscription"` 或 `"setup"`）被显式忽略（`unsupported`，适配器返回 HTTP 200），一次性付款由 `checkout.session.completed` 唯一驱动、订阅首付/续费由 `invoice.paid` 唯一驱动。
  - **发票历史事件**：仅将 `invoice.paid` 映射为 `payment.succeeded`，历史事件 `invoice.payment_succeeded` 被显式忽略（`unsupported`）。
  - **单笔退款**：仅以 `refund.created` / `refund.updated`（仅状态跃迁）/ `refund.failed` 作为退款事件源；无状态跃迁的 `refund.updated` 与旧版 `charge.refunded` 均被忽略。
