# Paykeel 全面技术审计、问题清单与演进解决方案

> **审计基线**：commit `6c14723`（`main` 分支）｜**审计日期**：2026-12-18｜**当前包版本**：`0.1.0`（尚未发布至 npm）

本文档系统汇总对 Paykeel 仓库（8 个核心/渠道/适配/测试包 + Cloudflare Worker 示例 + CI/发布流水线）的全面代码、协议、安全、工程化及开源生态评估结果，并对每个发现的问题给出明确的设计思路、修复方案与分阶段落地路线。

---

## 1. 当前项目进展快照

### 1.1 已达成的高质量基线

- **完整的多包架构**：8 个固定版本（`0.1.0`）ESM-only 包（`@paykeel/core`、`@paykeel/provider-{stripe,creem,alipay,wechat}`、`@paykeel/adapters`、`@paykeel/testing`、`paykeel`）+ 1 个 Hono/D1-ready `examples/cloudflare-worker`。
- **极致的 Edge 轻量体积**：零外部 npm 运行时依赖、零 `node:*` 导入，打包后各 provider gzip 仅约 `5–7 KiB`，4 渠道 Worker 全量打包（`wrangler deploy --dry-run`）仅 `51.60 KiB` gzip。
- **9 项本地门禁全部通过**（`pnpm run check` + `pnpm run test:coverage`）：
  - Biome（115 文件 0 报错）、`tsdown` 构建、全 workspace `tsc --noEmit`、`scripts/check-edge-purity.mjs`（53 文件 0 违规）
  - Node.js Vitest（10 文件 / 82 tests）与真实 Cloudflare `workerd`（**未开启 `nodejs_compat`**，10 文件 / 82 tests）全部通过
  - 覆盖率：Statements `94.59%` / Branches `84.08%` / Functions `98.36%` / Lines `95.20%`（全部超过 CI 设定的 90/80/95/90 门槛）
  - `dist/` ESM 冒烟、`publint --strict`、`attw --profile esm-only`、`wrangler deploy --dry-run` 全绿
- **真实网关沙箱验证**：Stripe Test Mode、Creem Test Mode、Alipay OpenAPI V3 沙箱均已打通真实公网下单与 Webhook 联调；**仅微信支付 APIv3 尚缺企业/个体户商户号的真实 1 分钱端到端实测**。
- **发布状态**：npm registry 实查 `paykeel` 与 `@paykeel/core` 均为 `404 Not Found`，尚未执行首次发布，无 Git tag 与 `.changeset/*.md`。

### 1.2 已符合行业最佳实践、后续迭代必须守住的亮点

后续修复与重构**严禁破坏**以下既有设计优势：

1. **五大金融与运行时不变量**：正安全整数最小货币单位、冻结能力矩阵（`capabilities`）门控、写操作超时标记 `isWriteUnknown: true` 禁止自动重试、Webhook 原始字节流先验签再解析/解密、基于 `(provider, eventId)` 的幂等边界。
2. **Stripe 最佳实践守住了最易踩的坑**：不传已废弃的 `payment_method_types`（保持 Dynamic Payment Methods）；主动避开了 `invoice.paid` vs `invoice.payment_succeeded`、`refund.created` vs `charge.refunded`、`checkout.session.completed (mode=subscription)` vs `invoice.paid` 三大重复记账陷阱。
3. **微信支付紧跟最新规范**：默认优先支持官方主推的「微信支付公钥 (`PUB_KEY_ID_...`)」，同时兼容存量 X.509 平台证书 PEM。
4. **Edge 安全防线**：默认 `1 MiB` 流式 Webhook 体积限制（HTTP `413`）、对外脱敏的 Webhook 错误响应（完整错误仅传 `onError`）。

---

## 2. 问题总览索引

| 编号     | 优先级 | 所属模块                                  | 核心问题                                                                                                                     | 目标阶段                         |
| -------- | ------ | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| **P0-1** | P0     | `examples/cloudflare-worker`              | D1 Webhook 幂等去重非原子事务（失败重试永久漏单）+ `localSeenEvents` 无界内存增长                                            | Phase 1（`0.1.0` 前）            |
| **P0-2** | P0     | `@paykeel/core` (`http.ts`)               | 出站请求未禁用 30x 重定向（自定义认证头泄露风险）、响应体无大小上限、超时取消死代码                                          | Phase 1（`0.1.0` 前）            |
| **P0-3** | P0     | `@paykeel/provider-stripe`                | 默认 `apiVersion` 过旧、`basil+` Invoice 跨版本断层、订阅 `cs_` 退款盲区、`refund.updated`+`refund.failed` 双发              | Phase 1（`0.1.0` 前）            |
| **P0-4** | P0     | `@paykeel/provider-wechat`                | `trade_state="REFUND"` 部分退款被误报全额退款、`REFUND.SUCCESS` 校验松散、header `trim` 不一致、缺真机实测                   | Phase 1（代码）+ Phase 2（真机） |
| **P1-1** | P1     | `@paykeel/provider-stripe` / Core         | 未对齐 Stripe 最佳实践（受限密钥 `rk_`、独立 Sandbox、`integration_identifier`、缺幂等头、缺风控/拒付事件、Stripe Tax 提示） | Phase 2                          |
| **P1-2** | P1     | `@paykeel/core/internal` (`webcrypto.ts`) | 全局 64-entry LRU 多租户抖动 + 每次 SHA-256 与全量拷贝开销 + ASN.1/X.509 边界校验不严                                        | Phase 2                          |
| **P1-3** | P1     | `@paykeel/provider-alipay`                | `fund_change="N"` 直接判终态成功、`metadata.alipay_target` 魔术键、缺 `notifyUrl` 静默建单、证书模式边界未明示               | Phase 2                          |
| **P1-4** | P1     | `@paykeel/provider-creem`                 | `Idempotency-Key` 语义待核实、未知前缀 key 默认落 `live`、pending 单伪造 `0 USD`、`getOrder` 未校验 `ord_`、缺重放窗口       | Phase 2                          |
| **P1-5** | P1     | `@paykeel/core` & 全渠道                  | 缺 `providerOptions` 逃生舱口与高频参数、丢失上游 `requestId`、`PaymentError` 序列化泄露 `raw`、零/三小数货币提示缺失        | Phase 3（`0.2.0`）               |
| **P1-6** | P1     | CI / Docs / 发布                          | CI 未实测 Deno & Bun、`CONTRIBUTING.md` Node 版本冲突、子包 README 相对链接断链、根/子 README 手工拷贝、未切 npm OIDC        | Phase 1（`0.1.0` 前）            |
| **P2-1** | P2     | `scripts/check-edge-purity.mjs`           | ~200 行手写 JS/TS 去注释词法状态机脆弱，应换 TypeScript Compiler AST                                                         | Phase 3                          |
| **P2-2** | P2     | `examples/cloudflare-worker`              | ~100 行手写 JSON body 校验样板，建议引入 `valibot` 示范规范写法                                                              | Phase 3                          |
| **P2-3** | P2     | 全生态扩展                                | 订阅恢复/变更、多渠道路由、更多框架适配器、原生 App 支付模式                                                                 | Phase 3+                         |
| **P2-4** | P2     | 证书高阶能力                              | 未来支持支付宝公钥证书模式/微信平台证书链时，应以独立可选子包引入 `@peculiar/x509`                                           | Phase 3+                         |
| **P2-5** | P2     | 仓库维护安全                              | 缺 Dependabot / CodeQL / TS 5.x 下游类型兼容测试                                                                             | Phase 2–3                        |

---

## 3. 逐项深度分析与解决方案

---

### P0-1：Cloudflare Worker 示例的 D1 幂等去重违反「原子事务」不变量

- **位置**：`examples/cloudflare-worker/src/index.ts:190-260`
- **问题分析**：
  1. `claimIdempotentWebhookEvent()` 独立执行 `INSERT OR IGNORE INTO paykeel_webhook_events ...` 并立即提交，随后才在 `applyVerifiedPaymentEvent()` 中执行下游账本入账。如果入账抛异常或 Worker 超时，网关收到 `500` 后发起重试，第二次调用 `INSERT OR IGNORE` 返回 `changes === 0`，直接当成重复事件返回 `200 OK`，**导致用户付款成功但永久漏发权益**——这与 `AGENTS.md` 第 5 条不变量（"in an atomic transaction before granting credits"）直接矛盾。
  2. 无 D1 绑定时的回退 `localSeenEvents = new Set<string>()` 无容量上限，长期运行存在内存泄漏风险。
- **解决思路与方案**：
  - **方案 A（推荐，D1 原生原子事务）**：在示例 schema 中补充一张极简 `paykeel_ledger_entries`（或 `paykeel_orders`）示范表，使用 **`env.DB.batch([...])`** 在单个 SQLite 事务中原子执行：
    1. `INSERT INTO paykeel_webhook_events (...) VALUES (...)`（**去掉 `OR IGNORE`**，利用主键/唯一约束冲突让整个 batch 自动回滚，业务侧精确捕获 `SQLITE_CONSTRAINT` / `UNIQUE constraint failed` 判定为重复事件并安全返回 `200`）；
    2. 同一个 `batch` 内执行账本入账 SQL（`INSERT INTO paykeel_ledger_entries ...` / `UPDATE ...`）。如果第 2 条失败，第 1 条自动回滚，网关重试时能再次完整执行。
  - **方案 B（需要跨外部服务调用时）**：若下游无法放入同一 SQL 事务，改用 `status` 状态机（`processing` → `processed`），捕获异常时显式删除或标记 `failed` 允许重试，并加 `processing` 超时接管。
  - **内存回退修复**：给 `localSeenEvents` 增加有界上限（如 1,000 条 FIFO 淘汰），避免示例被直接部署时 OOM。
  - **测试补齐**：在 `examples/cloudflare-worker/test/worker.test.ts` 增加故障注入测试——模拟入账失败返回 `500` 后，重放同一条签名 Webhook，断言第二次能成功入账且返回 `200`。

---

### P0-2：核心 `edgeFetchRaw` 未禁止重定向、无响应体大小上限、存在超时死代码

- **位置**：`packages/core/src/http.ts:153-242`
- **问题分析**：
  1. **重定向泄密风险**：`fetchImpl(url, { method, headers, body, signal })` 未传 `redirect`，默认 `"follow"`。虽然 Fetch 规范跨源会移除 `Authorization`，但**不会移除自定义认证头**（如 Creem 的 `x-api-key`、Alipay 的 `alipay-app-auth-token`）。支付 API 客户端绝不应盲目跟随 30x 跳转。
  2. **出站响应体无上限**：入站 Webhook 已有严格的 `1 MiB` 流式上限，但 `response.arrayBuffer()` 对上游响应体没有任何限制，恶意中间人或上游异常返回超大 body 可能击穿 Edge Worker 内存限制（128 MB）。
  3. **超时取消逻辑几乎是死代码**：第 224 行 `if (timedOut && response?.body && !response.body.locked)` 在 `response.arrayBuffer()` 开始后永远为 `false`（因为 `arrayBuffer()` 立即锁住流，V8 覆盖率也确认 225–226 行未覆盖）。
  4. **`edgeFetch` 遗留误用风险**：公开导出的 `edgeFetch()`（第 143 行）在拿到响应头后就 `clearTimeout(timer)`，不涵盖响应体读取超时，与 `edgeFetchRaw()` 语义分裂。
- **解决思路与方案**：
  - 在 `edgeFetchRaw` / `edgeFetch` 的 `fetchImpl` 参数中默认传 **`redirect: "error"`**（如极少数自定义代理场景确实需要，可在 `EdgeFetchOptions` 提供显式 opt-in 开关，默认严格禁止）。
  - 为 `EdgeFetchOptions` 增加 **`maxResponseBytes?: number`**（默认 `4 * 1024 * 1024`，即 `4 MiB`，传 `0` 禁用），复用与 `extractRawWebhook` 同源的流式 `reader.read()` 分块读取器：
    - 读取过程中实时累加字节数，超限立刻 `reader.cancel()` 并抛 `PaymentError({ code: "provider_error" })`；
    - 超时触发时直接 `reader.cancel()` + `controller.abort()`，彻底消除 `!response.body.locked` 死代码并保证响应流在 `workerd` 中确定性释放。
  - 在 `edgeFetch()` 的 JSDoc 中标记 `@deprecated` 或让其内部改由 `edgeFetchRaw` 实现（视是否需要流式消费决定），消除调用方误用。

---

### P0-3：Stripe 默认 API 版本过旧、跨版本断层、订阅退款盲区与退款双发

- **位置**：`packages/provider-stripe/src/index.ts:65, 422-475, 556-584` 与 `packages/provider-stripe/src/webhook.ts:82-100, 274-280`
- **问题分析**：
  1. **API 版本落后**：`DEFAULT_API_VERSION = "2025-02-24.acacia"`，相比 Stripe 当前最新稳定版 **`2026-11-18.endive`** 已落后近两年（跨越 `basil`、`clover`、`dahlia` 等多个大版本）。
  2. **`basil+` Invoice 协议断层**：从 `2025-03-31.basil` 起，Stripe 移除了 Invoice 顶层的 `payment_intent` 与 `charge` 字段（迁移到 `invoice.payments`）。当前 `webhook.ts:278` 对 `invoice.paid` 解析 `providerOrderId` 为 `stringOrId(object.payment_intent) ?? asString(object.id)`，在新版 API 下会回落成 `in_...`。但 `getOrder()` 和 `refund()` 均只接受 `cs_` / `pi_`（`refund` 还接受 `ch_`），直接传 `in_...` 会触发 `validation` 报错。
  3. **订阅 `cs_...` 退款盲区**：订阅 Checkout Session 的 `session.payment_intent` 恒为 `null`（真实支付挂载在 `session.invoice` 下）。因此：
     - `getOrder({ providerOrderId: "cs_..." })` 第 447 行 `extractRefundedAmountFromPaymentIntent(paymentIntent)` 恒返回 `0`，即使订阅首期发票已退款也感知不到；
     - `refund({ providerOrderId: "cs_..." })` 第 563 行直接因 `session.payment_intent` 为空而报错失败。
  4. **`refund.updated` + `refund.failed` 双发**：当异步退款由 `pending` 转为 `failed` 时，Stripe 会用两个不同的 `evt_` ID 同时发送 `refund.updated`（`previous_attributes.status === "pending"`）和 `refund.failed`。目前两处（第 96 行与第 99 行）都返回 `"refund.failed"`，导致即使做了 `(provider, eventId)` 去重仍会两次触发下游回调。
- **解决思路与方案**：
  - **升级默认 API 版本至 `2026-11-18.endive`**，同时保持对 `2025-02-24.acacia` 及以上版本的向后兼容读取（双路径字段解析）：
    - 提取 Invoice 关联的 `PaymentIntent` / `Charge` 时，依次读取新版 `invoice.payments.data[0].payment.payment_intent` / `.charge` 与旧版 `invoice.payment_intent` / `invoice.charge`；
    - `getOrder("cs_...")` 展开 `payment_intent.latest_charge` 与 `invoice.payments.data.payment.payment_intent.latest_charge`（注意控制 Stripe 最多 4 层 expand 限制，必要时对订阅单做一次补充 `GET /v1/invoices/{id}?expand[]=payments.data.payment.payment_intent.latest_charge`）；
    - `refund({ providerOrderId: "cs_..." })` 若 `session.payment_intent` 为空且 `session.invoice` 存在，自动通过 Invoice 解析底层 `pi_...` / `ch_...` 发起退款；同样支持直接传 `in_...` 到 `refund()` 与 `getOrder()`（或在解析失败时给出明确错误信息）。
  - **消除 `refund.failed` 双发**：在 `refund.updated` 中，仅当 `refundStatus === "succeeded"` 或 `refundStatus === "canceled"` 时映射（因为 `canceled` 不会触发 `refund.failed`，而 `failed` 会专门触发 `refund.failed`），并补充单元测试覆盖「同时订阅 `refund.created` + `refund.updated` + `refund.failed`」的所有状态流转。

---

### P0-4：微信支付部分退款语义错位、校验不一致与缺失真机实测

- **位置**：`packages/provider-wechat/src/helpers.ts:60-61, 165-215`、`packages/provider-wechat/src/webhook.ts:172-186`
- **问题分析**：
  1. **`trade_state === "REFUND"` 语义误导**：在微信支付 APIv3 中，只要订单发生过哪怕 1 分钱的部分退款，查单接口的 `trade_state` 就会变成 `"REFUND"`（转入退款），且查单接口不返回累计退款金额。目前 `helpers.ts:60` 直接映射为 `OrderStatus = "refunded"`，下游容易误以为全额已退。
  2. **退款 Webhook 校验不够严格**：`webhook.ts:178` 写的是 `if (eventType === "REFUND.SUCCESS" && refundStatus && refundStatus !== "SUCCESS")`，若上游报文异常缺失 `refund_status` 会被静默放行，与上面 `TRANSACTION.SUCCESS`（严格判 `tradeState !== "SUCCESS"`）不一致。
  3. **响应验签 Header 处理细微不一致**：`helpers.ts:187` 校验 `timestamp.trim()`，但第 210 行拼接验签报文使用的是未 trim 的原始 `timestamp` / `nonce`，且第 179 行 `signature.startsWith("WECHATPAY/SIGNTEST/")` 未先 trim。
  4. **未实测盲区**：尚未通过真实微信商户号跑通 `scripts/sandbox/wechat.mjs`（特别是 `closeOrder` 返回 HTTP `204 No Content` 空 body 时的 `Wechatpay-Signature` 验签、真实 `PUB_KEY_ID_` 公钥验证、退款异步通知）。
- **解决思路与方案**：
  - **校验一致性修复**：
    - `webhook.ts:178` 改为严格要求 `if (eventType === "REFUND.SUCCESS" && refundStatus !== "SUCCESS")` 抛 `validation` 错误；同理检查 `REFUND.ABNORMAL` / `REFUND.CLOSED` 的 `refund_status` 合理性；同时校验 `resource.original_type` 匹配预期值（`"transaction"` / `"refund"`）。
    - `helpers.ts` 统一在读取 `Wechatpay-Timestamp` / `Wechatpay-Nonce` / `Wechatpay-Signature` 后先做 `trim()`（HTTP 规范中 header field-value 允许 OWS，trim 后用于所有校验与验签报文拼接；**`rawBytes` 请求/响应体则严格保持原字节不动**）。
  - **解决 `trade_state === "REFUND"` 语义错位（两步策略）**：
    - 短期（兼容 0.1.x）：在 `OrderStatus` JSDoc、`provider-wechat` 注释及 `docs/providers/wechat.md` 中醒目标注——微信查单返回 `"refunded"` 对应微信的 `REFUND`（转入退款，包含部分退款），精确的已退金额与部分/全额判定必须通过本地退款账本 + `getRefund()` / 退款 Webhook 核对；
    - 中期（评估 0.2.0）：讨论是否在 `PaymentOrder` 中保留 `refundedAmount: undefined` 作为「上游未返回累计退款额，不能仅凭 `status` 推导全额已退」的显式信号，甚至为 `OrderStatus` 评估是否需要区分或提供 `refundState` 提示。
  - **真机 1 分钱联调清单**（见第 5 节 Phase 2）：用企业/个体户微信商户号实跑 Native 下单 → 扫码付 1 分钱 → 查单 → `closeOrder`（验证未支付单 204 响应验签）→ 部分退款/全额退款 → 退款查单 → 公网 Webhook 验签解密，结果回填 `docs/guides/sandbox-testing.md`。

---

### P1-1：全面对齐 Stripe 官方最新最佳实践

- **位置**：`packages/provider-stripe/src/*`、`packages/core/src/types.ts`、`docs/providers/stripe.md`、`.env.sandbox.example`
- **问题分析**：
  1. 文档和示例默认推 `sk_test_`/`sk_live_` 全权密钥与旧 Test Mode，不符合 Stripe 推荐的最小权限受限密钥 **`rk_test_` / `rk_live_`** 与独立 **Stripe Sandboxes** 最佳实践。
  2. 缺少 `2026-03-25.dahlia` 起推荐在 `checkout.sessions.create` 传入的 **`integration_identifier`** 支持。
  3. 仅 `createCheckout` 和 `refund` 发送了 `Idempotency-Key`；`closeOrder`、`cancelSubscription`、`createPortalSession` 未发幂等头，且未校验 `Idempotency-Key` 是否超过 Stripe 255 字符上限。
  4. 缺少生产订阅必备的**风控/拒付事件**：`charge.dispute.created`、`charge.dispute.closed`、`radar.early_fraud_warning.created`（Creem 侧也有 `dispute.created`）。
  5. 文档中未对 Stripe Tax 做出关键避坑提示（开启 `automatic_tax: { enabled: true }` 但未在 Dashboard/Registrations API 配置税务注册地时，Stripe 会静默收取 `$0` 税款）。
- **解决思路与方案**：
  - 在 `StripeProviderConfig` 增加可选 `integrationIdentifier?: string`（若未传或由用户指定，按 Stripe 规范附带随机后缀透传至 `checkout.sessions.create`）。
  - 为 `closeOrder`、`cancelSubscription`、`createPortalSession` 增加确定性/可选 `idempotencyKey` 并统一校验长度 `<= 255` 字节。
  - 在 `WebhookEventType` 中扩展风险类事件（如 `"dispute.created"` / `"dispute.closed"` / `"fraud.warning"`），先在 Stripe 与 Creem Provider 中映射，避免生产订阅被拒付时静默丢弃事件。
  - 更新 `docs/providers/stripe.md` 与 `.env.sandbox.example`：优先指导创建最小权限 `rk_*` 密钥（列出所需最小权限集合）与使用独立 Stripe Sandboxes，并在涉及 `automatic_tax` 时补充税务注册地核验步骤。

---

### P1-2：WebCrypto 多租户缓存抖动、性能拷贝与 ASN.1/X.509 边界严格化

- **位置**：`packages/core/src/internal/webcrypto.ts`
- **问题分析**：
  1. **多租户缓存抖动与额外哈希开销**：当前全局 `cryptoKeyCache`（64 条 LRU）在每次签名/验签时都把整段 PEM/密钥拷贝成 `ArrayBuffer` 再跑一次 `crypto.subtle.digest("SHA-256")`。对于每请求新建 provider 的 Worker 或拥有 >64 个商户的多租户 SaaS 平台，全局 64 条上限会持续 thrash，导致频繁重复 `importKey`。
  2. **`toArrayBuffer` 无条件拷贝**：第 155–159 行对每个 `Uint8Array` 都会 `new Uint8Array(bytes.byteLength)` 全量复制，处理 1 MiB Webhook 时会额外分配 1 MiB 内存。
  3. **ASN.1 DER & PEM 边界不够严格**：
     - `extractSpkiFromX509Certificate`（第 254 行）未检查 `certSeq.end === certDer.length`，允许证书 DER 尾部夹带任意垃圾字节；
     - `readDerElement`（第 211–222 行）允许非规范（non-canonical）DER 长度编码（例如长度 < 128 却用多字节长格式，或长格式含前导 `0x00`）；
     - `normalizeToSpkiDer`（第 448–454 行）面对**无 PEM 头的裸 Base64 X.509 证书**时，因为外层也是 `SEQUENCE -> SEQUENCE`，会误识别为 SPKI 导致 `subtle.importKey` 失败；
     - `extractPemBody`（第 353 行）遇到多块证书链 PEM 时静默只取第一块，若证书链顺序颠倒（根/中间证书在前）会静默验签失败而非给出清晰提示。
- **解决思路与方案**：
  - **两级缓存架构**：
    - 在各 provider 实例闭包内直接持有懒加载的 `Promise<CryptoKey>`（按配置字段作用域缓存，**零 SHA-256 哈希开销、零跨租户驱逐、随 provider 实例自然 GC**）；
    - 模块级全局 SHA-256 LRU 缓存仅作为「每次请求都动态 `createXxxProvider(...)`（如 Cloudflare Worker `fetch(req, env)`）」场景的底层共享加速，并把上限适度可配置或提升至 256，同时对高频相同引用做 `WeakMap`/轻量快速路径。
  - **零拷贝优化**：`toArrayBuffer(bytes)` 若满足 `bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer`，直接返回 `bytes.buffer`（只读传入 `crypto.subtle` 安全）；否则才 slice 拷贝。`bytesToBase64` 分片改用 `String.fromCharCode(...chunk)` 减少字符串拼接开销。
  - **严格 DER / X.509 解析**：
    - 校验 `certSeq.end === certDer.length` 拒绝尾部垃圾字节；
    - 强制 canonical DER 长度：长格式 `lengthBytes === 0`（indefinite length）拒绝、首字节 `0x00` 拒绝、解码后长度 `< 128` 却用长格式拒绝；
    - 对裸 Base64 公钥/证书：先按 SPKI 结构检查第二个元素是否为 `BIT STRING` 且第一个元素 `AlgorithmIdentifier` 含 `rsaEncryption` OID；若第一个子元素本身包含 X.509 `tbsCertificate` 特征（`[0]` version / `INTEGER` serialNumber），自动走 `extractSpkiFromX509Certificate`；
    - 检测到多个 `-----BEGIN CERTIFICATE-----` 块时，明确抛 `validation` 提示只传入单个叶子/平台证书（或文档化仅取首个叶子证书并校验其结构）。
    - 在 `packages/core/test/webcrypto.test.ts` 中新增非规范 DER、尾部垃圾字节、裸 Base64 X.509 证书、多证书链 PEM 的回归测试。

---

### P1-3：Alipay OpenAPI V3 协议细节优化

- **位置**：`packages/provider-alipay/src/{index,helpers,webhook}.ts`、`docs/providers/alipay.md`
- **问题分析**：
  1. `index.ts:637` 将 `fund_change === "N"` 一律直接映射为 `status: "succeeded"`。虽然同一 `out_request_no` 幂等重放成功退款时会返回 `"N"`，但在部分异步银行卡退回处理中场景也可能返回 `"N"`，直接判终态成功有误判风险。
  2. `index.ts:426` 使用魔术键 `metadata.alipay_target`（`"page"` / `"wap"`）把渠道控制参数混入业务 `metadata`。
  3. `index.ts:372` 当既未传 `input.notifyUrl` 也未配置 `config.defaultNotifyUrl` 时静默建单（无异步回调，容易让接入方疑惑为什么收不到支付成功通知）。
  4. 当前仅支持**普通公钥模式**，不支持资金类接口和大商户常用的**公钥证书模式**（`app_cert_sn` / `alipay_root_cert_sn`），文档未显式划清边界。
  5. 缺少可选的 `notify_time` 重放容忍窗口（需注意支付宝异步通知最长重试 25 小时，故不能默认 300s，应由调用方按需开启）。
- **解决思路与方案**：
  - `fund_change === "N"` 处：当 `refund_fee` 与本次请求一致且接口返回 `10000` 时，检查是否存在 `gmt_refund_pay` 或明确提供策略/文档指引：若需强确认终态，推荐结合 `getRefund()`（查 `refund_status === "REFUND_SUCCESS"`）或异步退款通知；同时审慎评估是否将无 `gmt_refund_pay` 的 `fund_change === "N"` 映射为 `"pending"` 或在响应中保留清晰说明。
  - 引入类型安全的 `providerOptions.alipay.target`（`"page" | "wap"`），保留对 `metadata.alipay_target` 的向后兼容并标注废弃，剥离内部控制键避免污染传给支付宝的 `passback_params`。
  - 在文档中显式标注：① 仅支持普通公钥模式（证书模式规划见 P2-4）；② 强烈建议配置 `defaultNotifyUrl`；③ `gateway.do` GET 链接存在浏览器/网关 URL 长度上限，避免塞入过大 `metadata`/`description`。
  - 在 `AlipayProviderConfig` 提供可选 `webhookToleranceSeconds?: number`（默认 `0` 不拦截延迟重试，配置正整数时基于 `notify_time` 东八区时间做防重放校验）。

---

### P1-4：Creem 协议细节与边界加固

- **位置**：`packages/provider-creem/src/{index,helpers,webhook}.ts`、`docs/providers/creem.md`
- **问题分析**：
  1. `index.ts:267` 发送了 `Idempotency-Key` 头，需与 Creem 官方最新文档核实其 `/v1/checkouts` 是否真正按此头防重（历史版本中 Creem 仅通过 `request_id` 关联而不做服务端幂等防重）。
  2. `helpers.ts:38`：若传入既非 `creem_test_` 也非 `creem_live_` 前缀的 `apiKey` 且未显式指定 `mode`，默认静默落入 `"live"` 生产环境，对金融 SDK 偏危险。
  3. `index.ts:381-391`：pending 状态的 checkout 因上游不返回金额，强行构造 `{ amount: 0, currency: "USD" }`，对于 EUR/GBP/CNY 商品会返回误导性的假金额和假币种。
  4. `index.ts:360`：`getOrder()` 仅识别 `tran_`，其余前缀直接塞进 `/v1/checkouts?checkout_id=...`，若用户误传 `ord_...`（Creem Order ID）会收到上游难懂的 404/400，而非清晰的 `validation` 提示。
  5. Webhook 缺少可选的时间戳防重放校验（签名覆盖的 JSON 中有 `created_at`）。
- **解决思路与方案**：
  - 核实 Creem 官方 API 文档：若确认不支持 `Idempotency-Key`，移除无效 header 并在文档明确提醒「Creem 建单重试需业务侧先查状态或接受生成新 checkout session」。
  - `helpers.ts` 遇到未知前缀 `apiKey` 且未显式指定 `mode` 时，抛 `PaymentError({ code: "validation" })` 要求显式传入 `mode: "test" | "live"`，杜绝误连生产环境。
  - 针对 pending 订单金额缺失：在 `0.2.0` 评估让 `PaymentOrder.money` 支持 `Money | undefined`（与 `CheckoutSession` 保持一致），或在 `0.1.x` 中至少在文档强提示 pending 状态金额可能为占位值，切勿用于对账。
  - `getOrder()` 明确校验前缀：仅允许 `ch_` 和 `tran_`，遇到 `ord_` 时直接抛清晰的 `validation` 错误并提示应传入 `checkout_id (ch_...)` 或 `transaction_id (tran_...)`。
  - 新增可选 `webhookToleranceSeconds?: number`（默认 `0` 兼容延迟重试，开启后基于签名体内的 `created_at` 校验窗口）。

---

### P1-5：统一抽象层的生产扩展性缺口（逃生舱口、排障追踪、错误脱敏与币种规范）

- **位置**：`packages/core/src/{types,errors,money}.ts` 及全部 4 个 provider
- **问题分析**：
  1. **无逃生舱口（最大落地痛点）**：统一接口必然只能抽象最大公约数，但真实生产几乎必然需要少量渠道特有参数——如 Stripe 的 `quantity`（多席位）、`trialDays`、`allowPromotionCodes`、`automaticTax`、`locale`，微信 H5 的 `h5_info: { type, wap_url, wap_name }`（目前硬编码 `{ type: "Wap" }` 无法自定义），支付宝的 `disable_pay_channels` / `goods_detail`。若完全无法透传，用户遇到任何一个特有参数就会被迫弃用整个 SDK。
  2. **丢失上游请求追踪 ID**：排障资金问题给支付网关提工单时，`Stripe-Request-Id`、`Wechatpay-Request-Id`、`Alipay-Trace-Id` 是最关键的凭证，但目前 `PaymentError` 和返回对象均未提取保留。
  3. **`PaymentError.raw` 易泄露到日志**：`raw` 是可枚举属性且无 `toJSON()`，若业务方直接 `console.error(JSON.stringify(err))` 或写入 Sentry/Datadog，可能把完整的上游敏感报文或超大响应对象直接打入日志。
  4. **零小数/三小数货币易引发 100 倍扣款事故**：`JPY` / `KRW` / `VND`（0 位小数）和 `BHD` / `KWD` / `OMR`（3 位小数）在 Stripe 上的 minor unit 规则与 USD/CNY（÷100）不同，文档目前把 minor unit 笼统等同于 cents/fen。
- **解决思路与方案**：
  - **分级扩展模型**：
    - 高频跨渠道概念升级为一等可选字段：`CreateCheckoutInput` 增加 `quantity?: number`（正整数，默认 1，Stripe `line_items[0].quantity` / Creem `units`）；
    - 渠道专属参数统一收敛到强类型的 **`providerOptions?: { stripe?: StripeCheckoutOptions; creem?: CreemCheckoutOptions; alipay?: AlipayCheckoutOptions; wechat?: WechatCheckoutOptions }`**，白名单式校验并映射到上游请求体，既保留类型安全又不破坏统一契约。
  - **全链路 `upstreamRequestId` 提取**：在 `PaymentError` 新增 `requestId?: string`（并在 `edgeFetchRaw` / 各 provider 映射中自动提取 `request-id` / `stripe-request-id` / `wechatpay-request-id` / `alipay-trace-id`），同时可选暴露在关键结果对象或调试元信息中。
  - **`PaymentError` 安全序列化**：实现 `toJSON()` 方法，默认输出 `{ name, code, message, provider, status, providerCode, requestId, isWriteUnknown }`，**默认排除 `raw`**（业务侧仍可通过 `err.raw` 显式读取），防止敏感报文意外落日志。
  - **货币文档与辅助工具**：在 `README.md`、`AGENTS.md`、`docs/providers/stripe.md` 和 `packages/core/src/money.ts` 注释中增加零小数/三小数货币对照表与示例，必要时提供 `getCurrencyExponent(currency)` 辅助函数提醒接入方。

---

### P1-6：工程化、多运行时宣传一致性与 npm 首次发布就绪

- **位置**：`.github/workflows/{ci,release}.yml`、`CONTRIBUTING.md`、`packages/provider-*/README.md`、`packages/paykeel/README.md`
- **问题分析**：
  1. **宣传与 CI 实测脱节**：文档全面宣称原生支持 Cloudflare Workers、Vercel Edge、**Deno、Bun** 和 Node.js 20+，但 `.github/workflows/ci.yml` 只跑了 Node 20/22/24 和 `workerd`，从未在 CI 里跑过 Deno 和 Bun。
  2. **Node 版本要求冲突**：根 `package.json:8` 要求 `node >= 22.0.0`，而 `CONTRIBUTING.md:7` 仍写 `Node.js >= 20.0.0`，贡献者照文档用 Node 20 本地跑 `pnpm run check` 会失败。
  3. **npm 展示文档瑕疵**：
     - 4 个 `packages/provider-*/README.md` 末尾均写 `See the full Xxx guide in docs/providers/xxx.md.`（纯文本相对路径，发布到 npmjs.com 后无法访问）；
     - `packages/paykeel/README.md` 与根 `README.md` 是手工双份维护，极易漂移。
  4. **npm 发布认证方式升级**：当前 `.github/workflows/release.yml` 依赖传统 `NPM_TOKEN` Secret，2026 年推荐迁移至 **npm OIDC Trusted Publishing**（零长期密钥泄露风险）。
- **解决思路与方案**：
  - **补齐 Deno & Bun CI 矩阵**：在 `.github/workflows/ci.yml` 中复用 `dist-artifacts` 新增两个轻量 job（各 ~15 行 YAML）：
    - `verify-deno-runtime`：`denoland/setup-deno@v2` + 运行 `deno run --allow-read scripts/test-dist-smoke.mjs`（或在 `scripts/test-dist-smoke.mjs` 中保持纯 Web Standard / `node:assert` 兼容）；
    - `verify-bun-runtime`：`oven-sh/setup-bun@v2` + 运行 `bun scripts/test-dist-smoke.mjs`。
  - **同步 `CONTRIBUTING.md`**：明确区分「本地开发/构建工具链要求 Node.js >= 22」与「产物运行时支持 Node.js >= 20 / Workers / Deno / Bun」。
  - **修复子包 README 与一致性门禁**：
    - 将 4 个 `packages/provider-*/README.md` 改为完整的 GitHub 链接（`https://github.com/AllureCurtain/paykeel/blob/main/docs/providers/xxx.md`），并补充安装命令与直导示例；
    - 在 `scripts/check-packages.mjs` 中加一项校验：断言 `packages/paykeel/README.md` 与根 `README.md` 内容一致（或自动同步脚本），防文档漂移。
  - **npm 首次发布 & OIDC 迁移步骤**：
    1. 尽快在 npm 创建 `@paykeel` org 并完成 `0.1.0` 首次发布，占住 `paykeel` 与 `@paykeel/*` 命名空间（首次创建新包需临时使用 Granular Access Token 配 `NPM_TOKEN`）；
    2. 8 个包创建完毕后，在 npm 包设置里为每个包绑定 GitHub Actions Trusted Publisher（`AllureCurtain/paykeel` + `release.yml`），随后删除 `NPM_TOKEN` Secret，实现纯 OIDC 无密钥发布 + SLSA provenance 签名。

---

### P2-1 ~ P2-5：中长期工程质量与生态演进

- **P2-1：AST 替代手写词法状态机（`scripts/check-edge-purity.mjs`）**
  - **现状**：脚本内有约 200 行手写 `stripCommentsPreserveLines` / `maskStringLiterals` 正则与字符状态机，面对复杂模板字符串嵌套或正则字面量存在隐蔽边界风险。
  - **方案**：仓库开发依赖已安装 `typescript`，直接用 `ts.createSourceFile()` 遍历 AST 检查 `ImportDeclaration` / `ExportDeclaration` / `CallExpression (require / import)` 及 `Identifier`（跳过属性访问与声明名），代码可缩减一半且 100% 语法精准。
- **P2-2：示例应用引入 `valibot`（`examples/cloudflare-worker`）**
  - **现状**：`examples/cloudflare-worker/src/index.ts` 手写了 ~100 行 JSON 入参逐字段类型校验。
  - **方案**：在 example 中使用极轻量的 `valibot`（Edge 原生、tree-shakeable 仅 ~1–2 KB）定义 checkout / refund / subscription / portal 请求 schema，作为「Paykeel + Hono + Valibot + D1」最佳实践样板（不引入到任何 `packages/*` 中，零影响 SDK 本体零依赖定位）。
- **P2-3：业务能力扩展（`0.2.x`+）**
  - 订阅生命周期补全：`resumeSubscription`（取消 `cancel_at_period_end`）、`updateSubscription`（升降档/调整席位）；
  - 多渠道路由层：`createPaymentRouter({ stripe, alipay, wechat, creem })`，减少业务层重复写 `switch (channel)`；
  - 移动端原生支付模式：`mode: "app"`（支付宝 `alipay.trade.app.pay`、微信 `/v3/pay/transactions/app`）；
  - 框架适配扩展：Express / Fastify / Node `IncomingMessage`、SvelteKit / Elysia Webhook 适配。
- **P2-4：高阶 X.509 证书能力拆分独立可选包**
  - 若未来需求覆盖「支付宝公钥证书模式（`app_cert_sn` / `alipay_root_cert_sn`）」或「微信平台证书 `/v3/certificates` 自动下载、证书链验签与自动轮换」，**不要在 `@paykeel/core` 里手写完整 RFC 5280 证书链验证器**，应拆分为独立可选包（如 `@paykeel/x509`），内部引入 `@peculiar/x509` 实现安全审计完备的证书解析与链验证，同时保持核心包继续零依赖。
- **P2-5：仓库安全与下游兼容自动化**
  - 增加 `.github/dependabot.yml` 定期巡检 GitHub Actions 与 devDependencies；
  - 启用 GitHub CodeQL 扫描与 Secret Scanning；
  - 由于仓库使用前沿 `typescript@^6.0.2` 构建 `.d.ts`，建议在 CI 中增加一个小型 TypeScript 5.x 下游消费端 `tsc --noEmit` 检查，确保产物声明文件对主流 TS 5.x 用户 100% 兼容。

---

## 4. 开源库替代方案评估（什么该自研，什么该借力）

评估原则：**守住 Paykeel「海外 + 国内四渠道统一、零 Node 依赖、零外部运行时依赖、原生跑在无 `nodejs_compat` 的 Edge Runtime」的差异化护城河，只在非核心周边借力成熟库。**

| 层面                  | 现有主流开源库                    | 实测/生态评估（2026）                                                                                                               | 决策建议                                                                       |
| --------------------- | --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **支付渠道（海外）**  | `stripe` (v23)                    | 支持 `createFetchHttpClient` + `createSubtleCryptoProvider` 跑 Workers，但包体大（含完整资源树）                                    | **继续自研**：Paykeel 仅需 ~10 个接口，自写版 gzip ~5.7 KB 且统一错误/超时契约 |
| **支付渠道（海外）**  | `creem` (`armitage-labs/creem`)   | Speakeasy 生成，携带 `zod` 等运行时依赖，体积大                                                                                     | **继续自研**：保持零依赖与极简契约                                             |
| **支付渠道（国内）**  | `alipay-sdk`、`wechatpay-node-v3` | 深度依赖 Node `crypto`/`fs`/`urllib`/`axios`/`stream`，**无法运行在无 `nodejs_compat` 的 Edge Runtime**                             | **必须自研**：这正是 Paykeel 最核心的差异化壁垒                                |
| **统一支付抽象**      | `@paykit-sdk/core` (v1.4)         | 聚焦 Stripe/Polar/Paddle，**完全不支持支付宝和微信支付**，且依赖各家官方 SDK                                                        | **不可替代**：赛道定位互补，Paykeel 覆盖中美跨境全栈                           |
| **X.509 / ASN.1**     | `@peculiar/x509`                  | 纯 WebCrypto、RFC 5280 完备，但会带入 `asn1js`/`pvtsutils`/`tslib` 依赖树                                                           | **核心不引入；未来做完整证书链/支付宝证书模式时拆独立可选包引入**              |
| **加密基础库**        | `jose` (v6.2.9)                   | 零依赖 Edge-first，但不支持 PKCS#1（国内支付宝/微信后台大量导出）也不提供裸 RSA/AES-GCM 报文 API                                    | **不引入**：与支付网关底层签名格式不匹配，引入反而增加适配层                   |
| **加密/编码库**       | `@oslojs/*`、`@noble/*`           | `@oslojs/asn1` 与 `@oslojs/crypto` 已于 2026 年 7 月废弃；`@noble/*` 纯 JS 实现速度与防侧信道弱于原生 C++/BoringSSL `crypto.subtle` | **不引入**                                                                     |
| **构建校验脚本**      | `typescript` Compiler API         | 仓库已有开发依赖                                                                                                                    | **应当采用**：替换 `scripts/check-edge-purity.mjs` 的 ~200 行手写词法状态机    |
| **示例入参校验**      | `valibot`                         | Edge 极轻量（~1–2 KB），零影响 SDK 核心依赖                                                                                         | **应当采用（仅限 `examples/*`）**：替代 100 行手写 JSON 校验代码               |
| **未来 Webhook 渠道** | `standardwebhooks`                | Polar / Svix 等现代海外渠道通用规范                                                                                                 | **后续扩展新渠道时优先复用标准规范**                                           |

---

## 5. 分阶段落地路线图与验收标准

### Phase 1：止血修复 + `0.1.0` 首次发布（建议立即执行，约 0.5–1 天）

- [x] **修复 P0-1**：改造 `examples/cloudflare-worker` D1 去重为 `DB.batch` 单事务原子写入 + 有界本地 fallback + 失败重试单测。
- [x] **修复 P0-2**：`edgeFetchRaw` 默认 `redirect: "error"` + 流式 `maxResponseBytes`（默认 4 MiB）+ 超时 `reader.cancel()` 消除死代码。
- [x] **修复 P0-3**：Stripe 升级默认 `apiVersion` 至 `2026-11-18.endive`、修复 `basil+` Invoice `providerOrderId` 与订阅 `cs_` 查退款/退款、消除 `refund.updated` + `refund.failed` 双发。
- [x] **修复 P0-4（代码部分）**：WeChat 严格校验 `REFUND.SUCCESS` 的 `refund_status`、统一验签 header `trim()`、在代码注释和 `docs/providers/wechat.md` 醒目标注 `trade_state="REFUND"` 包含部分退款。
- [x] **修复 P1-6**：
  - [x] 在 `.github/workflows/ci.yml` 增加 Deno & Bun 运行 `scripts/test-dist-smoke.mjs`；
  - [x] 统一 `CONTRIBUTING.md` 与根 `package.json` 的 Node 版本要求；
  - [x] 修复 4 个 `packages/provider-*/README.md` 绝对链接，增加根与 `packages/paykeel/README.md` 一致性校验；
- [ ] **执行首次发布**（本地门禁、`README.md` badges 与 OIDC 发布流程文档已就绪，待推送 `main`、在 npm 首次发布并打 tag）：
  - [x] 全量运行 `pnpm run check` + `pnpm run test:coverage` 通过；
  - [ ] 推送 `main` 确认 GitHub Actions 全绿（含 Node 20/22/24 + workerd + Deno + Bun）；
  - [ ] 在 npm 占住 `paykeel` 与 `@paykeel` org，完成 `0.1.0` 发布并随后切换为 **npm OIDC Trusted Publishing**；
  - [ ] 打 `v0.1.0` tag、发布 GitHub Release，并在 `README.md` 添加 CI / npm / license badges（badges 已添加）。

### Phase 2：真机收口 + 协议与安全深度加固（`0.1.1` / `0.1.2`）

- [ ] **完成 P0-4（真机联调）**：准备微信支付企业/个体户商户号，实跑 `scripts/sandbox/wechat.mjs` 1 分钱全链路（下单、支付回调、`closeOrder` 204 验签、部分/全额退款与退款通知），更新 `docs/guides/sandbox-testing.md`。
- [x] **落地 P1-1**：Stripe 对齐受限密钥 `rk_*` 与 Sandboxes 文档、支持 `integrationIdentifier`、补齐 `Idempotency-Key` 与 255 字符校验、补充 Stripe Tax 税务注册提示。
- [x] **落地 P1-2**：`CryptoKey` 懒缓存下沉至 provider 实例消除多租户 LRU 抖动、`toArrayBuffer` 零拷贝优化、严格化 canonical DER / 尾部字节 / 裸 Base64 X.509 校验并补齐 OpenSSL 交叉测试向量。
- [x] **落地 P1-3 & P1-4**：收口 Alipay（`fund_change="N"` 细化、可选 `webhookToleranceSeconds`、证书模式边界文档）与 Creem（核实 `Idempotency-Key`、未知前缀 key 禁止静默落 `live`、`ord_` 前缀校验、可选重放窗口）。
- [x] **落地 P2-5**：配置 `.github/dependabot.yml`、CodeQL 与 TS 5.x 消费端 `.d.ts` 兼容检查。

### Phase 3：生产级扩展性跃升（`0.2.0`）

- [x] **落地 P1-5**：设计并实现类型安全 `providerOptions` + `quantity` + WeChat H5 自定义 `h5Info`；全链路透传 `requestId`；实现 `PaymentError.toJSON()` 脱敏 `raw`；完善零/三小数货币提示与工具。
- [x] **落地风控/争议事件**：在 `WebhookEventType` 增加 `dispute.created` / `dispute.closed` 等事件并接入 Stripe 与 Creem。
- [x] **落地 P2-1 & P2-2**：用 TypeScript Compiler AST 重写 `scripts/check-edge-purity.mjs`；在 `examples/cloudflare-worker` 引入 `valibot`。
- [x] **落地 P2-3（多渠道路由）**：新增核心 `createPaymentRouter`（`PaymentRouter`）与适配器多渠道 Webhook 路由（`createWebhookRouter`、`createHonoWebhookRouter`、`createTanStackWebhookRouter`、`createNextWebhookRouter`，兼容 Hono / TanStack / Next.js 同步与异步 `params`）。
- [x] **发布前二次加固（Pre-release Hardening）**：
  - Stripe：`integrationIdentifier` 改为确定性静态字符串（不追加随机后缀，<=200 字符 `[A-Za-z0-9_.-]`，保证 Edge 重试幂等安全）；取消 `createPortalSession` 与 `cancelSubscription` 的自动默认 `Idempotency-Key` 合成（仅 `createCheckout`/`refund`/`closeOrder` 自动生成，显式传入仍校验 `<=255` UTF-8 字节）；修正 Invoice 展开路径为 `expand[]=payments.data.payment.payment_intent`（4 层上限，必要时再补查 `payment_intents/{id}?expand[]=latest_charge`）；未知 `apiKey` 前缀未显式传 `mode` 时抛 `validation`；`getOrder("in_...")` 未支付/失败发票使用 `amount_due`。
  - Alipay：异步 Webhook 默认忽略 `TRADE_FINISHED`（防 `TRADE_SUCCESS` 3 个月后新 `notify_id` 二次入账，适配器返回 200 `"success"`），老版不可退款合约可通过 `acceptTradeFinished: true` 显式开启；`getOrder()` 保持将 `TRADE_FINISHED` 映射为 `"succeeded"`。
  - Cloudflare Worker 示例：`isDuplicateWebhookEventError` 收紧为仅匹配 `paykeel_webhook_events` 约束冲突（防止吞掉下游账本表的 UNIQUE 约束错误），并在 `/api/checkout` 透传可选 `quantity`。
- [x] **落地 P2-3（订阅恢复/变更 + Node 适配 + 可视化 Mock Checkout + 15 分钟集成指南）**：已合入 `resumeSubscription` / `updateSubscription`、`createNodeWebhookHandler`/`Router`、`createMockCheckoutServer`、`diagnose*Config` 及联调状态记录器（`scripts/sandbox/_state.mjs` + `status.mjs`）。
- [ ] **按需规划 P2-3（其余项）、P2-4 与真钱/增量验证收口**：移动端原生 `mode: "app"` 支付模式、基于 `@peculiar/x509` 的独立证书扩展包 `@paykeel/x509`，以及 [docs/guides/sandbox-testing.md](./guides/sandbox-testing.md) 第 6 节所列的待补沙箱订阅实测与四渠道 Live 真钱闭环验收。
