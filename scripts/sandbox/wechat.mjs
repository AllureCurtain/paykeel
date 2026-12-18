import assert from "node:assert/strict";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, normalizePem, requireEnv } from "./_env.mjs";

loadSandboxEnv();
ensureDistBuilt();

if (process.env.WECHAT_CONFIRM_LIVE_CALL !== "true") {
  throw new Error(
    "WeChat Pay APIv3 has no open sandbox without a real merchant account. Set WECHAT_CONFIRM_LIVE_CALL=true in .env.sandbox to execute a real ¥0.01 Native precreate + query + close smoke test.",
  );
}

const keepOpen = process.argv.includes("--keep-open");
const { createPaymentClient, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createWechatPayProvider } = await import("../../packages/paykeel/dist/wechat.js");

const wechat = createPaymentClient(
  createWechatPayProvider({
    appId: requireEnv("WECHAT_APP_ID"),
    mchId: requireEnv("WECHAT_MCH_ID"),
    mchSerialNo: requireEnv("WECHAT_MCH_SERIAL_NO"),
    privateKey: normalizePem(requireEnv("WECHAT_PRIVATE_KEY")),
    apiV3Key: requireEnv("WECHAT_API_V3_KEY"),
    wechatpayPublicKey: normalizePem(requireEnv("WECHAT_PUBLIC_KEY")),
    wechatpayPublicKeyId: process.env.WECHAT_PUBLIC_KEY_ID?.trim() || undefined,
    requireResponseSignature: true,
    defaultNotifyUrl: requireEnv("WECHAT_NOTIFY_URL"),
  }),
);

const orderId = makeOrderId("wx");
console.log(`[wechat] 1. Creating ¥0.01 Native QR order (orderId=${orderId})...`);
const session = await wechat.createCheckout({
  orderId,
  money: { amount: 1, currency: "CNY" },
  subject: "Paykeel Smoke Test",
  mode: "qrcode",
  expiresAt: new Date(Date.now() + 10 * 60 * 1000),
});
assert.equal(session.providerOrderId, undefined);
assert.ok(session.qrCodeUrl, "Expected qrCodeUrl");
console.log(`  OK  code_url=${session.qrCodeUrl} (response RSA-SHA256 signature verified)`);

console.log("[wechat] 2. Querying order via getOrder()...");
const order = await wechat.getOrder({ orderId });
assert.equal(order.status, "pending");
assert.equal(order.refundedAmount, undefined);
console.log(`  OK  status=${order.status} amount=${order.money.amount} CNY`);

console.log("[wechat] 3. Querying nonexistent refund via getRefund()...");
try {
  await wechat.getRefund({ refundId: `ref_missing_${Date.now()}` });
  throw new Error("Expected not_found");
} catch (err) {
  assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
  console.log("  OK  not_found");
}

if (keepOpen) {
  console.log(
    "[wechat] 4. --keep-open set; leaving order open so you can scan code_url with WeChat to test webhook + refund.",
  );
} else {
  console.log("[wechat] 4. Closing unpaid order via closeOrder()...");
  const closed = await wechat.closeOrder({ orderId });
  assert.equal(closed.closed, true);
  const afterClose = await wechat.getOrder({ orderId });
  assert.equal(afterClose.status, "closed");
  console.log("  OK  closed (verified via getOrder)");
}

console.log("\nWeChat Pay APIv3 smoke test PASSED.");
