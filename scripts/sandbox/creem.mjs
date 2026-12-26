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
const testSubLifecycle = getArgFlag("test-sub-lifecycle");
const mode = isLive ? "live" : "test";

if (isLive && process.env.CREEM_CONFIRM_LIVE_CALL !== "true") {
  throw new Error(
    "Refusing to run Creem LIVE mode without explicit opt-in. Set CREEM_CONFIRM_LIVE_CALL=true in .env.sandbox (or shell env) and pass --live.",
  );
}

const {
  createPaymentClient,
  createWebhookEventDispatcher,
  diagnoseCreemConfig,
  formatMoney,
  isPaymentError,
} = await import("../../packages/paykeel/dist/index.js");
const { createCreemProvider } = await import("../../packages/paykeel/dist/creem.js");

function resolveCreemCredentials() {
  if (isLive) {
    const apiKey = process.env.CREEM_LIVE_API_KEY?.trim() || process.env.CREEM_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        "Missing Creem live API key. Set CREEM_LIVE_API_KEY=creem_live_... in .env.sandbox.",
      );
    }
    if (apiKey.startsWith("creem_test_")) {
      throw new Error(
        "Refusing to run Creem --live with a test key. Configure CREEM_LIVE_API_KEY=creem_live_....",
      );
    }
    const webhookSecret =
      process.env.CREEM_LIVE_WEBHOOK_SECRET?.trim() || process.env.CREEM_WEBHOOK_SECRET?.trim();
    if (!webhookSecret) {
      throw new Error(
        "Missing Creem live webhook secret. Set CREEM_LIVE_WEBHOOK_SECRET=whsec_... in .env.sandbox.",
      );
    }
    const productId = process.env.CREEM_LIVE_PRODUCT_ID?.trim();
    if (!doReconcile && !productId) {
      throw new Error(
        "Missing CREEM_LIVE_PRODUCT_ID=prod_... in .env.sandbox (required to create a live checkout).",
      );
    }
    return { apiKey, webhookSecret, productId };
  }

  const apiKey = requireEnv("CREEM_API_KEY");
  if (apiKey.startsWith("creem_live_")) {
    throw new Error(
      "Refusing to run Creem test smoke with a live API key. Pass --live with CREEM_CONFIRM_LIVE_CALL=true if you intend to test live mode.",
    );
  }
  const webhookSecret = requireEnv("CREEM_WEBHOOK_SECRET");
  const productId = doReconcile
    ? process.env.CREEM_TEST_PRODUCT_ID?.trim()
    : requireEnv("CREEM_TEST_PRODUCT_ID");
  return { apiKey, webhookSecret, productId };
}

const { apiKey, webhookSecret, productId } = resolveCreemCredentials();
const publicOrigin = (process.env.PUBLIC_ORIGIN?.trim() || "https://example.com").replace(
  /\/+$/,
  "",
);

const providerConfig = { apiKey, webhookSecret, mode };
const creem = createPaymentClient(createCreemProvider(providerConfig));

const previousRun = loadLatestRun("creem", mode);
const action = doReconcile ? "reconcile" : "smoke";

const recorder = createRunRecorder({
  provider: "creem",
  mode,
  action,
  initialArtifacts:
    action !== "smoke" && previousRun?.artifacts ? { ...previousRun.artifacts } : {},
});

await recorder.recordDiagnostics(() => diagnoseCreemConfig(providerConfig));

if (doReconcile) {
  const targetId = getArgValue("provider-order-id") || previousRun?.artifacts?.providerOrderId;
  if (!targetId) {
    throw new Error(
      "No providerOrderId found. Pass --provider-order-id ch_...|tran_... (or run with --keep-open first).",
    );
  }

  const order = await recorder.step("order.reconcile", async (ctx) => {
    const res = await creem.getOrder({ providerOrderId: targetId });
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId: res.orderId,
      providerOrderId: res.providerOrderId,
      amount: res.money.amount,
      currency: res.money.currency,
      lastOrderStatus: res.status,
      paidAt: res.paidAt,
      customerId: res.customerId,
      subscriptionId: res.subscriptionId,
    });
    const displayMoney =
      res.money.amount > 0 ? formatMoney(res.money) : `${res.money.amount} ${res.money.currency}`;
    ctx.note(`status=${res.status} amount=${displayMoney}`);
    return res;
  });

  if (order.status === "pending") {
    const modeFlag = isLive ? " --live" : "";
    recorder.markWaitingManual("Creem checkout is still pending payment.", [
      `node scripts/sandbox/creem.mjs${modeFlag} --reconcile`,
    ]);
  } else {
    if (order.status === "succeeded" && isLive) {
      console.log(
        "  Reminder: Creem does not offer a refund API. Issue the manual refund in Creem Dashboard to verify the `refund.created` webhook.",
      );
    }
    recorder.finishPassed(`status=${order.status}`);
  }
  process.exit(0);
}

// --- Full Smoke / Checkout Creation Flow ---
const orderId = makeOrderId(isLive ? "creem_live" : "creem");
const quantity = parsePositiveIntArg("quantity", 1);
const discountCode = isLive
  ? process.env.CREEM_LIVE_DISCOUNT_CODE?.trim()
  : process.env.CREEM_TEST_DISCOUNT_CODE?.trim();

const session = await recorder.step(
  "checkout.create",
  async (ctx) => {
    const res = await creem.createCheckout({
      orderId,
      productId: productId,
      quantity,
      successUrl: `${publicOrigin}/billing/return?order=${orderId}`,
      ...(discountCode ? { providerOptions: { creem: { discountCode } } } : {}),
    });
    assert.ok(res.providerOrderId, "Expected providerOrderId");
    assert.ok(res.checkoutUrl, "Expected checkoutUrl");
    ctx.setRequestId(res.requestId);
    ctx.mergeArtifacts({
      orderId,
      providerOrderId: res.providerOrderId,
      checkoutUrl: res.checkoutUrl,
      productId,
      quantity,
      lastOrderStatus: "pending",
    });
    ctx.note(`checkoutId=${res.providerOrderId} quantity=${quantity}`);
    console.log(`  URL ${res.checkoutUrl}`);
    return res;
  },
  { beforeArtifacts: { orderId, productId, quantity } },
);

await recorder.step("order.get_pending", async (ctx) => {
  const order = await creem.getOrder({ providerOrderId: session.providerOrderId });
  ctx.setRequestId(order.requestId);
  ctx.mergeArtifacts({
    lastOrderStatus: order.status,
    amount: order.money.amount,
    currency: order.money.currency,
  });
  ctx.note(`status=${order.status} amount=${order.money.amount} ${order.money.currency}`);
});

await recorder.step("validation.reject_ord_prefix", async (ctx) => {
  try {
    await creem.getOrder({ providerOrderId: "ord_invalid_paykeel_check" });
    throw new Error("Expected validation error for ord_... prefix");
  } catch (err) {
    assert.ok(isPaymentError(err) && err.code === "validation", `Unexpected error: ${String(err)}`);
    ctx.note("ord_... rejected with validation");
  }
});

await recorder.step("capabilities.unsupported_gating", async (ctx) => {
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
  ctx.note("closeOrder, refund, getRefund all throw unsupported");
});

const subscriptionId =
  getArgValue("subscription") ||
  (isLive
    ? process.env.CREEM_LIVE_SUBSCRIPTION_ID?.trim()
    : process.env.CREEM_TEST_SUBSCRIPTION_ID?.trim());

await recorder.step("subscription.lifecycle", async (ctx) => {
  if (!subscriptionId) {
    ctx.skip(
      "set CREEM_TEST_SUBSCRIPTION_ID=sub_... or --subscription to verify subscription APIs",
    );
  }
  const sub = await creem.getSubscription({ subscriptionId });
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
  const scheduled = await creem.cancelSubscription({ subscriptionId, cancelAtPeriodEnd: true });
  assert.equal(scheduled.cancelAtPeriodEnd, true);
  const resumed = await creem.resumeSubscription({ subscriptionId });
  assert.equal(resumed.cancelAtPeriodEnd, false);
  ctx.setRequestId(resumed.requestId);
  ctx.note(`get -> schedule_cancel -> resume passed (status=${resumed.status})`);
});

await recorder.step("webhook.verify_and_dispatch", async (ctx) => {
  const creemObjectMode = isLive ? "prod" : "test";
  const sign = (body) => createHmac("sha256", webhookSecret).update(body).digest("hex");

  const paidBody = JSON.stringify({
    id: `evt_creem_smoke_paid_${Date.now()}`,
    eventType: "checkout.completed",
    created_at: Date.now(),
    object: {
      id: session.providerOrderId,
      mode: creemObjectMode,
      request_id: orderId,
      order: { id: "ord_smoke", amount: 100, currency: "usd", transaction: "tran_smoke" },
      metadata: { order_id: orderId },
    },
  });
  const disputeBody = JSON.stringify({
    id: `evt_creem_smoke_dispute_${Date.now()}`,
    eventType: "dispute.created",
    created_at: Date.now(),
    object: {
      id: "disp_smoke",
      mode: creemObjectMode,
      amount: 100,
      currency: "usd",
      checkout: { id: session.providerOrderId, request_id: orderId },
      metadata: { order_id: orderId },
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

  const paidEvent = await creem.verifyAndParseWebhook({
    headers: { "creem-signature": sign(paidBody) },
    rawBody: paidBody,
  });
  const disputeEvent = await creem.verifyAndParseWebhook({
    headers: { "creem-signature": sign(disputeBody) },
    rawBody: disputeBody,
  });
  await dispatch(paidEvent, undefined);
  await dispatch(disputeEvent, undefined);
  assert.deepEqual(seen, ["payment.succeeded", "dispute.created"]);
  ctx.note(`verified & dispatched ${seen.join(", ")}`);
});

await recorder.step("error.not_found_and_log_safe", async (ctx) => {
  try {
    await creem.getOrder({ providerOrderId: "ch_nonexistent_paykeel_check" });
    throw new Error("Expected not_found error");
  } catch (err) {
    assert.ok(isPaymentError(err) && err.code === "not_found", `Unexpected error: ${String(err)}`);
    const serialized = JSON.parse(JSON.stringify(err));
    assert.equal("raw" in serialized, false, "PaymentError.toJSON() must omit raw");
    ctx.setRequestId(err.requestId);
    ctx.note(`not_found confirmed (${err.message})`);
  }
});

if (keepOpen) {
  const modeFlag = isLive ? " --live" : "";
  recorder.markWaitingManual(
    "Open checkoutUrl in your browser to complete payment, then reconcile (and refund in Creem Dashboard if live).",
    [`Open: ${session.checkoutUrl}`, `node scripts/sandbox/creem.mjs${modeFlag} --reconcile`],
  );
} else {
  recorder.finishPassed("all checks passed");
}
