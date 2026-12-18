# Stripe 渠道接入与密钥配置指南（`paykeel/stripe`）

`@paykeel/provider-stripe`（或 `paykeel/stripe`）直接通过标准 `fetch` 与 WebCrypto `HMAC-SHA256` 对接 Stripe 官方 REST API，零 `stripe` npm 包依赖。

## 所需密钥配置

1. **`apiKey`**：在 Stripe Dashboard -> **Developers -> API keys** 获取：
   - 测试环境：`sk_test_...` 或受限密钥 `rk_test_...`
   - 生产环境：`sk_live_...` 或受限密钥 `rk_live_...`
2. **`webhookSecret`**：在 **Developers -> Webhooks** 添加回调端点（路径如 `/api/webhooks/pay/stripe`），订阅以下事件并复制签名密钥 `whsec_...`：
   - `checkout.session.completed`
   - `checkout.session.async_payment_succeeded`
   - `checkout.session.async_payment_failed`
   - `checkout.session.expired`
   - `invoice.paid` / `invoice.payment_failed`
   - `customer.subscription.created` / `customer.subscription.updated` / `customer.subscription.deleted`
   - `refund.created` / `refund.updated` / `refund.failed`（唯一退款事件源，携带精确的 `refundId`、`providerRefundId` 与单笔退款金额）

> **防重复入账 / 重复退款说明：**
> - **订阅首付防重复**：用户完成订阅结账时，Stripe 会同时发出 `checkout.session.completed`（`mode: "subscription"`）与 `invoice.paid`（`billing_reason: "subscription_create"`，携带完整 `orderId`、`subscriptionId` 与 `metadata`）。Paykeel 将 `mode === "subscription"`（以及非收款的 `mode === "setup"`）的 `checkout.session.completed` / `checkout.session.async_payment_succeeded` 显式忽略（`unsupported`，返回 HTTP 200），使一次性付款由 `checkout.session.completed` 唯一驱动、订阅首付及续费由 `invoice.paid` 唯一驱动，杜绝重复入账。
> - **发票历史事件防重复**：Stripe 会在同一张发票支付成功时同时发送 `invoice.paid` 与历史事件 `invoice.payment_succeeded`（且两者 `event.id` 不同）。Paykeel **仅将 `invoice.paid` 映射为 `payment.succeeded`**，`invoice.payment_succeeded` 会被显式忽略（`unsupported`，由适配器返回 HTTP 200）。
> - **单笔退款防重复**：Paykeel 仅以 `refund.created` / `refund.updated` / `refund.failed` 作为退款事件源，并显式忽略两类重复来源：（1）无状态跃迁的 `refund.updated`（如卡组织回填 `destination_details`，`data.previous_attributes` 不含 `status` 变更，同时完整保留异步退款 `pending -> succeeded / failed` 的状态跃迁）；（2）旧版 `charge.refunded`（在现代 Stripe API 中默认不展开 `refunds` 列表且仅报告累计退款额 `amount_refunded`，忽略它可彻底杜绝全量订阅时的重复退款与累计金额误入账）。

## 初始化示例

```ts
import { createPaymentClient } from "paykeel";
import { createStripeProvider } from "paykeel/stripe";

const stripe = createPaymentClient(
  createStripeProvider({
    apiKey: env.STRIPE_SECRET_KEY,
    webhookSecret: env.STRIPE_WEBHOOK_SECRET,
    mode: "live", // 可选："test" | "live"，开启后强制校验密钥前缀与 livemode 防串环境
  }),
);
```

## 关键行为说明

- **金额单位与目录商品**：统一使用整数最小货币单位（如美元美分 `{ amount: 1999, currency: "USD" }` 表示 `$19.99`）。若传入已有 Stripe Price ID（`productId: "price_..."`），可省略 `money` 与 `subject`。
- **幂等保护**：`createCheckout` 自动携带 `Idempotency-Key: paykeel:checkout:${orderId}`，`refund` 自动携带 `Idempotency-Key: paykeel:refund:${refundId}`。
- **查单与关单兼容**：`getOrder` 与 `closeOrder` 同时支持 `cs_...`（Checkout Session，关单调用 `/expire`）与 `pi_...`（PaymentIntent，关单调用 `/cancel`）。`requires_payment_method` 仅在存在 `last_payment_error` 时映射为 `failed`（尚未提交支付方式的新建订单保持 `pending`）；`payment_status === "no_payment_required"`（如 100% 优惠券或试用）会映射为 `succeeded`；`paidAt` 优先取自展开的 `latest_charge.created`，订阅结账（无 `payment_intent`）则取自展开的 `invoice.status_transitions.paid_at`。
- **退款与退款对账**：`refund({ providerOrderId })` 支持传入 `pi_...`、`ch_...` 或 `cs_...`（内部自动解析对应 `pi_...`）。调用 `getRefund({ providerRefundId: "re_..." })` 可查询单笔退款状态，完成 `isWriteUnknown` 对账闭环。
- **新版本 API 订阅周期兼容**：读取订阅 `currentPeriodStart` / `currentPeriodEnd` 时，自动兼容 `basil` 及更新 API 版本将周期字段移至 `items.data[0]` 的结构。
- **密钥轮换**：Webhook 验签原生支持同一 `Stripe-Signature` 请求头中包含多个 `v1=...` 签名，平滑兼容 Stripe 滚动轮换密钥窗口。
