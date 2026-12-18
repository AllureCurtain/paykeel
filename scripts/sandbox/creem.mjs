import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, requireEnv } from "./_env.mjs";

loadSandboxEnv();
ensureDistBuilt();

const { createPaymentClient, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createCreemProvider } = await import("../../packages/paykeel/dist/creem.js");

const apiKey = requireEnv("CREEM_API_KEY");
if (!apiKey.startsWith("creem_test_")) {
  throw new Error(
    "Refusing to run Creem sandbox smoke test with a non-test API key (expected creem_test_...).",
  );
}
const webhookSecret = requireEnv("CREEM_WEBHOOK_SECRET");
const productId = requireEnv("CREEM_TEST_PRODUCT_ID");
const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);

const creem = createPaymentClient(
  createCreemProvider({
    apiKey,
    webhookSecret,
    mode: "test",
  }),
);

const orderId = makeOrderId("creem");
console.log(
  `[creem] 1. Creating catalog-driven test checkout (orderId=${orderId}, productId=${productId})...`,
);
const session = await creem.createCheckout({
  orderId,
  productId,
  successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
});
assert.ok(session.providerOrderId, "Expected providerOrderId");
assert.ok(session.checkoutUrl, "Expected checkoutUrl");
console.log(`  OK  checkoutId=${session.providerOrderId}`);
console.log(`  URL ${session.checkoutUrl}`);

console.log("[creem] 2. Querying checkout via getOrder()...");
const order = await creem.getOrder({ providerOrderId: session.providerOrderId });
console.log(`  OK  status=${order.status} amount=${order.money.amount} ${order.money.currency}`);

console.log(
  "[creem] 3. Confirming unsupported operations (closeOrder / refund / getRefund) throw cleanly...",
);
for (const [label, fn] of [
  ["closeOrder", () => creem.closeOrder({ providerOrderId: session.providerOrderId })],
  [
    "refund",
    () =>
      creem.refund({
        refundId: "ref_smoke",
        providerOrderId: session.providerOrderId,
        money: { amount: 100, currency: "USD" },
      }),
  ],
  ["getRefund", () => creem.getRefund({ refundId: "ref_smoke" })],
]) {
  try {
    await fn();
    throw new Error(`Expected ${label} to throw unsupported`);
  } catch (err) {
    assert.ok(isPaymentError(err) && err.code === "unsupported", `${label}: ${String(err)}`);
  }
}
console.log("  OK  capability gating verified");

console.log("[creem] 4. Verifying creem-signature HMAC-SHA256 webhook round-trip...");
const syntheticBody = JSON.stringify({
  id: `evt_creem_smoke_${Date.now()}`,
  eventType: "checkout.completed",
  created_at: Date.now(),
  object: {
    id: session.providerOrderId,
    mode: "test",
    request_id: orderId,
    order: { id: "ord_smoke", amount: 100, currency: "usd", transaction: "tx_smoke" },
    metadata: { order_id: orderId },
  },
});
const sig = createHmac("sha256", webhookSecret).update(syntheticBody).digest("hex");
const parsed = await creem.verifyAndParseWebhook({
  headers: { "creem-signature": sig },
  rawBody: syntheticBody,
});
assert.equal(parsed.type, "payment.succeeded");
console.log(`  OK  verified synthetic event ${parsed.eventId}`);

console.log("[creem] 5. Confirming missing checkout returns not_found with Creem message...");
try {
  await creem.getOrder({ providerOrderId: "ch_nonexistent_paykeel_check" });
  throw new Error("Expected not_found error");
} catch (err) {
  assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
  console.log(`  OK  not_found (${err.message})`);
}

console.log("\nCreem sandbox smoke test PASSED.");
