# 真实沙箱与网关联调指南

在完成离线全量校验（`pnpm run check`）后，使用本指南对 4 个官方支付渠道逐一执行真实网关与 Webhook 联调。**所有脚本均直接导入 `packages/paykeel/dist/` 构建产物运行**，同时验证打包导出、签名算法、TLS/HTTP 交互与响应验签。

## 0. 状态记录与可观测性（`.sandbox-runs/`）

所有联调脚本均接入了持久化状态记录器（`scripts/sandbox/_state.mjs`），每次运行都会在已被 `.gitignore` 忽略的 `.sandbox-runs/` 目录中实时、原子落盘：

- **每一步前后立即落盘**：写操作（下单、退款）在发起网络请求**之前**就会先记录 `orderId` / `refundId`，即使中途断网、超时触发 `isWriteUnknown: true` 或按 `Ctrl+C` 中断，也不会丢失单号或不知道卡在哪一步。
- **零密钥泄露**：所有错误通过 `PaymentError.toJSON()` 脱敏记录（保留 `code`、`statusCode`、`providerCode`、`requestId`、`isWriteUnknown`，自动排除 `raw` 与密钥）。
- **随时查看全局联调状态**：

  ```bash
  node scripts/sandbox/status.mjs                # 查看各渠道最新状态、待人工支付订单与最近历史
  node scripts/sandbox/status.mjs --json         # 输出结构化 JSON
  node scripts/sandbox/status.mjs --run <runId>  # 查看单次运行的完整步骤明细
  ```

## 1. 前置准备

1. 构建产物并确认离线门禁全绿：

   ```bash
   pnpm run check
   ```
2. 复制环境变量模板（`.env.sandbox` 与 `.sandbox-runs/` 已被 `.gitignore` 忽略，**严禁提交**）：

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

## 2. Stripe 联调（Sandbox / Test Mode 与显式 `--live`）

推荐在 Stripe Dashboard 创建独立的 **Stripe Sandbox**，并使用最小权限**受限密钥** `rk_test_...`（仅授予 Checkout Sessions、PaymentIntents、Charges、Invoices、Refunds、Subscriptions、Customers、Billing Portal Sessions 所需的最小读写权限），而不是共享旧 Test Mode 或全权 `sk_test_...`。若联调 `providerOptions.stripe.automaticTax: true`，请先在 **Tax -> Registrations** 配置税务注册地，否则 Stripe 会静默按 `$0` 计税。

在 `.env.sandbox` 填入 `STRIPE_SECRET_KEY`（`rk_test_...` / `sk_test_...`）与 `STRIPE_WEBHOOK_SECRET`（`whsec_...`），可选填入 `STRIPE_TEST_PRICE_ID`、`STRIPE_TEST_REFUND_ID`、`STRIPE_TEST_SUBSCRIPTION_ID`：

```bash
node scripts/sandbox/stripe.mjs
# 若已有测试订阅 ID，可同时验证 cancelSubscription(scheduled) -> resumeSubscription -> updateSubscription(metadata):
node scripts/sandbox/stripe.mjs --subscription sub_... --test-sub-lifecycle
```

- 自动验证：`diagnoseStripeConfig()` 离线预检 -> 创建 Checkout Session（携带 `integration_identifier`、`allow_promotion_codes`、`invoice_creation` 与 `Idempotency-Key`）-> `getOrder` -> `closeOrder`（`/expire` + 复查 `closed`）-> 可选 `getRefund` & 订阅恢复/变更 -> HMAC Webhook 验签与 `createWebhookEventDispatcher`（含 `dispute.created` 风控事件）-> 不存在单号返回 `not_found` 且 `toJSON()` 脱敏。
- **人工付款 + 对账 + 退款闭环（Test 或显式 `--live`）**：
  - Live 模式必须同时设置 `STRIPE_CONFIRM_LIVE_CALL=true`、`STRIPE_LIVE_SECRET_KEY`（`rk_live_...`/`sk_live_...`）、`STRIPE_LIVE_WEBHOOK_SECRET` 并传入 `--live`（默认最低额 `50` 美分即 `$0.50 USD`）：

  ```bash
  node scripts/sandbox/stripe.mjs --keep-open                 # Test Mode 保留会话（加 --live --amount 50 为生产最小额）
  node scripts/sandbox/stripe.mjs --reconcile                 # 付款后自动读取上次单号核对 status=succeeded
  node scripts/sandbox/stripe.mjs --refund                    # 自动读取上次单号发起全额退款并复查 getRefund + getOrder
  node scripts/sandbox/stripe.mjs --close                     # 若未付款，关闭过期会话
  ```

## 3. Creem 联调（Test Mode 与显式 `--live`）

在 Creem Dashboard 测试模式创建一个一次性商品并获取 `prod_...`，填入 `CREEM_API_KEY`（`creem_test_...`；若使用非标准前缀密钥，必须在 provider 配置中显式传入 `mode: "test"`）、`CREEM_WEBHOOK_SECRET`、`CREEM_TEST_PRODUCT_ID`：

```bash
node scripts/sandbox/creem.mjs
# 人工付款与后续查单对账（Live 需设置 CREEM_CONFIRM_LIVE_CALL=true + CREEM_LIVE_* 并传 --live）：
node scripts/sandbox/creem.mjs --keep-open
node scripts/sandbox/creem.mjs --reconcile
```

- 自动验证：`diagnoseCreemConfig()` 离线预检 -> 仅传 `orderId + productId` 创建结账 -> `getOrder` -> `ord_...` 前缀校验抛 `validation` -> `closeOrder` / `refund` / `getRefund` 抛出 `unsupported` -> 可选订阅 `getSubscription` / 取消+恢复 -> `creem-signature` 验签与分发（含 `dispute.created`）-> 不存在单号返回 `not_found`。

## 4. 支付宝开放平台沙箱联调（OpenAPI V3）

前往 [支付宝沙箱控制台](https://open.alipay.com/develop/sandbox/app) 启用 **RSA2 公钥模式**（Paykeel 当前仅支持普通公钥模式，不支持公钥证书模式的 `app_cert_sn` / `alipay_root_cert_sn`），填入 `ALIPAY_APP_ID`、`ALIPAY_PRIVATE_KEY`（应用私钥）、`ALIPAY_PUBLIC_KEY`（支付宝公钥），可选 `ALIPAY_SELLER_ID`：

```bash
node scripts/sandbox/alipay.mjs
# 保留二维码扫码付款 + 查单 + 退款（生产商户需设置 ALIPAY_CONFIRM_LIVE_CALL=true + ALIPAY_LIVE_* 并传 --live）：
node scripts/sandbox/alipay.mjs --keep-open
node scripts/sandbox/alipay.mjs --reconcile
node scripts/sandbox/alipay.mjs --refund
```

- 自动验证：`diagnoseAlipayConfig()` 离线预检 -> 生成 `page.pay` 与 `wap.pay` 签名链接 -> `POST /v3/alipay/trade/precreate`（¥0.01）-> 强制校验同步响应头 `alipay-signature` 与 `Alipay-Trace-Id` -> `getOrder` -> `getRefund` -> `closeOrder`。

## 5. 微信支付 APIv3 联调

> **注意：** 微信支付 APIv3 没有免商户号的公开测试沙箱，脚本会向 `api.mch.weixin.qq.com` 发起真实的 `¥0.01`（1 分）Native 下单请求，并在默认情况下立即调用 `closeOrder` 关单。必须显式设置 `WECHAT_CONFIRM_LIVE_CALL=true` 才会执行。

填入 7 项配置（`WECHAT_APP_ID`、`WECHAT_MCH_ID`、`WECHAT_MCH_SERIAL_NO`、`WECHAT_PRIVATE_KEY`、`WECHAT_API_V3_KEY`、`WECHAT_PUBLIC_KEY`、`WECHAT_PUBLIC_KEY_ID`）与 `WECHAT_NOTIFY_URL`：

```bash
node scripts/sandbox/wechat.mjs
```

- 自动验证：`¥0.01` Native 下单（含毫秒-free `time_expire` + `requireResponseSignature: true` 验签）-> 确认响应 `Wechatpay-Serial` 匹配 -> `getOrder` -> `getRefund` 不存在返回 `not_found` -> `closeOrder` 关单并复查为 `closed`。
- 传入 `--keep-open` 可扫码支付 1 分钱，验证真实 `TRANSACTION.SUCCESS` RSA-SHA256 验签 + `AEAD_AES_256_GCM` 解密 + `{ "code": "SUCCESS", "message": "OK" }` 应答，并实测 `refund` + `getRefund` + `REFUND.SUCCESS` 回调。
- **真实商户号 1 分钱联调清单（待企业/个体户 `mch_id` 完成后逐项勾选）：**
  - [ ] Native 下单（含 `time_expire` 无毫秒 CST 格式）返回 `code_url`，`CheckoutSession.requestId` 记录上游 `Wechatpay-Request-Id`
  - [ ] 扫码支付 1 分钱后 `getOrder` 返回 `trade_state: "SUCCESS"`，公网 Webhook 验签 + 解密并返回 `{ "code": "SUCCESS", "message": "OK" }`
  - [ ] 未支付单 `closeOrder` 返回 HTTP `204 No Content` 空 body，且 `Wechatpay-Signature` 响应验签通过
  - [ ] 部分退款 `refund`（传 `totalOrderAmount`）-> `getRefund` -> 退款 Webhook（`REFUND.SUCCESS`、`resource.original_type: "refund"`、`refund_status: "SUCCESS"`）逐项核对
  - [ ] 部分退款后查单 `trade_state: "REFUND"`（映射 `status: "refunded"`、`refundedAmount: undefined`）——确认业务侧未误判为全额退款
  - [ ] 全额退款与退款查单终态一致，公网 HTTPS 隧道回调在 Cloudflare 自定义域名 + WAF Skip 规则下稳定可达

## 6. 当前验收状态与待补验证清单（2027-01-02 更新）

### 已通过的验证（均可在 `.sandbox-runs/` 或 `pnpm run sandbox:status` 回溯）

- [x] **全量工程与双运行时门禁**：`pnpm run check` + `pnpm run check:ts5` + `pnpm run test:coverage` + Next.js 示例 `next build` 全绿（Biome / tsdown / tsc / AST 边缘纯净扫描 / Node 165 tests & Cloudflare `workerd` 无 `nodejs_compat` 157 tests / dist ESM / `publint --strict` + `attw` / `wrangler deploy --dry-run` / TS 5.x `.d.ts`）
- [x] **Stripe（Test Mode）**：一次性与订阅 Checkout / 查单 / 关单复查 `closed` / 真实测试卡支付 Webhook（含 `invoice.paid`、忽略重复事件）/ 退款与 `getRefund` / 客户门户（`createPortalSession`）；2027-01-02 已在真实 Test Mode（`2026-11-18.endive`）实测通过 `basil+` 订阅发票 `getOrder("in_...")` -> 部分退款 `refund("in_...")` -> `getRefund()` -> 复查 `partially_refunded`（`refundedAmount`），以及完整订阅生命周期 `getSubscription` -> `cancelSubscription(cancelAtPeriodEnd: true)` -> `resumeSubscription` -> `updateSubscription(productId + quantity + metadata)` -> 立即取消（`stripe.mjs` 8/8 全绿、0 跳过）
- [x] **Creem（Test Mode）**：一次性与按月订阅 Checkout / `getOrder`（`ch_...` 与 `tran_...`）/ 公网 HTTPS 隧道真实 `creem-signature` Webhook（订阅重复 `checkout.completed` 被忽略、仅 `subscription.paid` 触发一次入账）/ `getSubscription` / 客户门户 / 周期末与立即取消；2027-01-02 已复验 `diagnoseCreemConfig`、`ord_` 前缀拒绝、能力门控、`getSubscription` 与 `dispute.created` 分发（`creem.mjs` 8/8 全绿、0 跳过）
- [x] **Alipay Sandbox（OpenAPI V3）**：V3 `precreate` + `closeOrder` / `page.pay` 与 `wap.pay` 签链 / 沙箱付款与公网 HTTPS 隧道真实 RSA2 异步通知（`TRADE_SUCCESS` 与退款回调、`"success"` 应答）/ 部分与全额退款 / `getRefund` / `getOrder`；2027-01-02 已复验 `diagnoseAlipayConfig`、`providerOptions.alipay.target` 与 `Alipay-Trace-Id` 记录（`alipay.mjs` 6/6 全绿、0 跳过）
- [x] **本地安全与忽略规则**：确认 `.env.sandbox`、`.sandbox-runs/` 与 `examples/cloudflare-worker/.dev.vars` 未被 Git 追踪

### 尚未完成的待补验证（后续按条件逐项收口）

1. **免费沙箱增量特性补测（无需主体/费用，随时可补）**
   - [x] **Stripe Test Mode 订阅恢复/变更 & `basil+` 退款实测**：已于 2027-01-02 实测通过 `getOrder("in_...")`、`refund("in_...")`、`getRefund()`、`cancelSubscription(scheduled)`、`resumeSubscription()` 与 `updateSubscription(productId + quantity + metadata)`
   - [ ] **Creem Test Mode 订阅恢复/升级实测**：当前测试账号已有订阅已处于 `canceled` 终态；新建一个测试订阅后运行 `node scripts/sandbox/creem.mjs --subscription sub_... --test-sub-lifecycle`，并实测一次 `updateSubscription()`（`/upgrade` 切换商品 + `quantity` 席位变更）
2. **海外 Live 真钱最小额闭环（待具备对应主体/收费站点并通过审核后执行）**
   - [ ] **Creem Live（约 `$1.00` 最低额）**：前提为拥有上线在自定义域名的真实收费产品站（含清晰定价、Terms/Privacy/Refund Policy 与匹配的支持邮箱）并通过 Creem Store KYC 审核（注：Creem 按**一网站一 Store** 审核，同一网站下的多个产品/套餐无需重复过审；不同域名的新收费站需建新 Store 单独过审，提现账户可复用）-> 创建细粒度权限 Live API Key + 公网 HTTPS Webhook -> 跑 `CREEM_CONFIRM_LIVE_CALL=true node scripts/sandbox/creem.mjs --live --keep-open` -> 真实付款 + 验证公网 `creem-signature` Webhook -> `--live --reconcile` -> 后台手动退款并验证 `refund.created` Webhook
   - [ ] **Stripe Live（`$0.50 USD` 最低额）**：前提为具备 Stripe 支持主体（如香港/海外公司及提现银行账户）并激活 Live（账号 2FA + Passkey 已于 2026-12-26 开启）-> 创建最小权限 `rk_live_...` 密钥 + Live Webhook -> 跑 `STRIPE_CONFIRM_LIVE_CALL=true node scripts/sandbox/stripe.mjs --live --keep-open --amount 50` -> 实付 + 验证公网 Webhook -> `--live --reconcile` -> `--live --refund` 验证 `refund()` + `getRefund()`
3. **国内生产商户 ¥0.01 真机闭环（待具备个体户/企业营业执照后执行）**
   - [ ] **支付宝 V3 生产商户（¥0.01）**：具备个体户/企业营业执照 + 备案域名（线上网站支付）或实体门店当面付资质后，跑 `ALIPAY_CONFIRM_LIVE_CALL=true node scripts/sandbox/alipay.mjs --live --keep-open` -> 他人支付宝实付 ¥0.01 + 公网 RSA2 回调 -> `--live --reconcile` -> `--live --refund`
   - [ ] **微信支付 APIv3 生产商户（¥0.01）**：具备个体户/企业 `mch_id` 与已认证 `appId` 后，按第 5 节 6 项清单跑 `WECHAT_CONFIRM_LIVE_CALL=true node scripts/sandbox/wechat.mjs --keep-open` -> 扫码实付 1 分 + 公网解密回调 + `closeOrder` 204 验签 + 部分/全额退款
