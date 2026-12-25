import assert from "node:assert/strict";

async function main() {
  // Load actual built ESM dist/ bundles directly (no Vite/Vitest alias shims)
  // so Node's real package `exports` map resolution is exercised across @paykeel/*.
  const root = await import("../packages/paykeel/dist/index.js");
  const core = await import("../packages/paykeel/dist/core.js");
  const stripe = await import("../packages/paykeel/dist/stripe.js");
  const creem = await import("../packages/paykeel/dist/creem.js");
  const alipay = await import("../packages/paykeel/dist/alipay.js");
  const wechat = await import("../packages/paykeel/dist/wechat.js");
  const adapters = await import("../packages/paykeel/dist/adapters.js");
  const testing = await import("../packages/paykeel/dist/testing.js");
  const coreInternal = await import("../packages/core/dist/internal/index.js");

  assert.equal(typeof root.createPaymentClient, "function");
  assert.equal(typeof core.createPaymentClient, "function");
  assert.equal(root.createPaymentClient, core.createPaymentClient);
  assert.equal(typeof root.createPaymentRouter, "function");
  assert.equal(root.createPaymentRouter, core.createPaymentRouter);
  assert.equal(typeof root.isPaymentError, "function");
  assert.equal(Array.isArray(root.PAYMENT_ERROR_CODES), true);
  assert.equal(typeof root.edgeFetch, "function");
  assert.equal(typeof root.edgeFetchRaw, "function");
  assert.equal(typeof root.extractRawWebhook, "function");
  assert.equal(typeof root.parseMoney, "function");
  assert.equal(typeof root.formatMinorUnits, "function");
  assert.equal(typeof root.formatMoney, "function");
  assert.equal(typeof root.createWebhookEventDispatcher, "function");
  assert.equal(typeof root.dispatchWebhookEvent, "function");
  assert.equal(typeof root.isSubscriptionPaymentEvent, "function");
  assert.equal(typeof root.compactProviders, "function");
  assert.equal(typeof root.verifyRsaKeyPair, "function");
  assert.equal(typeof root.diagnoseStripeConfig, "function");
  assert.equal(typeof root.diagnoseCreemConfig, "function");
  assert.equal(typeof root.diagnoseAlipayConfig, "function");
  assert.equal(typeof root.diagnoseWechatConfig, "function");
  assert.equal(typeof stripe.createStripeProvider, "function");
  assert.equal(typeof creem.createCreemProvider, "function");
  assert.equal(typeof alipay.createAlipayProvider, "function");
  assert.equal(typeof alipay.fenToYuan, "function");
  assert.equal(typeof alipay.yuanToFen, "function");
  assert.equal(typeof alipay.formatAlipayCstTimestamp, "function");
  assert.equal(typeof wechat.createWechatPayProvider, "function");
  assert.equal(typeof adapters.createWebhookHandler, "function");
  assert.equal(typeof adapters.createHonoWebhookHandler, "function");
  assert.equal(typeof adapters.createTanStackWebhookHandler, "function");
  assert.equal(typeof adapters.createNextWebhookHandler, "function");
  assert.equal(typeof adapters.createWebhookRouter, "function");
  assert.equal(typeof adapters.createHonoWebhookRouter, "function");
  assert.equal(typeof adapters.createTanStackWebhookRouter, "function");
  assert.equal(typeof adapters.createNextWebhookRouter, "function");
  assert.equal(typeof adapters.createNodeWebhookHandler, "function");
  assert.equal(typeof adapters.createNodeWebhookRouter, "function");
  assert.equal(typeof testing.MockProvider, "function");
  assert.equal(typeof testing.signMockWebhook, "function");
  assert.equal(typeof testing.createMockWebhookRequest, "function");
  assert.equal(typeof testing.createMockCheckoutServer, "function");
  assert.equal(typeof coreInternal.hmacSha256Sign, "function");
  assert.equal(typeof coreInternal.rsaVerifySha256, "function");
  assert.equal(typeof coreInternal.formatRfc3339CstTimestamp, "function");
  assert.equal(typeof coreInternal.clearWebCryptoKeyCache, "function");

  // Verify providers construct cleanly and expose frozen capability matrices without Node APIs.
  assert.equal(Object.isFrozen(stripe.STRIPE_CAPABILITIES), true);
  assert.equal(Object.isFrozen(creem.CREEM_CAPABILITIES), true);
  assert.equal(Object.isFrozen(alipay.ALIPAY_CAPABILITIES), true);
  assert.equal(Object.isFrozen(wechat.WECHATPAY_CAPABILITIES), true);

  // End-to-end MockProvider + createPaymentClient + webhook adapter + getRefund smoke test.
  const mock = new testing.MockProvider({ name: "wechat" });
  const client = root.createPaymentClient(mock);
  const session = await client.createCheckout({
    orderId: "ord_smoke_1",
    money: { amount: 1990, currency: "CNY" },
    subject: "Dist Smoke Order",
    mode: "qrcode",
  });
  assert.equal(session.mode, "qrcode");
  assert.ok(session.qrCodeUrl);

  const paidEvent = mock.completeOrder("ord_smoke_1");
  const signedReq = await mock.createSignedWebhookRequest(paidEvent);
  const seen = [];
  const handler = adapters.createWebhookHandler({
    provider: client,
    onEvent: async (evt) => {
      seen.push(evt.eventId);
    },
  });
  const res = await handler(signedReq);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { code: "SUCCESS", message: "OK" });
  assert.deepEqual(seen, [paidEvent.eventId]);

  await client.refund({
    orderId: "ord_smoke_1",
    refundId: "ref_smoke_1",
    money: { amount: 500, currency: "CNY" },
  });
  const fetchedRefund = await client.getRefund({ refundId: "ref_smoke_1" });
  assert.equal(fetchedRefund.money.amount, 500);
  assert.equal(fetchedRefund.status, "succeeded");

  // Verify MockProvider.createSubscriptionEvent + adapter/provider maxBodyBytes coordination across dist bundles.
  const subMock = new testing.MockProvider({ name: "stripe", maxWebhookBodyBytes: 256 });
  await subMock.createCheckout({
    orderId: "ord_sub_smoke",
    money: { amount: 2900, currency: "USD" },
    subject: "Pro Plan",
    paymentType: "subscription",
    interval: "month",
  });
  const paidSubEvt = subMock.completeOrder("ord_sub_smoke");
  assert.ok(paidSubEvt.subscriptionId);
  const subEvent = subMock.createSubscriptionEvent(
    paidSubEvt.subscriptionId,
    "subscription.active",
  );
  assert.equal(subEvent.type, "subscription.active");
  const subHandler = adapters.createWebhookHandler({
    provider: subMock,
    onEvent: async () => {},
  });
  const oversizedReq = new Request("https://example.test/webhooks/stripe", {
    method: "POST",
    body: "x".repeat(300),
  });
  const oversizedRes = await subHandler(oversizedReq);
  assert.equal(oversizedRes.status, 413);

  // Verify multi-provider router + dynamic webhook router + key rotation across dist bundles.
  const rotAlipay = new testing.MockProvider({
    name: "alipay",
    webhookSecret: ["whsec_cur", "whsec_prev"],
  });
  const router = root.createPaymentRouter(
    { wechat: mock, alipay: rotAlipay },
    { defaultProvider: "wechat" },
  );
  const aliSession = await router.createCheckout("alipay", {
    orderId: "ord_router_ali",
    money: { amount: 1200, currency: "CNY" },
    subject: "Router Smoke",
    mode: "qrcode",
  });
  assert.equal(aliSession.provider, "alipay");
  const aliPaidEvt = rotAlipay.completeOrder("ord_router_ali");
  const prevSignedReq = await rotAlipay.createSignedWebhookRequest(aliPaidEvt, {
    url: "https://example.test/webhooks/alipay",
    secret: "whsec_prev",
  });
  const webhookRouter = adapters.createWebhookRouter({
    providers: router,
    onEvent: async (evt) => {
      seen.push(evt.eventId);
    },
  });
  const aliAck = await webhookRouter(prevSignedReq);
  assert.equal(aliAck.status, 200);
  assert.equal(await aliAck.text(), "success");

  // Verify money helpers across dist bundles.
  const parsedMoney = root.parseMoney("19.90", "USD");
  assert.deepEqual(parsedMoney, { amount: 1990, currency: "USD" });
  assert.equal(root.formatMinorUnits(parsedMoney), "19.90");
  assert.equal(root.formatMoney(parsedMoney, { locale: "en-US" }), "$19.90");

  // Verify compactProviders + router.listChannels().
  const compacted = root.compactProviders({ wechat: mock, disabled: undefined, alipay: rotAlipay });
  assert.deepEqual(Object.keys(compacted), ["wechat", "alipay"]);
  const channels = router.listChannels();
  assert.equal(channels.length, 2);
  assert.equal(channels[0].key, "wechat");
  assert.equal(channels[0].provider, "wechat");

  // Verify typed webhook dispatcher + isSubscriptionPaymentEvent.
  const dispatched = [];
  const dispatch = root.createWebhookEventDispatcher({
    "payment.succeeded": async (evt) => {
      dispatched.push(evt.orderId);
    },
  });
  await dispatch(paidEvent);
  assert.deepEqual(dispatched, ["ord_smoke_1"]);
  assert.equal(root.isSubscriptionPaymentEvent(paidSubEvt), true);
  assert.equal(root.isSubscriptionPaymentEvent(paidEvent), false);

  // Verify offline config diagnostics.
  const stripeDiag = await root.diagnoseStripeConfig({
    apiKey: "rk_test_smoke_key",
    webhookSecret: "whsec_smoke_secret",
  });
  assert.equal(stripeDiag.ok, true);
  assert.equal(stripeDiag.provider, "stripe");

  // Verify resumeSubscription & updateSubscription on MockProvider.
  const canceledSub = await subMock.cancelSubscription({
    subscriptionId: paidSubEvt.subscriptionId,
    cancelAtPeriodEnd: true,
  });
  assert.equal(canceledSub.cancelAtPeriodEnd, true);
  const resumedSub = await subMock.resumeSubscription({
    subscriptionId: paidSubEvt.subscriptionId,
  });
  assert.equal(resumedSub.cancelAtPeriodEnd, false);
  const updatedSub = await subMock.updateSubscription({
    subscriptionId: paidSubEvt.subscriptionId,
    productId: "price_pro_yearly",
    quantity: 3,
    prorationBehavior: "always_invoice",
    metadata: { tier: "pro" },
  });
  assert.equal(updatedSub.productId, "price_pro_yearly");
  assert.equal(updatedSub.metadata.tier, "pro");

  // Verify createNodeWebhookHandler with a fake async-iterable request.
  const nodeSeen = [];
  const nodeHandler = adapters.createNodeWebhookHandler({
    provider: mock,
    onEvent: async (evt) => {
      nodeSeen.push(evt.eventId);
    },
  });
  const nodeRawBody = JSON.stringify(paidEvent);
  const nodeSig = await testing.signMockWebhook({ payload: nodeRawBody });
  const fakeNodeReq = {
    method: "POST",
    url: "/api/webhooks/wechat",
    headers: {
      "content-type": "application/json",
      "x-paykeel-mock-signature": nodeSig,
    },
    async *[Symbol.asyncIterator]() {
      yield new TextEncoder().encode(nodeRawBody);
    },
  };
  let nodeStatus = 0;
  let nodeBody = "";
  const fakeNodeRes = {
    set statusCode(code) {
      nodeStatus = code;
    },
    get statusCode() {
      return nodeStatus;
    },
    setHeader() {},
    end(chunk) {
      nodeBody =
        chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : String(chunk ?? "");
    },
  };
  await nodeHandler(fakeNodeReq, fakeNodeRes);
  assert.equal(nodeStatus, 200);
  assert.deepEqual(JSON.parse(nodeBody), { code: "SUCCESS", message: "OK" });
  assert.deepEqual(nodeSeen, [paidEvent.eventId]);

  // Verify createMockCheckoutServer rendering HTML + completing an order via signed webhook.
  const devMock = new testing.MockProvider({
    name: "mock",
    checkoutBaseUrl: "http://localhost:3000/api/dev/paykeel",
  });
  const devWebhookSeen = [];
  const devWebhookHandler = adapters.createWebhookHandler({
    provider: devMock,
    onEvent: async (evt) => {
      devWebhookSeen.push(`${evt.type}:${evt.orderId}`);
    },
  });
  const devServer = testing.createMockCheckoutServer({
    provider: devMock,
    onWebhookRequest: devWebhookHandler,
  });
  const devCheckout = await devMock.createCheckout({
    orderId: "ord_dev_smoke",
    money: { amount: 2500, currency: "USD" },
    subject: "Dev Simulator Smoke",
  });
  assert.equal(
    devCheckout.checkoutUrl,
    "http://localhost:3000/api/dev/paykeel/checkout/ord_dev_smoke",
  );
  const htmlRes = await devServer(new Request(devCheckout.checkoutUrl, { method: "GET" }));
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.ok(htmlText.includes("Dev Simulator Smoke"));
  const actionRes = await devServer(
    new Request("http://localhost:3000/api/dev/paykeel/action/ord_dev_smoke", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ action: "complete" }),
    }),
  );
  assert.equal(actionRes.status, 200);
  const actionJson = await actionRes.json();
  assert.equal(actionJson.ok, true);
  assert.equal(actionJson.order.status, "succeeded");
  assert.deepEqual(devWebhookSeen, ["payment.succeeded:ord_dev_smoke"]);

  // Verify createPaymentClient rejects structurally incomplete objects at runtime.
  assert.throws(() => root.createPaymentClient({ name: "broken" }), root.isPaymentError);

  // Verify timestamp formatting drops fractional seconds.
  assert.equal(
    coreInternal.formatRfc3339CstTimestamp(new Date("2026-12-17T02:00:00.999Z"), "wechat"),
    "2026-12-17T10:00:00+08:00",
  );

  console.log("Dist ESM smoke test passed (all 8 public subpaths + @paykeel/core/internal).");
}

main().catch((error) => {
  console.error("Dist ESM smoke test failed:", error);
  process.exit(1);
});
