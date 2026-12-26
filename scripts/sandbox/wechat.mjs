import assert from "node:assert/strict";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, normalizePem, requireEnv } from "./_env.mjs";
import {
  createRunRecorder,
  getArgFlag,
  getArgValue,
  loadLatestRun,
  parsePositiveIntArg,
} from "./_state.mjs";

loadSandboxEnv();
ensureDistBuilt();

if (process.env.WECHAT_CONFIRM_LIVE_CALL !== "true") {
  throw new Error(
    "WeChat Pay APIv3 has no open sandbox without a real merchant account. Set WECHAT_CONFIRM_LIVE_CALL=true in .env.sandbox to execute a real ¥0.01 Native precreate + query + close smoke test.",
  );
}

const keepOpen = getArgFlag("keep-open");
const doReconcile = getArgFlag("reconcile");
const doClose = getArgFlag("close");
const doRefund = getArgFlag("refund");

if ([doReconcile, doClose, doRefund].filter(Boolean).length > 1) {
  throw new Error("Specify at most one follow-up action: --reconcile, --close, or --refund.");
}

const { createPaymentClient, diagnoseWechatConfig, formatMoney, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createWechatPayProvider } = await import("../../packages/paykeel/dist/wechat.js");

const providerConfig = {
  appId: requireEnv("WECHAT_APP_ID"),
  mchId: requireEnv("WECHAT_MCH_ID"),
  mchSerialNo: requireEnv("WECHAT_MCH_SERIAL_NO"),
  privateKey: normalizePem(requireEnv("WECHAT_PRIVATE_KEY")),
  apiV3Key: requireEnv("WECHAT_API_V3_KEY"),
  wechatpayPublicKey: normalizePem(requireEnv("WECHAT_PUBLIC_KEY")),
  wechatpayPublicKeyId: process.env.WECHAT_PUBLIC_KEY_ID?.trim() || undefined,
  requireResponseSignature: true,
  defaultNotifyUrl: requireEnv("WECHAT_NOTIFY_URL"),
};
const wechat = createPaymentClient(createWechatPayProvider(providerConfig));

const previousRun = loadLatestRun("wechat", "live");
const action = doReconcile ? "reconcile" : doClose ? "close" : doRefund ? "refund" : "smoke";

const recorder = createRunRecorder({
  provider: "wechat",
  mode: "live",
  action,
  initialArtifacts:
    action !== "smoke" && previousRun?.artifacts ? { ...previousRun.artifacts } : {},
});

await recorder.recordDiagnostics(() => diagnoseWechatConfig(providerConfig));

const targetOrderId = getArgValue("order-id") || previousRun?.artifacts?.orderId;

if (doReconcile) {
  if (!targetOrderId) {
    throw new Error("No orderId found. Pass --order-id <out_trade_no> or run --keep-open first.");
  }
  const order = await recorder.step("order.reconcile", async (ctx) => {
    const res = await wechat.getOrder({ orderId: targetOrderId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: res.orderId,
      providerOrderId: res.providerOrderId,
      amount: res.money.amount,
      currency: res.money.currency,
      lastOrderStatus: res.status,
      paidAt: res.paidAt,
    });
    ctx.note(`status=${res.status} amount=${formatMoney(res.money)}`);
    return res;
  });
  recorder.finishPassed(`status=${order.status}`);
  process.exit(0);
}

if (doClose) {
  if (!targetOrderId) {
    throw new Error("No orderId found. Pass --order-id <out_trade_no> or run --keep-open first.");
  }
  await recorder.step("order.close", async (ctx) => {
    const closed = await wechat.closeOrder({ orderId: targetOrderId });
    assert.equal(closed.closed, true);
    ctx.setRequestId(closed.requestId);
    const afterClose = await wechat.getOrder({ orderId: targetOrderId });
    assert.equal(afterClose.status, "closed");
    ctx.mergeArtifacts({ orderId: targetOrderId, lastOrderStatus: afterClose.status });
    ctx.note("closed=true (HTTP 204 signature verified, getOrder=closed)");
  });
  recorder.finishPassed("order closed");
  process.exit(0);
}

if (doRefund) {
  if (!targetOrderId) {
    throw new Error("No orderId found. Pass --order-id <out_trade_no> or run --keep-open first.");
  }
  const currentOrder = await recorder.step("order.get_before_refund", async (ctx) => {
    const res = await wechat.getOrder({ orderId: targetOrderId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: res.orderId,
      providerOrderId: res.providerOrderId,
      amount: res.money.amount,
      currency: res.money.currency,
      lastOrderStatus: res.status,
    });
    ctx.note(`status=${res.status} amount=${formatMoney(res.money)}`);
    return res;
  });

  const refundAmount = parsePositiveIntArg("amount", currentOrder.money.amount);
  const refundId = getArgValue("refund-id") || makeOrderId("ref_wx");

  const refundResult = await recorder.step(
    "refund.create",
    async (ctx) => {
      const res = await wechat.refund({
        orderId: currentOrder.orderId,
        refundId,
        money: { amount: refundAmount, currency: "CNY" },
        totalOrderAmount: currentOrder.money.amount,
        reason: "Paykeel live 1-fen verification refund",
      });
      ctx.setRequestId(res.requestId);
      ctx.mergeArtifacts({
        refundId: res.refundId,
        providerRefundId: res.providerRefundId,
        lastRefundStatus: res.status,
      });
      ctx.note(`providerRefundId=${res.providerRefundId} status=${res.status}`);
      return res;
    },
    { beforeArtifacts: { refundId, refundAmount, refundCurrency: "CNY" } },
  );

  await recorder.step("refund.get", async (ctx) => {
    const queried = await wechat.getRefund({ refundId });
    ctx.setRequestId(queried.requestId);
    ctx.mergeArtifacts({ lastRefundStatus: queried.status });
    ctx.note(`status=${queried.status} amount=${formatMoney(queried.money)}`);
  });

  recorder.finishPassed(`refund=${refundResult.providerRefundId}`);
  process.exit(0);
}

// --- Full Smoke Flow ---
const amount = parsePositiveIntArg("amount", 1);
const orderId = makeOrderId("wx");
const session = await recorder.step(
  "checkout.qrcode_native",
  async (ctx) => {
    const res = await wechat.createCheckout({
      orderId,
      money: { amount, currency: "CNY" },
      subject: "Paykeel Smoke Test",
      mode: "qrcode",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000),
    });
    assert.equal(res.providerOrderId, undefined);
    assert.ok(res.qrCodeUrl, "Expected qrCodeUrl");
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId,
      qrCodeUrl: res.qrCodeUrl,
      amount,
      currency: "CNY",
      lastOrderStatus: "pending",
    });
    ctx.note(`code_url=${res.qrCodeUrl} (response RSA-SHA256 signature verified)`);
    return res;
  },
  { beforeArtifacts: { orderId, amount, currency: "CNY" } },
);

await recorder.step("order.get_pending", async (ctx) => {
  const order = await wechat.getOrder({ orderId });
  assert.equal(order.status, "pending");
  assert.equal(order.refundedAmount, undefined);
  ctx.setRequestId(order.requestId);
  ctx.mergeArtifacts({ lastOrderStatus: order.status });
  ctx.note(`status=${order.status} amount=${formatMoney(order.money)}`);
});

await recorder.step("refund.get_missing", async (ctx) => {
  try {
    await wechat.getRefund({ refundId: `ref_missing_${Date.now()}` });
    throw new Error("Expected not_found");
  } catch (err) {
    assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
    ctx.setRequestId(err.requestId);
    ctx.note("not_found");
  }
});

if (keepOpen) {
  recorder.markWaitingManual(
    `Scan code_url (${session.qrCodeUrl}) with WeChat to pay ¥${(amount / 100).toFixed(2)}, then reconcile and refund.`,
    [
      `node scripts/sandbox/wechat.mjs --reconcile`,
      `node scripts/sandbox/wechat.mjs --refund`,
      `node scripts/sandbox/wechat.mjs --close`,
    ],
  );
} else {
  await recorder.step("order.close", async (ctx) => {
    const closed = await wechat.closeOrder({ orderId });
    assert.equal(closed.closed, true);
    ctx.setRequestId(closed.requestId);
    const afterClose = await wechat.getOrder({ orderId });
    assert.equal(afterClose.status, "closed");
    ctx.mergeArtifacts({ lastOrderStatus: afterClose.status });
    ctx.note("closed (HTTP 204 signature verified, getOrder=closed)");
  });
  recorder.finishPassed("all checks passed");
}
