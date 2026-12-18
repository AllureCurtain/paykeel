# 真实沙箱与网关联调指南

在完成离线全量校验（`pnpm run check`）后，使用本指南对 4 个官方支付渠道逐一执行真实网关与 Webhook 联调。**所有脚本均直接导入 `packages/paykeel/dist/` 构建产物运行**，同时验证打包导出、签名算法、TLS/HTTP 交互与响应验签。

## 0. 前置准备

1. 构建产物并确认离线门禁全绿：

   ```bash
   pnpm run check
   ```
2. 复制环境变量模板（`.env.sandbox` 已被 `.gitignore` 忽略，**严禁提交**）：

   ```bash
   cp .env.sandbox.example .env.sandbox
   ```
3. 如需同时联调真实的异步 Webhook 回调，启动本地 Cloudflare Worker 示例并用内网穿透暴露 HTTPS 地址：

   ```bash
   cp examples/cloudflare-worker/.dev.vars.example examples/cloudflare-worker/.dev.vars
   pnpm --filter @paykeel/example-cloudflare-worker exec wrangler dev --port 8787
   ```

   - **Stripe**：推荐直接使用 `stripe listen --all-snapshot --forward-to http://127.0.0.1:8787/api/webhooks/pay/stripe`（Stripe CLI v1.56+ 需显式传 `--all-snapshot` 或 `--events ...`），并将输出中的 `whsec_...` 填入 `STRIPE_WEBHOOK_SECRET`。
   - **Creem / 支付宝 / 微信支付**：使用 `cloudflared tunnel --url http://127.0.0.1:8787`（国内支付宝/微信生产或正式联调请绑定已配置 WAF Skip 规则的自定义域名，参见 [docs/guides/cloudflare-waf.md](./cloudflare-waf.md)）。

## 1. Stripe 联调（Test Mode）

在 `.env.sandbox` 填入 `STRIPE_SECRET_KEY`（`sk_test_...`）与 `STRIPE_WEBHOOK_SECRET`（`whsec_...`），可选填入 `STRIPE_TEST_PRICE_ID` 与 `STRIPE_TEST_REFUND_ID`：

```bash
node scripts/sandbox/stripe.mjs
```

- 自动验证：创建 Checkout Session（`$1.00` 或目录 Price）-> `getOrder` -> `closeOrder`（`/expire`）-> 可选 `getRefund` -> 本地 HMAC Webhook 验签 -> 不存在单号返回 `not_found`。
- 传入 `--keep-open` 可保留会话不立即过期，在浏览器打开打印出的 `checkoutUrl` 用测试卡 `4242...` 完成支付，配合 `stripe listen` 实测 `checkout.session.completed`、`invoice.paid`（确认 `invoice.payment_succeeded` 被忽略）与退款事件。

## 2. Creem 联调（Test Mode）

在 Creem Dashboard 测试模式创建一个一次性商品并获取 `prod_...`，填入 `CREEM_API_KEY`（`creem_test_...`）、`CREEM_WEBHOOK_SECRET`、`CREEM_TEST_PRODUCT_ID`：

```bash
node scripts/sandbox/creem.mjs
```

- 自动验证：仅传 `orderId + productId`（不传 `money`/`subject`）创建结账 -> `getOrder` -> `closeOrder` / `refund` / `getRefund` 抛出 `unsupported` -> `creem-signature` 验签。

## 3. 支付宝开放平台沙箱联调（OpenAPI V3）

前往 [支付宝沙箱控制台](https://open.alipay.com/develop/sandbox/app) 启用 **RSA2 公钥模式**，填入 `ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`（应用私钥）、`ALIPAY_PUBLIC_KEY`（支付宝公钥），可选 `ALIPAY_SELLER_ID`：

```bash
node scripts/sandbox/alipay.mjs
```

- 自动验证：生成 `page.pay` 签名链接 -> `POST /v3/alipay/trade/precreate`（¥0.01）-> 强制校验同步响应头 `alipay-signature` -> `getOrder` -> `getRefund` -> `closeOrder`。
- 传入 `--keep-open` 可用「支付宝沙箱版 App」扫描 `qrCodeUrl` 完成支付，验证异步通知验签（含 `app_id` / `seller_id` 校验）与纯文本 `"success"` 应答，随后发起部分退款与 `getRefund` 查询。

## 4. 微信支付 APIv3 联调

> **注意：** 微信支付 APIv3 没有免商户号的公开测试沙箱，脚本会向 `api.mch.weixin.qq.com` 发起真实的 `¥0.01`（1 分）Native 下单请求，并在默认情况下立即调用 `closeOrder` 关单。必须显式设置 `WECHAT_CONFIRM_LIVE_CALL=true` 才会执行。

填入 7 项配置（`WECHAT_APP_ID`、`WECHAT_MCH_ID`、`WECHAT_MCH_SERIAL_NO`、`WECHAT_PRIVATE_KEY`、`WECHAT_API_V3_KEY`、`WECHAT_PUBLIC_KEY`、`WECHAT_PUBLIC_KEY_ID`）与 `WECHAT_NOTIFY_URL`：

```bash
node scripts/sandbox/wechat.mjs
```

- 自动验证：`¥0.01` Native 下单（含毫秒-free `time_expire` + `requireResponseSignature: true` 验签）-> 确认响应 `Wechatpay-Serial` 匹配 -> `getOrder` -> `getRefund` 不存在返回 `not_found` -> `closeOrder` 关单并复查为 `closed`。
- 传入 `--keep-open` 可扫码支付 1 分钱，验证真实 `TRANSACTION.SUCCESS` RSA-SHA256 验签 + `AEAD_AES_256_GCM` 解密 + `{ "code": "SUCCESS", "message": "OK" }` 应答，并实测 `refund` + `getRefund` + `REFUND.SUCCESS` 回调。

## 5. 当前验收状态与发布前清单

- [x] `pnpm run check` 全部通过（9 阶段门禁：Biome / tsdown / tsc / 边缘纯净扫描 / Node & Cloudflare `workerd` 单元测试 / dist ESM / `publint --strict` + `attw` / `wrangler deploy --dry-run`）
- [x] **Stripe（Test Mode）**：一次性与订阅 Checkout / 查单 / 关单 / 真实测试卡支付 Webhook（含 `invoice.paid`、忽略重复事件）/ 退款与 `getRefund` / 客户门户（`createPortalSession`）实测通过
- [x] **Creem（Test Mode）**：一次性与按月订阅 Checkout / `getOrder`（`ch_...` 与 `tran_...`）/ 公网 HTTPS 隧道真实 `creem-signature` Webhook（验证订阅场景下重复 `checkout.completed` 被忽略、仅 `subscription.paid` 触发一次入账）/ `getSubscription` / 客户门户 / 周期末取消与立即取消实测通过
- [x] **Alipay Sandbox（OpenAPI V3）**：V3 `precreate` + `closeOrder` / `page.pay` 沙箱浏览器真实付款 / 公网 HTTPS 隧道真实 RSA2 异步通知（`TRADE_SUCCESS` 与部分退款回调、含 `passback_params` 元数据还原与 `"success"` 应答）/ 部分退款与全额退款 / `getRefund` / `getOrder` 实测通过
- [ ] **WeChat Pay APIv3**：代码与 Node.js / Cloudflare `workerd` 离线全套加解密验签已验证；待具备企业/个体户商户号（`mch_id`）后补充真实 1 分钱联调
- [x] 确认 `.env.sandbox` 与 `examples/cloudflare-worker/.dev.vars` 未被 `git status` 追踪
