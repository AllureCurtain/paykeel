# 支付宝 OpenAPI V3 接入与密钥配置指南（`paykeel/alipay`）

`@paykeel/provider-alipay`（或 `paykeel/alipay`）基于支付宝 OpenAPI V3 规范与 RSA2 模式（`ALIPAY-SHA256withRSA`）实现，零本地文件与证书读取依赖，支持沙箱一键联调。

## 所需密钥配置

前往支付宝开放平台控制台（或**沙箱环境**控制台）：

1. **`appId`**：网页/移动应用或沙箱应用的 `APPID`（Webhook 验签后**强制要求**回调参数中的 `app_id` 存在且与此值一致，防止跨租户重放）。
2. **`privateKey`**：使用支付宝开放平台密钥工具生成的 **RSA2（2048 位）应用私钥**。Paykeel 同时支持 PKCS#8（`BEGIN PRIVATE KEY`）、PKCS#1（`BEGIN RSA PRIVATE KEY`）以及支付宝工具导出的**纯单行裸 Base64 字符串**，无需手动执行 `openssl` 格式转换。
3. **`alipayPublicKey`**：在开放平台上传「应用公钥」后，平台生成的 **支付宝公钥**（注意：不是你自己的应用公钥！）。支持 SPKI PEM、PKCS#1 PEM、**X.509 证书 PEM（`-----BEGIN CERTIFICATE-----`）** 以及纯单行裸 Base64。
4. **`sellerId`**（可选，生产强烈建议）：商户 PID（如 `2088...`）。配置后，异步回调**强制要求** `seller_id` 存在且匹配。

## 初始化示例

```ts
import { createPaymentClient } from "paykeel";
import { createAlipayProvider } from "paykeel/alipay";

const alipay = createPaymentClient(
  createAlipayProvider({
    appId: env.ALIPAY_APP_ID,
    sellerId: env.ALIPAY_SELLER_ID, // 可选：强制校验回调 seller_id
    privateKey: env.ALIPAY_PRIVATE_KEY,
    alipayPublicKey: env.ALIPAY_PUBLIC_KEY,
    sandbox: false, // 沙箱联调设为 true
    requireResponseSignature: true, // 强制校验同步 V3 响应头 alipay-signature
    defaultNotifyUrl: `${env.PUBLIC_ORIGIN}/api/webhooks/pay/alipay`,
  }),
);
```

## 收银模式、对账与回调应答规范

- **下单时 `providerOrderId` 为 `undefined`**：支付宝在下单（`precreate` / `gateway.do` 拼链）阶段尚未生成 `trade_no`，因此 `CheckoutSession.providerOrderId` 返回 `undefined`。未支付订单请使用商户 `orderId`（`out_trade_no`）调用 `getOrder({ orderId })`。
- **当面付扫码（`mode: "qrcode"`）**：调用 V3 `POST /v3/alipay/trade/precreate`，返回 `qrCodeUrl` 供前端渲染二维码。
- **电脑 / 手机网站跳转（`mode: "redirect"`）**：本地使用 RSA2 与确定性东八区时间（`UTC+8`）生成已签名的 `gateway.do` 跳转链接 `checkoutUrl`（默认取 `redirectTarget`，默认为电脑网站 `alipay.trade.page.pay`；可通过 `metadata: { alipay_target: "wap" | "page" }` 按单覆盖，WAP 模式支持传入 `cancelUrl` 映射为 `quit_url`）。
- **查单与退款对账**：
  - `getOrder` 中若已支付订单发生全额退款，支付宝 `/v3/alipay/trade/query` 返回 `trade_status: "TRADE_CLOSED"` 且保留 `send_pay_date`（不返回 `refund_amount`），Paykeel 会据此归一化为 `status: "refunded"` 并保留 `paidAt` 与全额 `refundedAmount`；未支付关闭的 `TRADE_CLOSED`（无 `send_pay_date`）仍归一化为 `status: "closed"`。
  - 若 `TRADE_SUCCESS` 响应未携带 `refund_amount`（部分退款后常规查单不返回累计退款额），`PaymentOrder.refundedAmount` 保持 `undefined`（避免误报为 `0`）。
  - `refund` 返回的 `money.amount` 保持本次单笔退款增量金额（而非支付宝 `refund_fee` 累计总额）。
  - `getRefund({ orderId, refundId })` 调用 `POST /v3/alipay/trade/fastpay/refund/query` 查询单笔退款状态；若退款记录不存在，抛出 `not_found`。
- **整数「分」无损转「元」**：业务层始终传入整数「分」（如 `{ amount: 1999, currency: "CNY" }`），SDK 内部通过纯整数整除与取模转换为 `"19.99"`，彻底杜绝浮点数误差。
- **回调金额与纯文本应答**：
  - 异步退款通知优先取单笔实退金额 `send_back_fee`，其次回退 `refund_fee`。
  - 支付宝要求异步通知处理成功后返回纯文本 `"success"`（失败返回 `"failure"`）。使用 `paykeel/adapters` 的 `createWebhookHandler` 时会自动按支付宝协议返回。
