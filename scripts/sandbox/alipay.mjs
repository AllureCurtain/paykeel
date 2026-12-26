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

const isLive = getArgFlag("live");
const keepOpen = getArgFlag("keep-open");
const doReconcile = getArgFlag("reconcile");
const doClose = getArgFlag("close");
const doRefund = getArgFlag("refund");
const mode = isLive ? "live" : "sandbox";

if ([doReconcile, doClose, doRefund].filter(Boolean).length > 1) {
  throw new Error("Specify at most one follow-up action: --reconcile, --close, or --refund.");
}

if (isLive && process.env.ALIPAY_CONFIRM_LIVE_CALL !== "true") {
  throw new Error(
    "Refusing to run Alipay LIVE mode without explicit opt-in. Set ALIPAY_CONFIRM_LIVE_CALL=true in .env.sandbox and pass --live.",
  );
}

const { createPaymentClient, diagnoseAlipayConfig, formatMoney, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createAlipayProvider } = await import("../../packages/paykeel/dist/alipay.js");

const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);

const appId = isLive ? requireEnv("ALIPAY_LIVE_APP_ID") : requireEnv("ALIPAY_APP_ID");
const privateKey = normalizePem(
  isLive ? requireEnv("ALIPAY_LIVE_PRIVATE_KEY") : requireEnv("ALIPAY_PRIVATE_KEY"),
);
const alipayPublicKey = normalizePem(
  isLive ? requireEnv("ALIPAY_LIVE_PUBLIC_KEY") : requireEnv("ALIPAY_PUBLIC_KEY"),
);
const sellerId = isLive
  ? process.env.ALIPAY_LIVE_SELLER_ID?.trim() || undefined
  : process.env.ALIPAY_SELLER_ID?.trim() || undefined;
const notifyUrl = isLive
  ? process.env.ALIPAY_LIVE_NOTIFY_URL?.trim() || `${publicOrigin}/api/webhooks/pay/alipay`
  : process.env.ALIPAY_NOTIFY_URL?.trim() || `${publicOrigin}/api/webhooks/pay/alipay`;

const providerConfig = {
  appId,
  privateKey,
  alipayPublicKey,
  sellerId,
  sandbox: !isLive,
  requireResponseSignature: true,
  defaultNotifyUrl: notifyUrl,
};
const alipay = createPaymentClient(createAlipayProvider(providerConfig));

const previousRun = loadLatestRun("alipay", mode);
const action = doReconcile ? "reconcile" : doClose ? "close" : doRefund ? "refund" : "smoke";

const recorder = createRunRecorder({
  provider: "alipay",
  mode,
  action,
  initialArtifacts:
    action !== "smoke" && previousRun?.artifacts ? { ...previousRun.artifacts } : {},
});

await recorder.recordDiagnostics(() => diagnoseAlipayConfig(providerConfig));

const targetOrderId = getArgValue("order-id") || previousRun?.artifacts?.orderId;

if (doReconcile) {
  if (!targetOrderId) {
    throw new Error("No orderId found. Pass --order-id <out_trade_no> or run --keep-open first.");
  }
  const order = await recorder.step("order.reconcile", async (ctx) => {
    const res = await alipay.getOrder({ orderId: targetOrderId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: res.orderId,
      providerOrderId: res.providerOrderId,
      amount: res.money.amount,
      currency: res.money.currency,
      lastOrderStatus: res.status,
      paidAt: res.paidAt,
      refundedAmount: res.refundedAmount,
    });
    ctx.note(
      `status=${res.status} amount=${formatMoney(res.money)} tradeNo=${res.providerOrderId}`,
    );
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
    const res = await alipay.closeOrder({ orderId: targetOrderId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({ orderId: targetOrderId, lastOrderStatus: "closed" });
    ctx.note(`closed=${String(res.closed)}`);
  });
  recorder.finishPassed("order closed");
  process.exit(0);
}

if (doRefund) {
  if (!targetOrderId) {
    throw new Error("No orderId found. Pass --order-id <out_trade_no> or run --keep-open first.");
  }
  const currentOrder = await recorder.step("order.get_before_refund", async (ctx) => {
    const res = await alipay.getOrder({ orderId: targetOrderId });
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
  const refundId = getArgValue("refund-id") || makeOrderId("ref_ali");

  const refundResult = await recorder.step(
    "refund.create",
    async (ctx) => {
      const res = await alipay.refund({
        orderId: currentOrder.orderId,
        refundId,
        money: { amount: refundAmount, currency: "CNY" },
        reason: "Paykeel verification refund",
      });
      ctx.setRequestId(res.requestId);
      ctx.mergeArtifacts({
        refundId: res.refundId,
        providerRefundId: res.providerRefundId,
        lastRefundStatus: res.status,
      });
      ctx.note(`status=${res.status} amount=${formatMoney(res.money)}`);
      return res;
    },
    { beforeArtifacts: { refundId, refundAmount, refundCurrency: "CNY" } },
  );

  await recorder.step("refund.get", async (ctx) => {
    const queried = await alipay.getRefund({ orderId: currentOrder.orderId, refundId });
    ctx.setRequestId(queried.requestId);
    ctx.mergeArtifacts({ lastRefundStatus: queried.status });
    ctx.note(`status=${queried.status} amount=${formatMoney(queried.money)}`);
  });

  recorder.finishPassed(`refund=${refundResult.refundId}`);
  process.exit(0);
}

// --- Full Smoke Flow ---
const amount = parsePositiveIntArg("amount", 1);
const expectedGatewayHost = isLive
  ? "openapi.alipay.com/gateway.do"
  : "openapi-sandbox.dl.alipaydev.com/gateway.do";

await recorder.step("checkout.redirect_page_and_wap", async (ctx) => {
  const redirectOrderId = makeOrderId(isLive ? "ali_live_pg" : "ali_pg");
  const pageSession = await alipay.createCheckout({
    orderId: redirectOrderId,
    money: { amount, currency: "CNY" },
    subject: "Paykeel Redirect Page Test",
    mode: "redirect",
    successUrl: `${publicOrigin}/billing/return?order=${redirectOrderId}`,
    providerOptions: { alipay: { target: "page" } },
  });
  assert.equal(pageSession.providerOrderId, undefined);
  assert.ok(pageSession.checkoutUrl?.includes(expectedGatewayHost));

  const wapSession = await alipay.createCheckout({
    orderId: makeOrderId(isLive ? "ali_live_wap" : "ali_wap"),
    money: { amount, currency: "CNY" },
    subject: "Paykeel Redirect WAP Test",
    mode: "redirect",
    successUrl: `${publicOrigin}/billing/return`,
    cancelUrl: `${publicOrigin}/billing/cancel`,
    providerOptions: { alipay: { target: "wap" } },
  });
  assert.ok(wapSession.checkoutUrl?.includes("alipay.trade.wap.pay"));
  ctx.note(`page.pay + wap.pay signed URLs verified (${expectedGatewayHost})`);
});

const qrOrderId = makeOrderId(isLive ? "ali_live_qr" : "ali_qr");
const qrSession = await recorder.step(
  "checkout.qrcode_precreate",
  async (ctx) => {
    const res = await alipay.createCheckout({
      orderId: qrOrderId,
      money: { amount, currency: "CNY" },
      subject: isLive ? "Paykeel Live QR Test" : "Paykeel Sandbox QR Test",
      mode: "qrcode",
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    });
    assert.equal(res.providerOrderId, undefined);
    assert.ok(res.qrCodeUrl, "Expected qrCodeUrl");
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: qrOrderId,
      qrCodeUrl: res.qrCodeUrl,
      amount,
      currency: "CNY",
      lastOrderStatus: "pending",
    });
    ctx.note(`qrCodeUrl=${res.qrCodeUrl}`);
    return res;
  },
  { beforeArtifacts: { orderId: qrOrderId, amount, currency: "CNY" } },
);

await recorder.step("order.get_precreated", async (ctx) => {
  try {
    const order = await alipay.getOrder({ orderId: qrOrderId });
    ctx.setRequestId(order.requestId);
    ctx.mergeArtifacts({ lastOrderStatus: order.status, providerOrderId: order.providerOrderId });
    ctx.note(`status=${order.status} amount=${formatMoney(order.money)}`);
  } catch (err) {
    if (isPaymentError(err) && err.providerCode === "ACQ.TRADE_NOT_EXIST") {
      ctx.setRequestId(err.requestId);
      ctx.note("ACQ.TRADE_NOT_EXIST (expected before buyer scans precreated QR)");
      return;
    }
    throw err;
  }
});

await recorder.step("refund.get_missing", async (ctx) => {
  try {
    await alipay.getRefund({ orderId: qrOrderId, refundId: "ref_nonexistent_paykeel" });
    ctx.note("unexpected empty success");
  } catch (err) {
    if (
      isPaymentError(err) &&
      (err.code === "not_found" || err.providerCode === "ACQ.TRADE_NOT_EXIST")
    ) {
      ctx.setRequestId(err.requestId);
      ctx.note(`${err.code} (${err.providerCode ?? "no-record"})`);
      return;
    }
    throw err;
  }
});

if (keepOpen) {
  const modeFlag = isLive ? " --live" : "";
  recorder.markWaitingManual(
    `Scan qrCodeUrl (${qrSession.qrCodeUrl}) with Alipay ${isLive ? "App" : "Sandbox App"} to pay ¥${(amount / 100).toFixed(2)}.`,
    [
      `node scripts/sandbox/alipay.mjs${modeFlag} --reconcile`,
      `node scripts/sandbox/alipay.mjs${modeFlag} --refund`,
      `node scripts/sandbox/alipay.mjs${modeFlag} --close`,
    ],
  );
} else {
  await recorder.step("order.close", async (ctx) => {
    try {
      const closed = await alipay.closeOrder({ orderId: qrOrderId });
      ctx.setRequestId(closed.requestId);
      ctx.mergeArtifacts({ lastOrderStatus: "closed" });
      ctx.note("closed");
    } catch (err) {
      if (isPaymentError(err) && err.providerCode === "ACQ.TRADE_NOT_EXIST") {
        ctx.setRequestId(err.requestId);
        ctx.note("ACQ.TRADE_NOT_EXIST (nothing to close before buyer scans)");
        return;
      }
      throw err;
    }
  });
  recorder.finishPassed("all checks passed");
}
