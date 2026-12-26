import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { ensureDistBuilt, loadSandboxEnv, makeOrderId, requireEnv } from "./_env.mjs";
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
const testSubLifecycle = getArgFlag("test-sub-lifecycle");
const mode = isLive ? "live" : "test";

if ([doReconcile, doClose, doRefund].filter(Boolean).length > 1) {
  throw new Error("Specify at most one follow-up action: --reconcile, --close, or --refund.");
}

if (isLive && process.env.STRIPE_CONFIRM_LIVE_CALL !== "true") {
  throw new Error(
    "Refusing to run Stripe LIVE mode without explicit opt-in. Set STRIPE_CONFIRM_LIVE_CALL=true in .env.sandbox (or shell env) and pass --live.",
  );
}

const {
  createPaymentClient,
  createWebhookEventDispatcher,
  diagnoseStripeConfig,
  formatMoney,
  isPaymentError,
} = await import("../../packages/paykeel/dist/index.js");
const { createStripeProvider } = await import("../../packages/paykeel/dist/stripe.js");

function resolveStripeCredentials() {
  if (isLive) {
    const candidateKey =
      process.env.STRIPE_LIVE_SECRET_KEY?.trim() || process.env.STRIPE_SECRET_KEY?.trim();
    if (!candidateKey) {
      throw new Error(
        "Missing Stripe live API key. Set STRIPE_LIVE_SECRET_KEY (rk_live_... or sk_live_...) in .env.sandbox.",
      );
    }
    if (candidateKey.startsWith("sk_test_") || candidateKey.startsWith("rk_test_")) {
      throw new Error(
        "Refusing to run Stripe --live with a test key. Configure STRIPE_LIVE_SECRET_KEY=rk_live_... (or sk_live_...).",
      );
    }
    const webhookSecret =
      process.env.STRIPE_LIVE_WEBHOOK_SECRET?.trim() || process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      throw new Error(
        "Missing Stripe live webhook secret. Set STRIPE_LIVE_WEBHOOK_SECRET=whsec_... in .env.sandbox.",
      );
    }
    return { apiKey: candidateKey, webhookSecret };
  }

  const apiKey = requireEnv("STRIPE_SECRET_KEY");
  if (apiKey.startsWith("sk_live_") || apiKey.startsWith("rk_live_")) {
    throw new Error(
      "Refusing to run Stripe test smoke with a live API key. Pass --live with STRIPE_CONFIRM_LIVE_CALL=true if you intend to test live mode.",
    );
  }
  const webhookSecret = requireEnv("STRIPE_WEBHOOK_SECRET");
  return { apiKey, webhookSecret };
}

const { apiKey, webhookSecret } = resolveStripeCredentials();
const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);
const integrationIdentifier = process.env.STRIPE_INTEGRATION_IDENTIFIER?.trim() || "paykeel-verify";

const providerConfig = {
  apiKey,
  webhookSecret,
  mode,
  integrationIdentifier,
};
const stripe = createPaymentClient(createStripeProvider(providerConfig));

const previousRun = loadLatestRun("stripe", mode);
const action = doReconcile ? "reconcile" : doClose ? "close" : doRefund ? "refund" : "smoke";

const recorder = createRunRecorder({
  provider: "stripe",
  mode,
  action,
  initialArtifacts:
    action !== "smoke" && previousRun?.artifacts ? { ...previousRun.artifacts } : {},
});

await recorder.recordDiagnostics(() => diagnoseStripeConfig(providerConfig));

const cliProviderOrderId = getArgValue("provider-order-id");
const targetProviderOrderId = cliProviderOrderId || previousRun?.artifacts?.providerOrderId;

if (doReconcile) {
  if (!targetProviderOrderId) {
    throw new Error(
      `No providerOrderId found. Pass --provider-order-id cs_... (or run with --keep-open first).`,
    );
  }
  const order = await recorder.step("order.reconcile", async (ctx) => {
    const res = await stripe.getOrder({ providerOrderId: targetProviderOrderId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: res.orderId,
      providerOrderId: res.providerOrderId,
      amount: res.money.amount,
      currency: res.money.currency,
      lastOrderStatus: res.status,
      paidAt: res.paidAt,
      refundedAmount: res.refundedAmount,
      customerId: res.customerId,
      subscriptionId: res.subscriptionId,
    });
    ctx.note(
      `status=${res.status} amount=${formatMoney(res.money)} refunded=${String(res.refundedAmount ?? 0)}`,
    );
    return res;
  });

  if (order.status === "pending") {
    const modeFlag = isLive ? " --live" : "";
    recorder.markWaitingManual("Stripe Checkout session is still pending payment.", [
      `node scripts/sandbox/stripe.mjs${modeFlag} --reconcile`,
      `node scripts/sandbox/stripe.mjs${modeFlag} --close`,
    ]);
  } else {
    const modeFlag = isLive ? " --live" : "";
    if (order.status === "succeeded") {
      console.log(
        `  Next: run \`node scripts/sandbox/stripe.mjs${modeFlag} --refund\` to verify refund() + getRefund().`,
      );
    }
    recorder.finishPassed(`status=${order.status}`);
  }
  process.exit(0);
}

if (doClose) {
  if (!targetProviderOrderId) {
    throw new Error(
      `No providerOrderId found. Pass --provider-order-id cs_... (or run with --keep-open first).`,
    );
  }
  await recorder.step("order.close", async (ctx) => {
    const closed = await stripe.closeOrder({ providerOrderId: targetProviderOrderId });
    assert.equal(closed.closed, true, "Expected closed === true");
    ctx.setRequestId(closed.requestId);
    const verified = await stripe.getOrder({ providerOrderId: targetProviderOrderId });
    assert.equal(verified.status, "closed", `Expected closed status, got ${verified.status}`);
    ctx.mergeArtifacts({
      providerOrderId: targetProviderOrderId,
      lastOrderStatus: verified.status,
    });
    ctx.note(`closed=true verifiedStatus=${verified.status}`);
  });
  recorder.finishPassed("order closed");
  process.exit(0);
}

if (doRefund) {
  if (!targetProviderOrderId) {
    throw new Error(
      `No providerOrderId found. Pass --provider-order-id cs_...|pi_...|in_... (or run --reconcile first).`,
    );
  }
  const currentOrder = await recorder.step("order.get_before_refund", async (ctx) => {
    const res = await stripe.getOrder({ providerOrderId: targetProviderOrderId });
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
  const refundCurrency = (getArgValue("currency") || currentOrder.money.currency).toUpperCase();
  const refundId = getArgValue("refund-id") || makeOrderId("ref_stripe");

  // Persist refundId BEFORE sending write call so `isWriteUnknown: true` can be reconciled safely.
  const refundResult = await recorder.step(
    "refund.create",
    async (ctx) => {
      const res = await stripe.refund({
        orderId: currentOrder.orderId,
        providerOrderId: currentOrder.providerOrderId,
        refundId,
        money: { amount: refundAmount, currency: refundCurrency },
        reason: "requested_by_customer",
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
    { beforeArtifacts: { refundId, refundAmount, refundCurrency } },
  );

  await recorder.step("refund.get", async (ctx) => {
    const queried = await stripe.getRefund({
      providerRefundId: refundResult.providerRefundId,
      refundId,
      orderId: currentOrder.orderId,
    });
    ctx.setRequestId(queried.requestId);
    ctx.mergeArtifacts({ lastRefundStatus: queried.status });
    ctx.note(`status=${queried.status} amount=${formatMoney(queried.money)}`);
  });

  await recorder.step("order.get_after_refund", async (ctx) => {
    const after = await stripe.getOrder({ providerOrderId: currentOrder.providerOrderId });
    ctx.setRequestId(after.requestId);
    ctx.mergeArtifacts({
      lastOrderStatus: after.status,
      refundedAmount: after.refundedAmount,
    });
    ctx.note(`status=${after.status} refundedAmount=${String(after.refundedAmount ?? 0)}`);
  });

  recorder.finishPassed(`refund=${refundResult.providerRefundId}`);
  process.exit(0);
}

// --- Full Smoke / Checkout Creation Flow ---
const defaultAmount = isLive ? 50 : 100;
const amount = parsePositiveIntArg("amount", defaultAmount);
const currency = (getArgValue("currency") || "USD").toUpperCase();
const priceId = isLive
  ? process.env.STRIPE_LIVE_PRICE_ID?.trim()
  : process.env.STRIPE_TEST_PRICE_ID?.trim();
const orderId = makeOrderId(isLive ? "stripe_live" : "stripe");

const session = await recorder.step(
  "checkout.create",
  async (ctx) => {
    const res = await stripe.createCheckout(
      priceId
        ? {
            orderId,
            productId: priceId,
            successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
            cancelUrl: `${publicOrigin}/billing/cancel?order=${orderId}`,
            providerOptions: {
              stripe: {
                allowPromotionCodes: true,
                integrationIdentifier,
              },
            },
          }
        : {
            orderId,
            money: { amount, currency },
            subject: isLive ? "Paykeel Live Verification ($0.50)" : "Paykeel Sandbox Smoke Test",
            successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
            cancelUrl: `${publicOrigin}/billing/cancel?order=${orderId}`,
            providerOptions: {
              stripe: {
                allowPromotionCodes: true,
                invoiceCreation: true,
                integrationIdentifier,
              },
            },
          },
    );
    const expectedPrefix = isLive ? "cs_live_" : "cs_test_";
    assert.ok(
      res.providerOrderId?.startsWith(expectedPrefix),
      `Expected ${expectedPrefix} providerOrderId, got ${String(res.providerOrderId)}`,
    );
    assert.ok(res.checkoutUrl, "Expected checkoutUrl");
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId,
      providerOrderId: res.providerOrderId,
      checkoutUrl: res.checkoutUrl,
      amount,
      currency,
      lastOrderStatus: "pending",
    });
    ctx.note(`sessionId=${res.providerOrderId}`);
    console.log(`  URL ${res.checkoutUrl}`);
    return res;
  },
  { beforeArtifacts: { orderId, amount, currency } },
);

const order = await recorder.step("order.get_pending", async (ctx) => {
  const res = await stripe.getOrder({ providerOrderId: session.providerOrderId });
  assert.equal(res.status, "pending");
  ctx.setRequestId(res.requestId);
  ctx.mergeArtifacts({
    lastOrderStatus: res.status,
    amount: res.money.amount,
    currency: res.money.currency,
  });
  ctx.note(`status=${res.status} amount=${formatMoney(res.money)}`);
  return res;
});

if (!keepOpen) {
  await recorder.step("order.close", async (ctx) => {
    const closed = await stripe.closeOrder({ providerOrderId: session.providerOrderId });
    assert.equal(closed.closed, true);
    ctx.setRequestId(closed.requestId);
    const afterClose = await stripe.getOrder({ providerOrderId: session.providerOrderId });
    assert.equal(afterClose.status, "closed");
    ctx.mergeArtifacts({ lastOrderStatus: afterClose.status });
    ctx.note(`closed=true verifiedStatus=${afterClose.status}`);
  });
}

const existingRefundId =
  getArgValue("provider-refund-id") ||
  (isLive ? process.env.STRIPE_LIVE_REFUND_ID?.trim() : process.env.STRIPE_TEST_REFUND_ID?.trim());

await recorder.step("refund.get_existing", async (ctx) => {
  if (!existingRefundId) {
    ctx.skip("set STRIPE_TEST_REFUND_ID=re_... or --provider-refund-id to verify getRefund()");
  }
  const refund = await stripe.getRefund({ providerRefundId: existingRefundId });
  ctx.setRequestId(refund.requestId);
  ctx.mergeArtifacts({
    providerRefundId: refund.providerRefundId,
    lastRefundStatus: refund.status,
  });
  ctx.note(`status=${refund.status} amount=${formatMoney(refund.money)}`);
});

const subscriptionId =
  getArgValue("subscription") ||
  (isLive
    ? process.env.STRIPE_LIVE_SUBSCRIPTION_ID?.trim()
    : process.env.STRIPE_TEST_SUBSCRIPTION_ID?.trim());

await recorder.step("subscription.lifecycle", async (ctx) => {
  if (!subscriptionId) {
    ctx.skip(
      "set STRIPE_TEST_SUBSCRIPTION_ID=sub_... or --subscription to verify subscription APIs",
    );
  }
  const sub = await stripe.getSubscription({ subscriptionId });
  ctx.setRequestId(sub.requestId);
  ctx.mergeArtifacts({ subscriptionId: sub.subscriptionId, subscriptionStatus: sub.status });
  if (!testSubLifecycle) {
    ctx.note(
      `getSubscription ok status=${sub.status} cancelAtPeriodEnd=${String(sub.cancelAtPeriodEnd)}`,
    );
    return;
  }
  if (isLive) {
    ctx.skip("refusing --test-sub-lifecycle mutation in live mode; test in sandbox first");
  }
  const scheduled = await stripe.cancelSubscription({ subscriptionId, cancelAtPeriodEnd: true });
  assert.equal(scheduled.cancelAtPeriodEnd, true);
  const resumed = await stripe.resumeSubscription({ subscriptionId });
  assert.equal(resumed.cancelAtPeriodEnd, false);
  const updated = await stripe.updateSubscription({
    subscriptionId,
    metadata: { paykeel_verified_at: new Date().toISOString() },
  });
  ctx.setRequestId(updated.requestId);
  ctx.note(
    `get -> schedule_cancel -> resume -> update(metadata) passed (status=${updated.status})`,
  );
});

await recorder.step("webhook.verify_and_dispatch", async (ctx) => {
  const nowSec = Math.floor(Date.now() / 1000);
  const sign = (body) =>
    `t=${nowSec},v1=${createHmac("sha256", webhookSecret).update(`${nowSec}.${body}`).digest("hex")}`;

  const paidBody = JSON.stringify({
    id: `evt_smoke_paid_${nowSec}`,
    type: "checkout.session.completed",
    created: nowSec,
    livemode: isLive,
    data: {
      object: {
        id: session.providerOrderId,
        livemode: isLive,
        payment_status: "paid",
        client_reference_id: orderId,
        amount_total: order.money.amount,
        currency: order.money.currency.toLowerCase(),
        metadata: { order_id: orderId },
      },
    },
  });
  const disputeBody = JSON.stringify({
    id: `evt_smoke_dispute_${nowSec}`,
    type: "charge.dispute.created",
    created: nowSec,
    livemode: isLive,
    data: {
      object: {
        id: `dp_smoke_${nowSec}`,
        livemode: isLive,
        amount: order.money.amount,
        currency: order.money.currency.toLowerCase(),
        payment_intent: "pi_smoke_dispute",
        metadata: { order_id: orderId },
      },
    },
  });

  const seen = [];
  const dispatch = createWebhookEventDispatcher({
    "payment.succeeded": (e) => {
      seen.push(e.type);
    },
    "dispute.created": (e) => {
      seen.push(e.type);
    },
  });

  const paidEvent = await stripe.verifyAndParseWebhook({
    headers: { "stripe-signature": sign(paidBody) },
    rawBody: paidBody,
  });
  const disputeEvent = await stripe.verifyAndParseWebhook({
    headers: { "stripe-signature": sign(disputeBody) },
    rawBody: disputeBody,
  });
  await dispatch(paidEvent, undefined);
  await dispatch(disputeEvent, undefined);
  assert.deepEqual(seen, ["payment.succeeded", "dispute.created"]);
  ctx.note(`verified & dispatched ${seen.join(", ")}`);
});

await recorder.step("error.not_found_and_log_safe", async (ctx) => {
  const fakeId = isLive ? "cs_live_nonexistent_paykeel_check" : "cs_test_nonexistent_paykeel_check";
  try {
    await stripe.getOrder({ providerOrderId: fakeId });
    throw new Error("Expected not_found error");
  } catch (err) {
    assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
    const serialized = JSON.parse(JSON.stringify(err));
    assert.equal("raw" in serialized, false, "PaymentError.toJSON() must omit raw");
    ctx.setRequestId(err.requestId);
    ctx.note(`not_found confirmed, toJSON omits raw`);
  }
});

if (keepOpen) {
  const modeFlag = isLive ? " --live" : "";
  recorder.markWaitingManual(
    `Open checkoutUrl in your browser to pay (${formatMoney(order.money)}), then reconcile and refund.`,
    [
      `Open: ${session.checkoutUrl}`,
      `node scripts/sandbox/stripe.mjs${modeFlag} --reconcile`,
      `node scripts/sandbox/stripe.mjs${modeFlag} --refund`,
      `node scripts/sandbox/stripe.mjs${modeFlag} --close  # if you decide not to pay`,
    ],
  );
} else {
  recorder.finishPassed("all checks passed");
}
