# Cloudflare Workers 部署与国内支付回调（WAF）防坑指南

Paykeel 纯基于 Web 标准 API（`fetch` + `crypto.subtle`）构建，在 Cloudflare Workers 上运行时**无需开启 `nodejs_compat`**。但在生产环境中接收国内支付渠道（微信支付 APIv3、支付宝 OpenAPI V3）与海外渠道（Stripe、Creem）的异步 Webhook 回调时，必须遵守以下四条核心防坑规则。

## 1. 国内回调必须绑定自定义域名（禁用 `*.workers.dev`）

Cloudflare 默认分配的 `*.workers.dev` 子域名在中国大陆网络环境下无法稳定直连。

- 微信支付和支付宝的通知服务器位于中国大陆机房，若 `notifyUrl` 填写 `*.workers.dev`，会导致下单成功但**永远收不到异步回调通知**。
- 必须在 Cloudflare 控制台通过 **Custom Domains**（自定义域名）或 **Workers Routes** 绑定自己的主域名或业务子域名，再将该域名路径配置为 `notifyUrl`（例如 `/api/webhooks/pay/wechat` 与 `/api/webhooks/pay/alipay`）。

## 2. 配置 Cloudflare WAF Skip 规则放行支付回调路径

Cloudflare 默认开启的 **Bot Fight Mode**、**Super Bot Fight Mode** 或托管挑战（Managed Challenge）经常会将支付宝、微信支付服务器发起的无浏览器指纹 `POST` 请求误判为爬虫并直接返回 `403 Forbidden`（JS Challenge HTML 页面），请求甚至不会到达你的 Worker 代码。

请在 Cloudflare 域名控制台的 **Security -> WAF -> Custom rules** 中新建一条置顶的 **Skip** 规则：

- **Rule name:** `Allow Payment Webhooks`
- **Expression（表达式）:**

  ```text
  (http.request.method eq "POST" and starts_with(http.request.uri.path, "/api/webhooks/pay/"))
  ```
- **Action:** `Skip`
- **WAF components to skip:**
  - All remaining custom rules
  - All Super Bot Fight Mode Rules
  - All managed rules（或至少跳过 Browser Integrity Check 与 Managed Challenge）

> **安全说明：** 放行 WAF 机器挑战不会降低支付回调安全性——Paykeel 的 `verifyAndParseWebhook` 会在业务执行前强制使用渠道公钥或 HMAC 密钥在恒定时间内完成密码学验签，任何伪造请求都会直接被 `signature_invalid`（HTTP 400）拦截；同时 `paykeel/adapters` 会自动对公开 HTTP 错误响应脱敏（不泄露内部 `mchId` / `appId` / 公钥 ID），完整诊断信息仅传递给 `onError` 回调。

## 3. 严禁在验签前调用 `request.json()` 消费原始请求体

密码学签名（Stripe-Signature、creem-signature、支付宝异步通知 RSA2、微信支付 `Wechatpay-Signature`）全部是针对**网络传输的原始字节流（Raw Wire Bytes）**计算的。

- **错误写法：** 先在中间件里 `const body = await request.json()`，再用 `JSON.stringify(body)` 传给验签函数。JSON 重新序列化会改变空格、键顺序或转义字符，导致验签 100% 失败；且消费过一次的 `Request` 会触发 `bodyUsed === true`。
- **正确写法：** 直接将未经读取的原生 `Request` 交给 `provider.verifyAndParseWebhook(request)`，或直接挂载 `paykeel/adapters` 中的 `createWebhookHandler` / `createHonoWebhookHandler` / `createTanStackWebhookHandler`。

## 4. 写操作网络超时（`isWriteUnknown: true`）的对账补偿规范

Paykeel 严格遵循资金安全原则：**绝不自动重试任何支付写请求**（`createCheckout`、`refund`、`closeOrder`、`cancelSubscription`）。

当边缘节点与上游支付网关之间发生连接闪断或响应超时时，Paykeel 会抛出 `PaymentError`：

- `error.code === "network_error"`
- `error.isWriteUnknown === true`

此时上游网关可能已经执行成功，也可能尚未收到请求。业务层**严禁直接更换单号盲目重发**，应当：

1. 保持原商户单号 `orderId` 或幂等退款单号 `refundId` 不变；
2. 先调用 `provider.getOrder({ orderId })`（或退款超时时调用 `provider.getRefund(...)`）主动查询上游真实状态；
3. 确认上游未创建或未扣款/未退款后，再使用原幂等单号重试或关闭本地挂起记录。
