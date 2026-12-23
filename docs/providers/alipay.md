# 支付宝 OpenAPI V3 接入与密钥配置指南（`paykeel/alipay`）

`@paykeel/provider-alipay`（或 `paykeel/alipay`）基于支付宝 OpenAPI V3 规范与 RSA2 模式（`ALIPAY-SHA256withRSA`）实现，零本地文件与证书读取依赖，支持沙箱一键联调。

## 所需密钥配置

前往支付宝开放平台控制台（或**沙箱环境**控制台）：

1. **`appId`**：网页/移动应用或沙箱应用的 `APPID`（Webhook 验签后**强制要求**回调参数中的 `app_id` 存在且与此值一致，防止跨租户重放）。
2. **`privateKey`**：使用支付宝开放平台密钥工具生成的 **RSA2（2048 位）应用私钥**。Paykeel 同时支持 PKCS#8（`BEGIN PRIVATE KEY`）、PKCS#1（`BEGIN RSA PRIVATE KEY`）以及支付宝工具导出的**纯单行裸 Base64 字符串**，无需手动执行 `openssl` 格式转换。
3. **`alipayPublicKey`**：在开放平台上传「应用公钥」后，平台生成的 **支付宝公钥**（注意：不是你自己的应用公钥！）。支持 SPKI PEM、PKCS#1 PEM、**X.509 证书 PEM（`-----BEGIN CERTIFICATE-----`）** 以及纯单行裸 Base64；同时支持传入字符串数组 `[currentPublicKey, previousPublicKey]`，在同步 V3 响应验签与异步回调验签中平滑完成零停机公钥轮换。
4. **`sellerId`**（可选，生产强烈建议）：商户 PID（如 `2088...`）。配置后，异步回调**强制要求** `seller_id` 存在且匹配。

> **模式边界（仅支持普通公钥模式）：** 当前 SDK 仅实现支付宝 OpenAPI V3 的**普通公钥模式**，**不支持**公钥证书模式（即不需要也不接受 `app_cert_sn` / `alipay_root_cert_sn` / 证书链验签）。若未来需要支付宝公钥证书模式，计划以独立可选子包（基于 `@peculiar/x509` 的 `@paykeel/x509`）提供，而不是塞入核心零依赖包。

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
    webhookToleranceSeconds: 0, // 可选：默认 0 不拦截延迟重试
  }),
);
```

## 收银模式、对账与回调应答规范

- **下单时 `providerOrderId` 为 `undefined`**：支付宝在下单（`precreate` / `gateway.do` 拼链）阶段尚未生成 `trade_no`，因此 `CheckoutSession.providerOrderId` 返回 `undefined`。未支付订单请使用商户 `orderId`（`out_trade_no`）调用 `getOrder({ orderId })`。
- **当面付扫码（`mode: "qrcode"`）**：调用 V3 `POST /v3/alipay/trade/precreate`，返回 `qrCodeUrl` 供前端渲染二维码。
- **电脑 / 手机网站跳转（`mode: "redirect"`）**：本地使用 RSA2 与确定性东八区时间（`UTC+8`）生成已签名的 `gateway.do` 跳转链接 `checkoutUrl`（默认取 `redirectTarget`，默认电脑网站 `alipay.trade.page.pay`；WAP 模式支持传入 `cancelUrl` 映射为 `quit_url`）。
  - **推荐通过类型安全的 `providerOptions.alipay` 控制渠道参数**：
    - `target?: "page" | "wap"`：按单选择 `alipay.trade.page.pay` / `alipay.trade.wap.pay`，优先级高于 `metadata.alipay_target` 与 `config.redirectTarget`。
    - `disablePayChannels?: string`：映射为请求体/`biz_content` 的 `disable_pay_channels`（如 `"pcredit,debit"`），会做非空校验。
    - 未知键会被白名单校验拒绝；`quantity > 1` 会抛出 `validation`（支付宝单笔金额直接由 `money.amount` 表示，请传入合计金额）。
  - **向后兼容（已废弃）**：`metadata.alipay_target` 仍可作为旧代码的兼容入口，但不会传给支付宝 `passback_params`；SDK 会在编码 `passback_params` 时自动剥离 `alipay_target` 控制键，避免污染业务透传数据。新代码请改用 `providerOptions.alipay.target`。
- **`notify_url` 配置建议**：强烈建议在 provider 配置中设置 `defaultNotifyUrl`（或每次下单传入 `notifyUrl`）。若两者都未提供，`qrcode` / `redirect` 下单不会携带 `notify_url`，支付宝将不会发送异步支付/退款通知，容易导致漏单；此时只能依赖主动 `getOrder()` 轮询。
- **`gateway.do` GET URL 长度提示**：`redirect` 模式把 `biz_content`、`return_url`、`notify_url`、签名等全部编码在 GET URL 查询串中，浏览器与支付宝网关对 URL 长度存在上限。请避免在 `metadata` / `description` 中塞入大段文本（`passback_params` 编码后本身也有 512 字节上限），否则可能被网关拒绝或截断。
- **查单与退款对账**：
  - `getOrder` 中若已支付订单发生全额退款，支付宝 `/v3/alipay/trade/query` 返回 `trade_status: "TRADE_CLOSED"` 且保留 `send_pay_date`（不返回 `refund_amount`），Paykeel 会据此归一化为 `status: "refunded"` 并保留 `paidAt` 与全额 `refundedAmount`；未支付关闭的 `TRADE_CLOSED`（无 `send_pay_date`）仍归一化为 `status: "closed"`。
  - 若 `TRADE_SUCCESS` 响应未携带 `refund_amount`（部分退款后常规查单不返回累计退款额），`PaymentOrder.refundedAmount` 保持 `undefined`（避免误报为 `0`）。
  - `refund` 返回的 `money.amount` 保持本次单笔退款增量金额（而非支付宝 `refund_fee` 累计总额）。
  - **`fund_change === "N"` 状态规则**：同步退款响应中 `fund_change === "Y"` 映射为 `succeeded`；`fund_change === "N"` 仅在响应同时携带 `gmt_refund_pay`（退款支付时间）时映射为 `succeeded`，否则（可能是幂等重放或银行渠道异步退回处理中）审慎映射为 `pending`。需强确认终态时请结合 `getRefund()`（`refund_status === "REFUND_SUCCESS"`）或异步退款通知。
  - `getRefund({ orderId, refundId })` 调用 `POST /v3/alipay/trade/fastpay/refund/query` 查询单笔退款状态；若退款记录不存在，抛出 `not_found`。
- **整数「分」无损转「元」**：业务层始终传入整数「分」（如 `{ amount: 1999, currency: "CNY" }`），SDK 内部通过纯整数整除与取模转换为 `"19.99"`，彻底杜绝浮点数误差。
  - 跨币种提示：人民币 `CNY` 为 2 位小数；若未来扩展其他币种，注意 `JPY`/`KRW`/`VND` 为 0 位小数、`BHD`/`KWD`/`OMR` 为 3 位小数，可用 `getCurrencyExponent(currency)` 查询，切勿一律按 `÷100` 换算。
- **异步回调防重放、`TRADE_FINISHED` 防二次入账与应答**：
  - **`TRADE_FINISHED` 默认忽略**：支付宝在 `TRADE_SUCCESS` 之后约 3 个月（超过可退款期）会以**全新的 `notify_id`** 再次推送 `TRADE_FINISHED` 异步通知。为防止下游按 `eventId` 去重失效导致延迟二次入账，SDK 默认忽略异步 `TRADE_FINISHED`（抛出 `unsupported`，适配器自动返回 HTTP 200 `"success"`）。若商户签约的是旧版不可退款协议且只会收到 `TRADE_FINISHED`，可在初始化配置中显式开启 `acceptTradeFinished: true`。`getOrder()` 查单仍一如既往地将 `TRADE_FINISHED` 映射为 `"succeeded"`。
  - 可选配置 `webhookToleranceSeconds`（**默认 `0` 表示禁用**），因为支付宝异步通知最长会重试约 25 小时，不能默认使用 300 秒窗口。配置为正数后，SDK 会基于已验签的 `notify_time`（东八区 CST 时间）校验是否超出容忍窗口，缺失或格式非法则抛 `signature_invalid`。
  - 异步退款通知优先取单笔实退金额 `send_back_fee`，其次回退 `refund_fee`。
  - 支付宝要求异步通知处理成功后返回纯文本 `"success"`（失败返回 `"failure"`）。使用 `paykeel/adapters` 的 `createWebhookHandler` 时会自动按支付宝协议返回。
- **请求追踪与安全日志**：结果对象与 `PaymentError` 在响应存在 `Alipay-Trace-Id` 时附带 `requestId`；`PaymentError.toJSON()` 默认排除 `raw`，避免日志意外打印上游原始报文。
