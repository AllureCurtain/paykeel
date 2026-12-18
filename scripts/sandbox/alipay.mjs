import assert from "node:assert/strict";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, normalizePem, requireEnv } from "./_env.mjs";

loadSandboxEnv();
ensureDistBuilt();

const keepOpen = process.argv.includes("--keep-open");
const { createPaymentClient, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createAlipayProvider } = await import("../../packages/paykeel/dist/alipay.js");

const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);
const notifyUrl =
  process.env.ALIPAY_NOTIFY_URL?.trim() || `${publicOrigin}/api/webhooks/pay/alipay`;

const alipay = createPaymentClient(
  createAlipayProvider({
    appId: requireEnv("ALIPAY_APP_ID"),
    privateKey: normalizePem(requireEnv("ALIPAY_PRIVATE_KEY")),
    alipayPublicKey: normalizePem(requireEnv("ALIPAY_PUBLIC_KEY")),
    sellerId: process.env.ALIPAY_SELLER_ID?.trim() || undefined,
    sandbox: true,
    requireResponseSignature: true,
    defaultNotifyUrl: notifyUrl,
  }),
);

const redirectOrderId = makeOrderId("ali_pg");
console.log(`[alipay] 1. Generating signed sandbox page.pay redirect URL (${redirectOrderId})...`);
const pageSession = await alipay.createCheckout({
  orderId: redirectOrderId,
  money: { amount: 1, currency: "CNY" },
  subject: "Paykeel Sandbox Redirect Test",
  mode: "redirect",
  successUrl: `${publicOrigin}/billing/return?order=${redirectOrderId}`,
});
assert.equal(pageSession.providerOrderId, undefined);
assert.ok(pageSession.checkoutUrl?.includes("openapi-sandbox.dl.alipaydev.com/gateway.do"));
console.log(`  OK  ${pageSession.checkoutUrl.slice(0, 110)}...`);

const qrOrderId = makeOrderId("ali_qr");
console.log(`[alipay] 2. Calling V3 /v3/alipay/trade/precreate (¥0.01, orderId=${qrOrderId})...`);
const qrSession = await alipay.createCheckout({
  orderId: qrOrderId,
  money: { amount: 1, currency: "CNY" },
  subject: "Paykeel Sandbox QR Test",
  mode: "qrcode",
  expiresAt: new Date(Date.now() + 15 * 60 * 1000),
});
assert.equal(qrSession.providerOrderId, undefined);
assert.ok(qrSession.qrCodeUrl, "Expected qrCodeUrl");
console.log(`  OK  qrCodeUrl=${qrSession.qrCodeUrl}`);

console.log(
  "[alipay] 3. Querying precreated order via getOrder() (response RSA2 signature verified)...",
);
try {
  const order = await alipay.getOrder({ orderId: qrOrderId });
  console.log(
    `  OK  status=${order.status} amount=${order.money.amount} refundedAmount=${String(order.refundedAmount)}`,
  );
} catch (err) {
  // Alipay precreate does not create a queryable trade record until the buyer scans the QR code (ACQ.TRADE_NOT_EXIST).
  if (isPaymentError(err) && err.providerCode === "ACQ.TRADE_NOT_EXIST") {
    console.log("  OK  ACQ.TRADE_NOT_EXIST (expected before buyer scans precreated QR code)");
  } else {
    throw err;
  }
}

console.log("[alipay] 4. Querying nonexistent refund via getRefund()...");
try {
  await alipay.getRefund({ orderId: qrOrderId, refundId: "ref_nonexistent_paykeel" });
  console.log("  WARN unexpected empty success");
} catch (err) {
  if (
    isPaymentError(err) &&
    (err.code === "not_found" || err.providerCode === "ACQ.TRADE_NOT_EXIST")
  ) {
    console.log(`  OK  ${err.code} (${err.providerCode ?? "no-record"})`);
  } else {
    throw err;
  }
}

if (!keepOpen) {
  console.log("[alipay] 5. Attempting closeOrder() on precreated order...");
  try {
    await alipay.closeOrder({ orderId: qrOrderId });
    console.log("  OK  closed");
  } catch (err) {
    if (isPaymentError(err) && err.providerCode === "ACQ.TRADE_NOT_EXIST") {
      console.log("  OK  ACQ.TRADE_NOT_EXIST (nothing to close before buyer scans)");
    } else {
      throw err;
    }
  }
}

console.log("\nAlipay sandbox smoke test PASSED.");
