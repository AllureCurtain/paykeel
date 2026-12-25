# Paykeel 15 分钟业务接入指南 & 生产架构手册

本指南面向首次将 Paykeel 接入真实业务的开发者，覆盖「零沙箱本地闭环 → 多渠道装配 → 原子去重入账 → 前后端联调 → 上线前自检」完整路径。可直接对照 [examples/nextjs-app-router](../../examples/nextjs-app-router/README.md) 或 [examples/cloudflare-worker](../../examples/cloudflare-worker) 拷贝落地。

---

## 1. 架构总览

支付系统的第一条铁律：**浏览器回跳页不可信，只有服务端通过加密验签的异步 Webhook（或服务端主动 `getOrder()` 查单）才能驱动发权益/入账**。

```mermaid
sequenceDiagram
  autonumber
  actor User as 用户浏览器 / 微信客户端
  participant App as 业务服务端 (Next.js / Worker / Express)
  participant DB as 业务数据库 (PostgreSQL / D1)
  participant GW as 支付网关 (Stripe / Creem / 支付宝 / 微信 / Mock)

  User->>App: POST /api/checkout (sku, channel)
  Note over App: 按服务端商品目录定价 (绝不信任前端金额)
  App->>DB: 写入 pending 订单 (order_id, amount, currency)
  App->>GW: router.createCheckout(channel, { orderId, ... })
  GW-->>App: CheckoutSession (checkoutUrl / qrCodeUrl / clientParams)
  App-->>User: 返回收银台参数

  User->>GW: 跳转 / 扫码 / 唤起 JSAPI 完成支付
  GW-->>User: 回跳 successUrl (仅展示「确认中」，不发权益)

  GW->>App: POST /api/webhooks/:provider (原始字节 + 签名头)
  Note over App: Paykeel 原始字节验签 & 标准化为 NormalizedWebhookEvent
  App->>DB: 单事务原子去重 (webhook_events) + 订单置位 + 账本/权益入账
  App-->>GW: 按渠道协议返回 200 ACK ("success" / { code: "SUCCESS" } / { received: true })

  User->>App: 轮询 GET /api/orders/:orderId (查自己数据库)
  App->>DB: 查询订单与权益状态
  App-->>User: 返回 succeeded，前端解锁功能
```

---

## 2. 渠道组合与商业模式建模

### 2.1 四大官方渠道能力矩阵

| 能力                | Stripe (`paykeel/stripe`)     | Creem (`paykeel/creem`)           | 支付宝 V3 (`paykeel/alipay`)   | 微信支付 V3 (`paykeel/wechat`) |
| ------------------- | ----------------------------- | --------------------------------- | ------------------------------ | ------------------------------ |
| `checkoutModes`     | `redirect`                    | `redirect`                        | `redirect`（PC/WAP）、`qrcode` | `qrcode`、`jsapi`、`h5`        |
| 一次性付款          | 支持                          | 支持（目录 `productId` 定价）     | 支持                           | 支持                           |
| 自动续费订阅        | 支持（含取消/恢复/升降级）    | 支持（含取消/恢复/升级/改座位数） | 不支持                         | 不支持                         |
| 客户自助门户        | 支持 (`createPortalSession`)  | 支持 (`createPortalSession`)      | 不支持                         | 不支持                         |
| 服务端 API 退款     | 支持 (`refund` / `getRefund`) | 不支持（走 Dashboard）            | 支持 (`refund` / `getRefund`)  | 支持 (`refund` / `getRefund`)  |
| 关单 (`closeOrder`) | 支持（Session 过期）          | 不支持                            | 支持                           | 支持                           |
| Webhook 验签算法    | HMAC-SHA256                   | HMAC-SHA256                       | RSA-SHA256（公钥模式）         | RSA-SHA256 + AES-256-GCM 解密  |

### 2.2 出海 + 国内混合变现架构（推荐）

绝大多数同时面向海外与国内用户的 SaaS / AI 工具，不需要强行把支付宝和微信做成自动扣款签约，最佳建模方式是**「网关层差异化收款，业务层统一权益模型」**：

- **海外渠道（Stripe / Creem）**：开启自动续费订阅，使用 Paykeel 统一订阅生命周期接口：
  - `cancelSubscription({ subscriptionId, cancelAtPeriodEnd: true })`：周期末取消（保留剩余时长）；
  - `resumeSubscription({ subscriptionId })`：恢复已排期取消或暂停的订阅；
  - `updateSubscription({ subscriptionId, productId, prorationBehavior })`：升级/降级套餐或调整座位数（Creem 需将换套餐 `productId` 与改座位数 `quantity` 分开调用）；
  - `createPortalSession({ customerId, returnUrl })`：一键跳转官方账单门户换卡、下载发票。
- **国内渠道（支付宝 / 微信支付）**：销售「30 天通行证 / 365 天通行证 / 积分加油包」一次性商品。
- **业务侧统一落库**：所有渠道最终都收敛到同一张用户权益表（`entitlement_expires_at` 顺延叠加 + `ledger_entries` 积分/流水账本）：
  - 订阅首付 / 续费：`entitlement_expires_at = GREATEST(COALESCE(entitlement_expires_at, NOW()), period_end)`；
  - 国内 30 天通行证：`entitlement_expires_at = GREATEST(COALESCE(entitlement_expires_at, NOW()), NOW()) + INTERVAL '30 days'`；
  - 订阅取消（`subscription.canceled`）：仅标记自动续费关闭，不再续期，不提前剥夺用户已付费周期内的权益。

---

## 3. 无沙箱 5 分钟本地跑通全栈闭环

在申请 Stripe / Creem / 支付宝 / 微信商户号之前，安装单包 `pnpm add paykeel`，使用 `paykeel/testing` 内置的 `MockProvider` 与 `createMockCheckoutServer`，即可在本地浏览器完整走通真实签名、收银台、重复 Webhook 重放、退款与拒付流程：

```ts
import { createPaymentRouter } from "paykeel";
import { createNextWebhookRouter } from "paykeel/adapters";
import { createMockCheckoutServer, MockProvider } from "paykeel/testing";

// 1. 开启本地可视收银台 URL
const mockProvider = new MockProvider({
  name: "mock",
  checkoutBaseUrl: "/api/dev/paykeel",
});

export const router = createPaymentRouter({ mock: mockProvider });

// 2. 挂载真实 Webhook 验签入口（与生产代码完全一致）
export const handleWebhook = createNextWebhookRouter({
  providers: router,
  onEvent: async (event, _request, providerKey) => {
    console.log(`[${providerKey}] ${event.type} order=${event.orderId}`);
    // 在此调用你的数据库单事务原子入账逻辑
  },
});

// 3. 挂载本地模拟收银台（仅开发环境启用！）
// 通过 onWebhookRequest 进程内直调 Webhook，避免 Next.js / Worker 本地环回 HTTP 死锁
export const handleDevCheckout = createMockCheckoutServer({
  provider: mockProvider,
  basePath: "/api/dev/paykeel",
  onWebhookRequest: (signedRequest) =>
    handleWebhook(signedRequest, { params: { provider: "mock" } }),
});
```

启动开发服务器后：

1. 调用业务下单接口拿到 `checkoutUrl`（形如 `/api/dev/paykeel/checkout/ord_xxx`），在浏览器打开；
2. 点击 **Simulate Payment Succeeded** 触发带真实 HMAC-SHA256 签名的 Webhook 推送；
3. 连续点击 **Replay Last Webhook (Test Idempotency)** 验证数据库幂等去重不会重复发放权益；
4. 依次点击 **Simulate Full Refund**、**Simulate Payment Failed**、**Simulate Order Expired**、**Simulate Dispute Created** 验收全套异常分支。

> **安全铁律**：`/api/dev/paykeel/[...slug]` 必须硬门禁拦截生产环境（例如 `process.env.NODE_ENV === "production"` 直接返回 `404`），绝不可部署到公网生产环境。

---

## 4. 金额安全换算与多币种规范

Paykeel 强制要求所有 `Money.amount` 为**最小货币单位的安全整数**（`Number.isSafeInteger`），从根源杜绝 `19.99 * 100 === 1998.9999999999998` 导致的资损。

请始终使用 `paykeel` 提供的纯整数字符串算术工具：

```ts
import { formatMinorUnits, formatMoney, getCurrencyExponent, parseMoney } from "paykeel";

// 字符串主单位 -> 整数最小单位（内部使用 BigInt，零浮点误差）
const usd = parseMoney("19.90", "USD"); // { amount: 1990, currency: "USD" }
const cny = parseMoney("99.00", "CNY"); // { amount: 9900, currency: "CNY" }
const jpy = parseMoney("1500", "JPY"); // { amount: 1500, currency: "JPY" }（0 位小数）
const kwd = parseMoney("1.250", "KWD"); // { amount: 1250, currency: "KWD" }（3 位小数）

// 查询币种小数位（USD/CNY=2, JPY/KRW/VND=0, KWD/BHD/OMR=3）
getCurrencyExponent("JPY"); // 0
getCurrencyExponent("KWD"); // 3

// 最小单位 -> 规范小数字符串（用于账单/对账单/API 回显）
formatMinorUnits(usd); // "19.90"
formatMinorUnits(jpy); // "1500"
formatMinorUnits(kwd); // "1.250"

// 最小单位 -> 本地化展示字符串（用于前端 UI）
formatMoney(usd, { locale: "en-US" }); // "$19.90"
formatMoney(cny, { locale: "zh-CN" }); // "¥99.00"
formatMoney(jpy, { locale: "ja-JP" }); // "￥1,500"
formatMoney(kwd, { locale: "en-US" }); // "KWD 1.250"
```

---

## 5. 多渠道装配 & 类型安全 Webhook 原子入账

### 5.1 条件装配路由与前端动态渠道列表

使用 `compactProviders` 按环境变量条件装配已启用的渠道，再由 `router.listChannels()` 将可用渠道与能力返回给前端动态渲染支付按钮：

```ts
import { compactProviders, createPaymentRouter } from "paykeel";
import { createAlipayProvider } from "paykeel/alipay";
import { createCreemProvider } from "paykeel/creem";
import { createStripeProvider } from "paykeel/stripe";
import { createWechatPayProvider } from "paykeel/wechat";

export const router = createPaymentRouter(
  compactProviders({
    stripe: process.env.STRIPE_SECRET_KEY
      ? createStripeProvider({
          apiKey: process.env.STRIPE_SECRET_KEY,
          webhookSecret: process.env.STRIPE_WEBHOOK_SECRET!,
        })
      : undefined,
    creem: process.env.CREEM_API_KEY
      ? createCreemProvider({
          apiKey: process.env.CREEM_API_KEY,
          webhookSecret: process.env.CREEM_WEBHOOK_SECRET!,
        })
      : undefined,
    alipay: process.env.ALIPAY_APP_ID
      ? createAlipayProvider({
          appId: process.env.ALIPAY_APP_ID,
          privateKey: process.env.ALIPAY_PRIVATE_KEY!,
          alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY!,
          defaultNotifyUrl: `${process.env.APP_URL}/api/webhooks/alipay`,
        })
      : undefined,
    wechat: process.env.WECHAT_MCH_ID
      ? createWechatPayProvider({
          appId: process.env.WECHAT_APP_ID!,
          mchId: process.env.WECHAT_MCH_ID,
          mchSerialNo: process.env.WECHAT_MCH_SERIAL_NO!,
          privateKey: process.env.WECHAT_PRIVATE_KEY!,
          apiV3Key: process.env.WECHAT_API_V3_KEY!,
          wechatpayPublicKey: process.env.WECHAT_PUBLIC_KEY!,
          wechatpayPublicKeyId: process.env.WECHAT_PUBLIC_KEY_ID,
          defaultNotifyUrl: `${process.env.APP_URL}/api/webhooks/wechat`,
        })
      : undefined,
  }),
);

// GET /api/payment-channels -> 前端据此只渲染已配置的渠道与支持的模式
export function getAvailableChannels() {
  return router.listChannels().map((ch) => ({
    key: ch.key,
    provider: ch.provider,
    modes: ch.capabilities.checkoutModes,
    supportsSubscription: ch.capabilities.subscription,
  }));
}
```

### 5.2 类型安全事件分发器 (`createWebhookEventDispatcher`)

用 `createWebhookEventDispatcher` 替代冗长的 `switch (event.type)`，并用 `isSubscriptionPaymentEvent(event)` 区分「订阅首付/续费」与「一次性付款」：

```ts
import { createWebhookEventDispatcher, isSubscriptionPaymentEvent } from "paykeel";

export interface TxContext {
  grantOneTimeOrder(orderId: string, amount: number, currency: string): Promise<void>;
  extendSubscriptionEntitlement(subscriptionId: string, periodEnd?: string): Promise<void>;
  recordRefund(orderId: string, refundId: string, amount: number): Promise<void>;
  markSubscriptionCanceled(subscriptionId: string): Promise<void>;
  flagOrderDispute(orderId: string, eventId: string): Promise<void>;
}

export const dispatchPaykeelEvent = createWebhookEventDispatcher<TxContext>({
  "payment.succeeded": async (event, tx) => {
    if (isSubscriptionPaymentEvent(event)) {
      await tx.extendSubscriptionEntitlement(event.subscriptionId!, event.currentPeriodEnd);
      return;
    }
    if (event.orderId && event.amount !== undefined && event.currency) {
      await tx.grantOneTimeOrder(event.orderId, event.amount, event.currency);
    }
  },
  "refund.succeeded": async (event, tx) => {
    if (event.orderId && event.refundId && event.amount !== undefined) {
      await tx.recordRefund(event.orderId, event.refundId, event.amount);
    }
  },
  "subscription.canceled": async (event, tx) => {
    if (event.subscriptionId) {
      await tx.markSubscriptionCanceled(event.subscriptionId);
    }
  },
  "dispute.created": async (event, tx) => {
    if (event.orderId) {
      await tx.flagOrderDispute(event.orderId, event.eventId);
    }
  },
});
```

### 5.3 数据库单事务原子去重入账（严防「已去重但未入账」丢单）

> **核心警告**：绝对**不要**先独立执行 `INSERT OR IGNORE INTO webhook_events` 提交，再去单独写订单表/账本表！如果进程在两次写库之间崩溃或超时，`event_id` 已经被记为「已处理」，后续网关重试时会被去重逻辑直接跳过，造成**用户已扣款却永久未到账**。去重表写入、订单状态变更与账本入账**必须在同一个数据库原子事务内完成**。

#### 方案 A：PostgreSQL / Drizzle / Prisma (`db.transaction`)

```ts
import type { NormalizedWebhookEvent } from "paykeel";

// 以 Drizzle / Prisma / node-postgres 事务为例：
export async function applyWebhookInPostgres(db: PostgresClient, event: NormalizedWebhookEvent) {
  await db.transaction(async (tx) => {
    // 1. 利用主键/唯一约束 (provider, event_id) 在同一事务内原子去重
    const inserted = await tx.query<{ event_id: string }>(
      `INSERT INTO webhook_events (provider, event_id, event_type, order_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (provider, event_id) DO NOTHING
       RETURNING event_id`,
      [event.provider, event.eventId, event.type, event.orderId ?? null],
    );

    if (inserted.rows.length === 0) {
      // 重复投递：直接退出事务并返回 200 ACK
      return;
    }

    // 2. 同一事务内执行订单置位与账本/权益写入；任一步抛错都会回滚 webhook_events，
    //    让网关安全重试
    await dispatchPaykeelEvent(event, createTxContext(tx));
  });
}
```

#### 方案 B：Cloudflare D1 (`env.DB.batch`)

Cloudflare D1 的 `DB.batch([...])` 会在 SQLite 单事务内按序执行全部语句；遇到唯一约束冲突时整批回滚（不会出现「去重行写入但账本未写入」的撕裂状态）：

```ts
import type { NormalizedWebhookEvent } from "paykeel";

export async function applyPaymentSucceededInD1(db: D1Database, event: NormalizedWebhookEvent) {
  if (!event.orderId || event.amount === undefined || !event.currency) return;

  try {
    // 同一 SQLite 事务内：插入去重表（无 OR IGNORE！）+ 订单置位 + 写入账本
    await db.batch([
      db
        .prepare(
          `INSERT INTO webhook_events (provider, event_id, event_type, order_id)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(event.provider, event.eventId, event.type, event.orderId),
      db
        .prepare(
          `UPDATE orders
           SET status = 'succeeded', provider_order_id = COALESCE(?, provider_order_id), paid_at = ?
           WHERE order_id = ? AND status = 'pending'`,
        )
        .bind(event.providerOrderId ?? null, event.occurredAt, event.orderId),
      db
        .prepare(
          `INSERT INTO ledger_entries (entry_id, order_id, amount, currency, reason)
           VALUES (?, ?, ?, ?, 'payment.succeeded')`,
        )
        .bind(`led_${event.eventId}`, event.orderId, event.amount, event.currency),
    ]);
  } catch (error) {
    // 仅当命中 UNIQUE 约束冲突（重复投递）时吞掉错误返回 200 ACK；其余 DB 错误继续抛出触发 500 重试
    if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
      return;
    }
    throw error;
  }
}
```

---

## 6. 前端收银台 3 种模式与回跳页避坑

| 模式 (`session.mode`) | 适用渠道                                   | 前端正确交互                                                                                                                                            | 常见反模式（严禁）                                    |
| --------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| `redirect`            | Stripe / Creem / 支付宝 PC & WAP / 微信 H5 | 跳转到 `session.checkoutUrl`；`successUrl` 回跳页只展示「支付确认中…」并轮询**自己服务端** `GET /api/orders/:orderId`                                   | 把用户访问 `successUrl` 当成已付款直接发权益          |
| `qrcode`              | 微信 Native / 支付宝当面付                 | 将 `session.qrCodeUrl` 渲染为二维码，每 2–3 秒轮询**自己数据库**订单状态；超过 30–60 秒仍为 `pending` 时由服务端节流补查一次 `router.getOrder()`        | 前端每秒调用服务端透传 `getOrder()`，触发上游接口限流 |
| `jsapi`               | 微信内 H5 / 小程序                         | 直接把 `session.clientParams` 透传给 `WeixinJSBridge.invoke("getBrandWCPayRequest", session.clientParams)` 或 `wx.requestPayment(session.clientParams)` | 仅凭前端回调 `ok` 发权益（仍须以 Webhook 落库为准）   |

---

## 7. 各框架 Webhook 挂载速查

所有框架适配器均由 `paykeel/adapters` 导出，自动按渠道协议返回 `200 ACK`（支付宝纯文本 `"success"`、微信 `{ code: "SUCCESS", message: "OK" }`、Stripe/Creem `{ received: true }`），并默认拦截超大请求体（`413`）。

### Hono（Cloudflare Workers / Node / Bun / Deno）

```ts
import { createHonoWebhookRouter } from "paykeel/adapters";
import { Hono } from "hono";

const app = new Hono();
app.post(
  "/api/webhooks/:provider",
  createHonoWebhookRouter({
    providers: router,
    onEvent: async (event) => {
      await applyWebhookInPostgres(db, event);
    },
  }),
);
```

### Next.js App Router（`app/api/webhooks/[provider]/route.ts`）

```ts
import { createNextWebhookRouter } from "paykeel/adapters";

export const dynamic = "force-dynamic";

export const POST = createNextWebhookRouter({
  providers: router,
  onEvent: async (event) => {
    await applyWebhookInPostgres(db, event);
  },
});
```

### TanStack Start（`app/routes/api/webhooks/$provider.ts`）

```ts
import { createTanStackWebhookRouter } from "paykeel/adapters";
import { createServerFileRoute } from "@tanstack/react-start/server";

export const ServerRoute = createServerFileRoute("/api/webhooks/$provider").methods({
  POST: createTanStackWebhookRouter({
    providers: router,
    onEvent: async (event) => {
      await applyWebhookInPostgres(db, event);
    },
  }),
});
```

### Express / Fastify / 原生 Node.js (`createNodeWebhookRouter`)

**关键陷阱**：如果全局先执行了 `app.use(express.json())`，请求流会被消费掉导致签名校验失败。请务必采用以下两种方式之一：

```ts
import { createNodeWebhookRouter } from "paykeel/adapters";
import express from "express";

const app = express();
const webhookHandler = createNodeWebhookRouter({
  providers: router,
  onEvent: async (event) => {
    await applyWebhookInPostgres(db, event);
  },
});

// 方式 1（最推荐）：在 express.json() 之前挂载，让 Paykeel 直接读取原始字节流
app.post("/api/webhooks/:provider", webhookHandler);
app.use(express.json());

// 方式 2：若无法调整中间件顺序，可在局部路由使用 express.raw({ type: "*/*" })
// 或在 express.json({ verify: (req, _res, buf) => { (req as { rawBody?: Uint8Array }).rawBody = buf; } }) 中保留 rawBody
```

---

## 8. 上线前体检与防资损清单

### 8.1 启动时配置自检（零网络调用）

在服务启动脚本或 CI 部署前调用 `paykeel` 内置诊断函数，自动捕获 90% 的密钥配置事故（例如把**应用公钥/商户证书**错当成**平台公钥**触发 `keypair.swapped`、微信 `apiV3Key` 不是 32 字节、Stripe 使用全权 `sk_*` 而非最小权限受限密钥 `rk_*`）：

```ts
import {
  diagnoseAlipayConfig,
  diagnoseCreemConfig,
  diagnoseStripeConfig,
  diagnoseWechatConfig,
} from "paykeel";

const reports = await Promise.all([
  diagnoseStripeConfig({
    apiKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
  }),
  diagnoseCreemConfig({
    apiKey: process.env.CREEM_API_KEY,
    webhookSecret: process.env.CREEM_WEBHOOK_SECRET,
  }),
  diagnoseAlipayConfig({
    appId: process.env.ALIPAY_APP_ID,
    privateKey: process.env.ALIPAY_PRIVATE_KEY,
    alipayPublicKey: process.env.ALIPAY_PUBLIC_KEY,
    sellerId: process.env.ALIPAY_SELLER_ID,
    defaultNotifyUrl: `${process.env.APP_URL}/api/webhooks/alipay`,
  }),
  diagnoseWechatConfig({
    appId: process.env.WECHAT_APP_ID,
    mchId: process.env.WECHAT_MCH_ID,
    mchSerialNo: process.env.WECHAT_MCH_SERIAL_NO,
    privateKey: process.env.WECHAT_PRIVATE_KEY,
    apiV3Key: process.env.WECHAT_API_V3_KEY,
    wechatpayPublicKey: process.env.WECHAT_PUBLIC_KEY,
    wechatpayPublicKeyId: process.env.WECHAT_PUBLIC_KEY_ID,
    defaultNotifyUrl: `${process.env.APP_URL}/api/webhooks/wechat`,
  }),
]);

for (const report of reports) {
  if (!report.ok) {
    console.error(`[paykeel] ${report.provider} config errors:`, report.checks);
    process.exit(1);
  }
}
```

### 8.2 写超时对账 (`isWriteUnknown`) 与定时补单

- **写超时禁止盲目重试**：调用 `createCheckout`、`refund`、`closeOrder`、`cancelSubscription` 等写操作遇到网络超时时，Paykeel 抛出的 `PaymentError` 会携带 `error.isWriteUnknown === true`。此时上游可能已经执行成功，请先调 `getOrder` / `getRefund` 对账，或使用相同的业务幂等键（`orderId` / `refundId` / `idempotencyKey`）安全重试。
- **定时扫单兜底**：建议配置每 5–10 分钟执行一次的定时任务，扫描超过 15 分钟仍为 `pending` 的订单，调用 `router.getOrder()` 对账补单，超时未付的订单调用 `router.closeOrder()`（当 `capabilities.closeOrder === true` 时）防滞后付款。

### 8.3 渠道特性与基础设施必查项

- **微信部分退款语义**：微信查单接口对「部分退款」和「全额退款」均返回 `trade_state === "REFUND"`，且不返回累计退款总额。Paykeel 会将 `refundedAmount` 置为 `undefined`，请勿仅凭 `order.status === "refunded"` 判定为全额退款，务必以本地退款账本、`getRefund()` 与 `refund.succeeded` Webhook 为准。
- **支付宝延迟 `TRADE_FINISHED`**：支付宝会在交易完成 3 个月后（不可退款节点）补推 `TRADE_FINISHED`。Paykeel 默认忽略此事件（避免重复发货），并自动返回 `"success"` 应答，无需业务层额外处理。
- **Cloudflare WAF 放行**：若域名托管在 Cloudflare 且开启了 Bot Fight Mode / Managed Rules，务必为 `/api/webhooks/*` 配置 WAF Skip 规则，避免误拦截支付宝与微信回调，详见 [Cloudflare WAF 放行配置指南](./cloudflare-waf.md)。
- **零停机密钥轮换**：Stripe / Creem 的 `webhookSecret` 以及支付宝的 `alipayPublicKey` 均支持传入数组（如 `[newSecret, oldSecret]`），微信支持 `additionalPublicKeys` 映射多把平台公钥/证书，换密钥期间可无缝双签过渡。
- **真实沙箱联调**：完成本地 Mock 闭环后，参照 [真实沙箱与网关联调指南](./sandbox-testing.md) 逐渠道完成上线前真单验收。
