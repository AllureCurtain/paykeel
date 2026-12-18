import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, requireEnv } from "./_env.mjs";

loadSandboxEnv();
ensureDistBuilt();

const keepOpen = process.argv.includes("--keep-open");
const { createPaymentClient, isPaymentError } = await import(
  "../../packages/paykeel/dist/index.js"
);
const { createStripeProvider } = await import("../../packages/paykeel/dist/stripe.js");

const apiKey = requireEnv("STRIPE_SECRET_KEY");
if (!apiKey.startsWith("sk_test_") && !apiKey.startsWith("rk_test_")) {
  throw new Error("Refusing to run Stripe sandbox smoke test with a non-test API key.");
}
const webhookSecret = requireEnv("STRIPE_WEBHOOK_SECRET");
const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);

const stripe = createPaymentClient(
  createStripeProvider({
    apiKey,
    webhookSecret,
    mode: "test",
  }),
);

const orderId = makeOrderId("stripe");
console.log(`[stripe] 1. Creating test checkout session (orderId=${orderId})...`);
const priceId = process.env.STRIPE_TEST_PRICE_ID?.trim();
const session = await stripe.createCheckout(
  priceId
    ? {
        orderId,
        productId: priceId,
        successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
        cancelUrl: `${publicOrigin}/billing/cancel?order=${orderId}`,
      }
    : {
        orderId,
        money: { amount: 100, currency: "USD" },
        subject: "Paykeel Sandbox Smoke Test",
        successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
        cancelUrl: `${publicOrigin}/billing/cancel?order=${orderId}`,
      },
);
assert.ok(session.providerOrderId?.startsWith("cs_test_"), "Expected cs_test_ providerOrderId");
assert.ok(session.checkoutUrl, "Expected checkoutUrl");
console.log(`  OK  sessionId=${session.providerOrderId}`);
console.log(`  URL ${session.checkoutUrl}`);

console.log("[stripe] 2. Querying order via getOrder()...");
const order = await stripe.getOrder({ providerOrderId: session.providerOrderId });
assert.equal(order.status, "pending");
console.log(`  OK  status=${order.status} amount=${order.money.amount} ${order.money.currency}`);

if (keepOpen) {
  console.log(
    "[stripe] 3. --keep-open set; leaving session open for manual browser payment / `stripe listen`.",
  );
} else {
  console.log("[stripe] 3. Expiring unpaid session via closeOrder()...");
  const closed = await stripe.closeOrder({ providerOrderId: session.providerOrderId });
  assert.equal(closed.closed, true);
  console.log("  OK  session expired");
}

const existingRefundId = process.env.STRIPE_TEST_REFUND_ID?.trim();
if (existingRefundId) {
  console.log(`[stripe] 4. Querying refund ${existingRefundId} via getRefund()...`);
  const refund = await stripe.getRefund({ providerRefundId: existingRefundId });
  console.log(
    `  OK  refundId=${refund.providerRefundId} status=${refund.status} amount=${refund.money.amount} ${refund.money.currency}`,
  );
} else {
  console.log("[stripe] 4. Skipping getRefund() (set STRIPE_TEST_REFUND_ID=re_... to verify).");
}

console.log("[stripe] 5. Verifying HMAC-SHA256 webhook signature round-trip...");
const nowSec = Math.floor(Date.now() / 1000);
const syntheticBody = JSON.stringify({
  id: `evt_smoke_${nowSec}`,
  type: "checkout.session.completed",
  created: nowSec,
  livemode: false,
  data: {
    object: {
      id: session.providerOrderId,
      livemode: false,
      payment_status: "paid",
      client_reference_id: orderId,
      amount_total: order.money.amount,
      currency: order.money.currency.toLowerCase(),
      metadata: { order_id: orderId },
    },
  },
});
const sig = createHmac("sha256", webhookSecret).update(`${nowSec}.${syntheticBody}`).digest("hex");
const parsed = await stripe.verifyAndParseWebhook({
  headers: { "stripe-signature": `t=${nowSec},v1=${sig}` },
  rawBody: syntheticBody,
});
assert.equal(parsed.type, "payment.succeeded");
console.log(`  OK  verified synthetic event ${parsed.eventId}`);

console.log("[stripe] 6. Confirming missing order returns not_found...");
try {
  await stripe.getOrder({ providerOrderId: "cs_test_nonexistent_paykeel_check" });
  throw new Error("Expected not_found error");
} catch (err) {
  assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
  console.log("  OK  not_found");
}

console.log("\nStripe sandbox smoke test PASSED.");
