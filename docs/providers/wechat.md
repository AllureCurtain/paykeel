# 微信支付 APIv3 接入与微信支付公钥配置指南（`paykeel/wechat`）

`@paykeel/provider-wechat`（或 `paykeel/wechat`）直连微信支付官方 APIv3，原生优先支持最新的**「微信支付公钥」模式（`PUB_KEY_ID_...`）**，同时内置零依赖 ASN.1 DER 解析支持直接传入 **X.509 平台证书 PEM（`-----BEGIN CERTIFICATE-----`）**，直接在 Cloudflare Workers 零依赖完成 `WECHATPAY2-SHA256-RSA2048` 签名、验签与 `AEAD_AES_256_GCM` 回调密文解密。

## 所需密钥配置

在微信支付商户平台 -> **账户中心 -> API 安全** 获取以下 7 项配置：

1. **`appId`**：关联的公众号、小程序或移动应用 AppID（`wx...`）。
2. **`mchId`**：10 位微信支付商户号。
3. **`mchSerialNo`**：商户 API 证书序列号（在「管理证书」中查看）。
4. **`privateKey`**：商户 API 证书对应的私钥（`apiclient_key.pem` 内容，支持 PKCS#8 / PKCS#1 PEM、裸 Base64，或环境变量存储使用的单行 `\n` 转义形式）。
5. **`apiV3Key`**：32 位 ASCII 字符串格式的 **APIv3 密钥**（用于解密回调中的 `resource.ciphertext`）。
6. **`wechatpayPublicKey`**：在「微信支付公钥」菜单下载的 `pub_key.pem` 公钥内容（或老商户的 X.509 平台证书 `-----BEGIN CERTIFICATE-----` PEM，也支持裸 Base64 公钥/证书）。每次请只传入**单个**公钥/叶子证书；若传入多块 PEM 证书链，SDK 会明确抛出 `validation` 错误而非静默取第一块。
7. **`wechatpayPublicKeyId`**：带 `PUB_KEY_ID_` 前缀的微信支付公钥 ID（或平台证书序列号）。配置后，SDK 会在**接收**同步应答与异步 Webhook 回调时强制核对 `Wechatpay-Serial` 请求头是否匹配此 ID 或 `additionalPublicKeys` 中的条目（普通不含敏感字段加密的出站请求不会多余发送 `Wechatpay-Serial` 头）。

> **平滑灰度迁移：** 若老商户号正处于「平台证书 -> 微信支付公钥」灰度切换期，可通过 `additionalPublicKeys: { [oldCertSerial]: oldCertOrPubKeyPem }` 同时挂载旧证书/公钥（内部使用 `Map` 存储，免疫原型链查找），实现零掉单切换。

## 初始化示例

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
    requireResponseSignature: true,
    defaultNotifyUrl: `${env.PUBLIC_ORIGIN}/api/webhooks/pay/wechat`,
  }),
);
```

## 三种下单模式、对账与回调规范

- **下单时 `providerOrderId` 为 `undefined`**：Native / JSAPI / H5 下单阶段微信尚未生成 `transaction_id`（JSAPI 的 `prepay_id` 也不能作为 `transaction_id` 查单），因此 `CheckoutSession.providerOrderId` 为 `undefined`。未支付订单请通过 `getOrder({ orderId })` 查询。
- **`mode: "qrcode"`（Native 扫码）**：返回 `qrCodeUrl`（`weixin://wxpay/bizpayurl?...`）供前端生成二维码。
- **`mode: "jsapi"`（微信内网页 / 小程序）**：必须传入 `payerOpenId`，SDK 会自动使用商户私钥完成二次签名，在 `clientParams` 中直接返回前端调起支付所需的 `{ appId, timeStamp, nonceStr, package, signType: "RSA", paySign }`。
- **`mode: "h5"`（移动端外部浏览器）**：必须传入真实终端 IP `clientIp`，返回 `checkoutUrl`（若传入 `successUrl`，会自动拼接 URL 编码后的 `redirect_url`）。默认发送 `scene_info.h5_info = { type: "Wap" }`；如需自定义场景信息，可传 `providerOptions.wechat.h5Info`（仅 `mode: "h5"` 允许）：

  ```ts
  await wechat.createCheckout({
    orderId: "ord_h5_1",
    money: { amount: 1990, currency: "CNY" },
    subject: "Pro Plan",
    mode: "h5",
    clientIp: "203.0.113.7",
    providerOptions: {
      wechat: {
        h5Info: {
          type: "iOS",
          wapUrl: "https://m.example.com",
          wapName: "Example H5",
          appName: "Example App",
          appUrl: "https://example.com",
          packageName: "com.example.app",
        },
      },
    },
  });
  ```

  上述 camelCase 字段会映射为微信要求的 `h5_info: { type, wap_url, wap_name, app_name, app_url, package_name }`，未知键或空字符串会被白名单校验拒绝。
- **数量限制**：微信支付单笔金额直接编码在 `money.amount` 中，`quantity` 仅接受默认 `1`；传入 `> 1` 会抛出 `validation` 错误，请将总价合并在 `money.amount`。
- **过期时间格式**：`expiresAt` 会自动格式化为不含毫秒的东八区 RFC 3339 字符串（如 `2026-12-17T10:30:00+08:00`），满足微信 APIv3 `time_expire` 校验。
- **⚠️ `trade_state: "REFUND"` 包含部分退款（重要）**：微信支付 APIv3 中，只要订单发生过**哪怕 1 分钱的部分退款**，查单接口的 `trade_state` 就会变为 `"REFUND"`（转入退款），并且查单接口**不返回累计退款金额**。Paykeel 为兼容性将 `"REFUND"` 映射为 `OrderStatus: "refunded"` 且 `getOrder().refundedAmount` 恒为 `undefined`，但调用方**绝不能据此假设已全额退款**。精确的已退金额与部分/全额判定必须结合本地退款账本 + `getRefund()` + 退款 Webhook（`REFUND.SUCCESS` / `REFUND.ABNORMAL` / `REFUND.CLOSED`）核对。
- **查单与退款对账**：
  - 若调用 `wechat.refund(...)` 时已持有原单总额，可直接传入 `totalOrderAmount` 省去一次查询；若未传，SDK 会自动先调用 `getOrder` 读取原单总额再发起退款。
  - `getRefund({ refundId })` 调用 `GET /v3/refund/domestic/refunds/{out_refund_no}` 查询单笔退款状态。
  - `refund()` 的 `status` 严格区分：微信 `"SUCCESS"` -> `"succeeded"`；`"CLOSED"` / `"ABNORMAL"` -> `"failed"`；其余（如 `"PROCESSING"`）-> `"pending"`。
- **元数据长度上限**：微信 `attach` 字段限制最大 `128` 字节 UTF-8 字符串，超出时 SDK 会在本地提前抛出 `validation` 错误。
- **回调安全与应答格式**：
  - 验签与响应验签统一先对 `Wechatpay-Timestamp` / `Wechatpay-Nonce` / `Wechatpay-Signature` / `Wechatpay-Serial` 请求头做 `trim()`（符合 HTTP OWS 规范），再用于校验与验签报文拼接；**原始请求体字节 `rawBytes` 始终保持原样不做任何 trim**。`WECHATPAY/SIGNTEST/` 探测签名在 trim 后同样会被拒绝。
  - 解密后强制校验 `mchid === config.mchId`；对 `TRANSACTION.SUCCESS` 额外强制校验 `appid === config.appId`、`trade_state === "SUCCESS"`，且 `resource.original_type === "transaction"`。
  - 对 `REFUND.SUCCESS` **严格要求** `refund_status === "SUCCESS"`；`REFUND.ABNORMAL` 要求 `refund_status === "ABNORMAL"`、`REFUND.CLOSED` 要求 `refund_status === "CLOSED"`；缺失或不匹配均抛出 `validation`，且要求 `resource.original_type === "refund"`。
  - 默认 `webhookToleranceSeconds = 300`（可按需配置；设为 `0` 禁用时间窗校验）。
  - 使用 `paykeel/adapters` 时，微信渠道自动返回符合 APIv3 规范的 JSON 应答：成功返回 `{ "code": "SUCCESS", "message": "OK" }`，失败返回脱敏后的 `{ "code": "FAIL", "message": "..." }`（原始错误仅传入 `onError`）。
- **请求追踪与安全日志**：结果与 `PaymentError` 会保留上游 `Wechatpay-Request-Id`（`requestId` 字段），`PaymentError.toJSON()` 默认排除 `raw` 上游报文。
- **金额与币种**：仅支持人民币 `CNY`，金额为整数「分」（如 `1990` 表示 `¥19.90`）；跨币种场景可参考 `getCurrencyExponent(currency)`（`JPY`/`KRW`/`VND` 为 0 位小数，`KWD`/`BHD`/`OMR` 为 3 位小数）。
- **真机 1 分钱联调状态**：代码路径与离线 Node.js / Cloudflare `workerd` 加解密验签已覆盖；因微信 APIv3 无免商户号沙箱，真实商户号下的 1 分钱全链路（含 `closeOrder` 204 验签与退款通知）仍需企业/个体户商户号实测，清单见 `docs/guides/sandbox-testing.md`。
