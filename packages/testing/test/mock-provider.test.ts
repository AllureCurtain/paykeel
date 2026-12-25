import { PaymentError } from "@paykeel/core";
import { describe, expect, it } from "vitest";
import {
  createMockWebhookRequest,
  MOCK_WEBHOOK_SIGNATURE_HEADER,
  MockProvider,
} from "../src/index.js";

describe("@paykeel/testing — MockProvider & signed webhook suite", () => {
  it("completes full checkout -> signed webhook -> order query -> idempotent partial/full refund flow", async () => {
    const clockMs = Date.parse("2026-12-16T12:00:00.000Z");
    const provider = new MockProvider({
      webhookSecret: "whsec_unit_test_123",
      now: () => clockMs,
    });

    const checkout = await provider.createCheckout({
      orderId: "ord_1001",
      money: { amount: 5000, currency: "usd" },
      subject: "Pro Plan Credits",
      mode: "redirect",
      metadata: { userId: "usr_42" },
    });

    expect(checkout.mode).toBe("redirect");
    expect(checkout.checkoutUrl).toContain(checkout.providerOrderId);

    const pending = await provider.getOrder({ orderId: "ord_1001" });
    expect(pending.status).toBe("pending");
    expect(pending.money).toEqual({ amount: 5000, currency: "USD" });

    // Simulate payment completion & signed webhook delivery
    const paidEvent = provider.completeOrder("ord_1001");
    const webhookReq = await provider.createSignedWebhookRequest(paidEvent);
    const verifiedEvent = await provider.verifyAndParseWebhook(webhookReq);

    expect(verifiedEvent.type).toBe("payment.succeeded");
    expect(verifiedEvent.orderId).toBe("ord_1001");
    expect(verifiedEvent.amount).toBe(5000);
    expect(verifiedEvent.currency).toBe("USD");
    expect(verifiedEvent.metadata).toEqual({ userId: "usr_42" });

    // Partial refund #1 + idempotent replay with exact same refundId
    const refund1 = await provider.refund({
      refundId: "ref_1001_a",
      orderId: "ord_1001",
      money: { amount: 2000, currency: "USD" },
    });
    expect(refund1.status).toBe("succeeded");

    const replayRefund1 = await provider.refund({
      refundId: "ref_1001_a",
      orderId: "ord_1001",
      money: { amount: 2000, currency: "USD" },
    });
    expect(replayRefund1.providerRefundId).toBe(refund1.providerRefundId);

    // Conflicting reuse of same refundId with different amount must fail with 'conflict'
    await expect(
      provider.refund({
        refundId: "ref_1001_a",
        orderId: "ord_1001",
        money: { amount: 1500, currency: "USD" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Over-refund must fail with 'validation'
    await expect(
      provider.refund({
        refundId: "ref_1001_over",
        orderId: "ord_1001",
        money: { amount: 3001, currency: "USD" },
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const afterPartial = await provider.getOrder({ providerOrderId: checkout.providerOrderId });
    expect(afterPartial.status).toBe("partially_refunded");
    expect(afterPartial.refundedAmount).toBe(2000);

    // Remaining refund transitions order to terminal 'refunded'
    await provider.refund({
      refundId: "ref_1001_b",
      orderId: "ord_1001",
      money: { amount: 3000, currency: "USD" },
    });
    const afterFull = await provider.getOrder({ orderId: "ord_1001" });
    expect(afterFull.status).toBe("refunded");
    expect(afterFull.refundedAmount).toBe(5000);

    // Query refund by merchant refundId and providerRefundId
    const byId = await provider.getRefund({ refundId: "ref_1001_a" });
    expect(byId.providerRefundId).toBe(refund1.providerRefundId);
    expect(byId.money).toEqual({ amount: 2000, currency: "USD" });

    const byProviderId = await provider.getRefund({
      providerRefundId: refund1.providerRefundId,
    });
    expect(byProviderId.refundId).toBe("ref_1001_a");

    await expect(provider.getRefund({ refundId: "ref_missing" })).rejects.toMatchObject({
      code: "not_found",
    });

    provider.failNext("getRefund", "network_error");
    await expect(provider.getRefund({ refundId: "ref_1001_a" })).rejects.toMatchObject({
      code: "network_error",
      isWriteUnknown: false,
    });
  });

  it("supports catalog-driven productId checkouts without money/subject and omits client_params mode", async () => {
    const provider = new MockProvider();
    expect(provider.capabilities.checkoutModes).toEqual(["redirect", "qrcode", "jsapi", "h5"]);

    const session = await provider.createCheckout({
      orderId: "ord_catalog_1",
      productId: "prod_123",
    });
    expect(session.checkoutUrl).toBeDefined();
    const order = await provider.getOrder({ orderId: "ord_catalog_1" });
    expect(order.money.amount).toBeGreaterThan(0);

    // Optional returnUrl in createPortalSession
    const portal = await provider.createPortalSession({ customerId: "cus_catalog_1" });
    expect(portal.url).toContain("cus_catalog_1");
  });

  it("separates cancelAtPeriodEnd boolean from terminal canceled subscription status", async () => {
    const provider = new MockProvider();
    const session = await provider.createCheckout({
      orderId: "ord_sub_1",
      money: { amount: 2900, currency: "USD" },
      subject: "Monthly Pro",
      paymentType: "subscription",
      interval: "month",
      customerId: "cus_99",
    });

    const order = await provider.getOrder({ providerOrderId: session.providerOrderId });
    expect(order.subscriptionId).toBeDefined();

    const scheduled = await provider.cancelSubscription({
      subscriptionId: order.subscriptionId!,
      cancelAtPeriodEnd: true,
    });
    expect(scheduled.status).toBe("active");
    expect(scheduled.cancelAtPeriodEnd).toBe(true);

    const immediate = await provider.cancelSubscription({
      subscriptionId: order.subscriptionId!,
      cancelAtPeriodEnd: false,
    });
    expect(immediate.status).toBe("canceled");
    expect(immediate.cancelAtPeriodEnd).toBe(false);

    // Calling cancelAtPeriodEnd on an already-canceled subscription must keep cancelAtPeriodEnd=false
    const stillCanceled = await provider.cancelSubscription({
      subscriptionId: order.subscriptionId!,
      cancelAtPeriodEnd: true,
    });
    expect(stillCanceled.status).toBe("canceled");
    expect(stillCanceled.cancelAtPeriodEnd).toBe(false);
  });

  it("enforces capability gating and fault injection", async () => {
    const alipayLikeMock = new MockProvider({
      name: "alipay-mock",
      capabilities: {
        checkoutModes: ["qrcode", "redirect"],
        subscription: false,
        customerPortal: false,
      },
    });

    await expect(
      alipayLikeMock.createCheckout({
        orderId: "ord_sub_fail",
        money: { amount: 1000, currency: "CNY" },
        subject: "Unsupported Sub",
        paymentType: "subscription",
      }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "alipay-mock" });

    await expect(
      alipayLikeMock.createPortalSession({
        customerId: "cus_1",
        returnUrl: "https://app.test/account",
      }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "alipay-mock" });

    alipayLikeMock.failNext("createCheckout", "network_error");
    await expect(
      alipayLikeMock.createCheckout({
        orderId: "ord_timeout",
        money: { amount: 1000, currency: "CNY" },
        subject: "QR Order",
        mode: "qrcode",
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      isWriteUnknown: true,
    });
  });

  it("rejects tampered webhook bodies, wrong secrets, and replay window violations", async () => {
    const baseMs = Date.parse("2026-12-16T15:00:00.000Z");
    const provider = new MockProvider({
      webhookSecret: "whsec_real_secret",
      webhookToleranceSeconds: 300,
      now: () => baseMs,
    });

    // Wrong secret
    const wrongSecretReq = await createMockWebhookRequest({
      event: {
        eventId: "evt_bad_1",
        provider: "mock",
        type: "payment.succeeded",
        occurredAt: new Date(baseMs).toISOString(),
        metadata: {},
        raw: {},
      },
      secret: "whsec_wrong_secret",
      timestampSeconds: Math.floor(baseMs / 1000),
    });
    await expect(provider.verifyAndParseWebhook(wrongSecretReq)).rejects.toThrowError(PaymentError);
    await expect(
      provider.verifyAndParseWebhook({
        headers: {
          [MOCK_WEBHOOK_SIGNATURE_HEADER]: wrongSecretReq.headers.get(
            MOCK_WEBHOOK_SIGNATURE_HEADER,
          )!,
        },
        rawBody: '{"eventId":"evt_tampered","type":"payment.succeeded"}',
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Stale replay timestamp (10 minutes old > 300s tolerance)
    const staleReq = await createMockWebhookRequest({
      event: {
        eventId: "evt_stale_1",
        provider: "mock",
        type: "payment.succeeded",
        occurredAt: new Date(baseMs).toISOString(),
        metadata: {},
        raw: {},
      },
      secret: "whsec_real_secret",
      timestampSeconds: Math.floor(baseMs / 1000) - 600,
    });
    const staleReqClone = staleReq.clone();
    await expect(provider.verifyAndParseWebhook(staleReq)).rejects.toMatchObject({
      code: "signature_invalid",
    });

    // Malformed non-hex v1 throws signature_invalid (not validation)
    await expect(
      provider.verifyAndParseWebhook({
        headers: {
          [MOCK_WEBHOOK_SIGNATURE_HEADER]: `t=${Math.floor(baseMs / 1000)},v1=not-hex!`,
        },
        rawBody: "{}",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // webhookToleranceSeconds === 0 disables replay window checks (parity with Stripe/WeChat)
    const noReplayLimit = new MockProvider({
      webhookSecret: "whsec_real_secret",
      webhookToleranceSeconds: 0,
      now: () => baseMs,
    });
    const acceptedStale = await noReplayLimit.verifyAndParseWebhook(staleReqClone);
    expect(acceptedStale.eventId).toBe("evt_stale_1");

    // Trimmed orderId & refundId behave identically to real providers
    const trimmedSession = await noReplayLimit.createCheckout({
      orderId: "  ord_trim_1  ",
      money: { amount: 500, currency: "USD" },
      subject: "Trimmed",
    });
    expect(trimmedSession.orderId).toBe("ord_trim_1");
    noReplayLimit.completeOrder("ord_trim_1");
    const trimmedRefund = await noReplayLimit.refund({
      orderId: " ord_trim_1 ",
      refundId: " ref_trim_1 ",
      money: { amount: 500, currency: "USD" },
    });
    expect(trimmedRefund.refundId).toBe("ref_trim_1");
    expect((await noReplayLimit.getRefund({ refundId: "ref_trim_1" })).refundId).toBe("ref_trim_1");
  });

  it("supports failOrder, createCloseOrderEvent, createRefundEvent, and enforces strict webhook & input validation", async () => {
    const baseMs = 1_750_000_000_000;
    const provider = new MockProvider({
      name: "mock_ext",
      webhookSecret: "whsec_ext",
      now: () => baseMs,
    });

    // Invalid tolerance rejected
    expect(() => new MockProvider({ webhookToleranceSeconds: -5 })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );

    // failOrder lifecycle + conflict on already-failed order
    await provider.createCheckout({
      orderId: "ord_fail_1",
      money: { amount: 1200, currency: "USD" },
      subject: "Fail Me",
      customerId: "cus_1",
      metadata: { tier: "pro" },
    });
    const failedEvent = provider.failOrder("ord_fail_1");
    expect(failedEvent.type).toBe("payment.failed");
    expect(failedEvent.amount).toBe(1200);
    expect(failedEvent.metadata).toEqual({ tier: "pro" });
    expect((await provider.getOrder({ orderId: "ord_fail_1" })).status).toBe("failed");
    expect(() => provider.failOrder("ord_fail_1")).toThrowError(
      expect.objectContaining({ code: "conflict" }),
    );
    expect(() => provider.completeOrder("ord_fail_1")).toThrowError(
      expect.objectContaining({ code: "conflict" }),
    );

    // createCloseOrderEvent lifecycle + already-closed idempotency + conflict on paid order
    await provider.createCheckout({
      orderId: "ord_close_1",
      money: { amount: 800, currency: "USD" },
      subject: "Close Me",
    });
    const closedEvent = provider.createCloseOrderEvent("ord_close_1");
    expect(closedEvent.type).toBe("payment.closed");
    expect((await provider.getOrder({ orderId: "ord_close_1" })).status).toBe("closed");
    const closedReq = await provider.createSignedWebhookRequest(closedEvent);
    const parsedClosed = await provider.verifyAndParseWebhook(closedReq);
    expect(parsedClosed.type).toBe("payment.closed");

    // createRefundEvent (succeeded + failed) + not_found
    await provider.createCheckout({
      orderId: "ord_ref_evt",
      money: { amount: 1000, currency: "USD" },
      subject: "Refundable",
      customerId: "cus_2",
      metadata: { plan: "team" },
    });
    provider.completeOrder("ord_ref_evt");
    expect(() => provider.createCloseOrderEvent("ord_ref_evt")).toThrowError(
      expect.objectContaining({ code: "conflict" }),
    );
    await provider.refund({
      orderId: "ord_ref_evt",
      refundId: "ref_evt_1",
      money: { amount: 400, currency: "USD" },
    });
    const refOkEvt = provider.createRefundEvent("ref_evt_1");
    expect(refOkEvt.type).toBe("refund.succeeded");
    expect(refOkEvt.amount).toBe(400);
    expect(refOkEvt.customerId).toBe("cus_2");
    expect(refOkEvt.metadata).toEqual({ plan: "team" });
    const refFailEvt = provider.createRefundEvent("ref_evt_1", "failed");
    expect(refFailEvt.type).toBe("refund.failed");
    expect(() => provider.createRefundEvent("ref_missing")).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );

    // Webhook rejects empty eventId, invalid JSON, unsupported event type, missing header
    await expect(
      provider.verifyAndParseWebhook({ headers: {}, rawBody: "{}" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    const emptyIdReq = await createMockWebhookRequest({
      event: JSON.stringify({ eventId: "   ", type: "payment.succeeded" }),
      secret: "whsec_ext",
      timestampSeconds: Math.floor(baseMs / 1000),
    });
    await expect(provider.verifyAndParseWebhook(emptyIdReq)).rejects.toMatchObject({
      code: "validation",
    });

    const badJsonReq = await createMockWebhookRequest({
      event: "{not-json",
      secret: "whsec_ext",
      timestampSeconds: Math.floor(baseMs / 1000),
    });
    await expect(provider.verifyAndParseWebhook(badJsonReq)).rejects.toMatchObject({
      code: "validation",
    });

    const unsupportedTypeReq = await createMockWebhookRequest({
      event: JSON.stringify({ eventId: "evt_u", type: "custom.unknown" }),
      secret: "whsec_ext",
      timestampSeconds: Math.floor(baseMs / 1000),
    });
    await expect(provider.verifyAndParseWebhook(unsupportedTypeReq)).rejects.toMatchObject({
      code: "unsupported",
    });

    // Validation & not_found edges on createCheckout / getOrder / getRefund / getSubscription / cancelSubscription / createPortalSession
    await expect(
      provider.createCheckout({
        orderId: "",
        money: { amount: 100, currency: "USD" },
        subject: "A",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      provider.createCheckout({ orderId: "o_no_subj", money: { amount: 100, currency: "USD" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      provider.createCheckout({
        orderId: "o_bad_exp",
        money: { amount: 100, currency: "USD" },
        subject: "A",
        expiresAt: "not-a-date",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(provider.getOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(provider.getOrder({ orderId: "missing" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(provider.getRefund({})).rejects.toMatchObject({ code: "validation" });
    await expect(provider.getRefund({ refundId: "missing" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(provider.getSubscription({ subscriptionId: "missing" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(provider.getSubscription({ subscriptionId: "   " })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(provider.cancelSubscription({ subscriptionId: "missing" })).rejects.toMatchObject({
      code: "not_found",
    });
    await expect(provider.cancelSubscription({ subscriptionId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(provider.createPortalSession({ customerId: " " })).rejects.toMatchObject({
      code: "validation",
    });

    // Invalid paymentType / interval validation
    await expect(
      provider.createCheckout({
        orderId: "ord_bad_pt",
        money: { amount: 100, currency: "USD" },
        subject: "Bad PT",
        paymentType: "recurring" as unknown as "one_time",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      provider.createCheckout({
        orderId: "ord_bad_iv",
        money: { amount: 100, currency: "USD" },
        subject: "Bad IV",
        paymentType: "subscription",
        interval: "quarter" as unknown as "month",
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("supports createSubscriptionEvent, interval-aware periods, closeOrder, jsapi/h5 modes, maxWebhookBodyBytes, and reset()", async () => {
    const baseMs = Date.parse("2026-12-01T00:00:00.000Z");
    const provider = new MockProvider({
      name: "mock_full",
      webhookSecret: "whsec_full",
      maxWebhookBodyBytes: 512,
      now: () => baseMs,
    });

    // Yearly subscription period & createSubscriptionEvent lifecycle
    const subSession = await provider.createCheckout({
      orderId: "ord_year_sub",
      money: { amount: 9900, currency: "USD" },
      subject: "Annual Pro",
      paymentType: "subscription",
      interval: "year",
      customerId: "cus_annual",
      metadata: { plan: "annual" },
    });
    const subOrder = await provider.getOrder({ orderId: subSession.orderId });
    const sub = await provider.getSubscription({ subscriptionId: subOrder.subscriptionId! });
    expect(sub.interval).toBe("year");
    expect(sub.currentPeriodEnd).toBe(new Date(baseMs + 365 * 86400 * 1000).toISOString());

    const activeEvt = provider.createSubscriptionEvent(sub.subscriptionId);
    expect(activeEvt.type).toBe("subscription.active");
    expect(activeEvt.cancelAtPeriodEnd).toBe(false);
    expect(activeEvt.metadata).toEqual({ plan: "annual" });

    await provider.cancelSubscription({
      subscriptionId: sub.subscriptionId,
      cancelAtPeriodEnd: true,
    });
    const updatedEvt = provider.createSubscriptionEvent(sub.subscriptionId);
    expect(updatedEvt.type).toBe("subscription.updated");
    expect(updatedEvt.cancelAtPeriodEnd).toBe(true);

    const canceledEvt = provider.createSubscriptionEvent(
      sub.subscriptionId,
      "subscription.canceled",
    );
    expect(canceledEvt.type).toBe("subscription.canceled");
    expect(canceledEvt.cancelAtPeriodEnd).toBe(false);
    expect((await provider.getSubscription({ subscriptionId: sub.subscriptionId })).status).toBe(
      "canceled",
    );

    const subWebhookReq = await provider.createSignedWebhookRequest(canceledEvt);
    const verifiedSubEvt = await provider.verifyAndParseWebhook(subWebhookReq);
    expect(verifiedSubEvt.type).toBe("subscription.canceled");
    expect(verifiedSubEvt.subscriptionId).toBe(sub.subscriptionId);

    expect(() => provider.createSubscriptionEvent("  ")).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => provider.createSubscriptionEvent("sub_missing")).toThrowError(
      expect.objectContaining({ code: "not_found" }),
    );

    // JSAPI / H5 / QRCode modes + closeOrder + duplicate order conflict + refund currency/status guards
    const jsapi = await provider.createCheckout({
      orderId: "ord_jsapi",
      money: { amount: 100, currency: "CNY" },
      subject: "Mini Program",
      mode: "jsapi",
    });
    expect(jsapi.clientParams?.prepayId).toBe(jsapi.providerOrderId);

    const h5 = await provider.createCheckout({
      orderId: "ord_h5",
      money: { amount: 200, currency: "CNY" },
      subject: "Mobile Web",
      mode: "h5",
    });
    expect(h5.checkoutUrl).toContain(h5.providerOrderId);

    await expect(
      provider.createCheckout({
        orderId: "ord_h5",
        money: { amount: 200, currency: "CNY" },
        subject: "Duplicate",
      }),
    ).rejects.toMatchObject({ code: "conflict" });

    const closed1 = await provider.closeOrder({ orderId: "ord_h5" });
    expect(closed1.closed).toBe(true);
    const closedAgain = await provider.closeOrder({ orderId: "ord_h5" });
    expect(closedAgain.closed).toBe(true);

    // Refund on pending/closed order rejects with conflict; currency mismatch rejects with validation
    await expect(
      provider.refund({
        orderId: "ord_jsapi",
        refundId: "ref_pending",
        money: { amount: 100, currency: "CNY" },
      }),
    ).rejects.toMatchObject({ code: "conflict" });
    provider.completeOrder("ord_jsapi");
    await expect(provider.closeOrder({ orderId: "ord_jsapi" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      provider.refund({
        orderId: "ord_jsapi",
        refundId: "ref_bad_cur",
        money: { amount: 100, currency: "USD" },
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Oversized webhook body rejected by MockProvider maxWebhookBodyBytes
    await expect(
      provider.verifyAndParseWebhook({ headers: {}, rawBody: "x".repeat(600) }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413 });

    // Custom PaymentErrorInit fault injection + reset()
    provider.failNext("getOrder", {
      code: "rate_limited",
      statusCode: 429,
      message: "Custom 429",
    });
    await expect(provider.getOrder({ orderId: "ord_jsapi" })).rejects.toMatchObject({
      code: "rate_limited",
      statusCode: 429,
      isWriteUnknown: false,
    });

    provider.reset();
    await expect(provider.getOrder({ orderId: "ord_jsapi" })).rejects.toMatchObject({
      code: "not_found",
    });

    // Constructor rejects empty name / webhookSecret and runtime invalid metadata
    expect(() => new MockProvider({ name: "   " })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => new MockProvider({ webhookSecret: "" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    await expect(
      provider.createCheckout({
        orderId: "ord_bad_meta",
        money: { amount: 100, currency: "USD" },
        subject: "Bad Meta",
        metadata: "not-object" as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Supports zero-downtime webhookSecret array rotation
    expect(() => new MockProvider({ webhookSecret: [] })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    const rotating = new MockProvider({
      webhookSecret: ["whsec_mock_current", "whsec_mock_previous"],
      now: () => baseMs,
    });
    await rotating.createCheckout({
      orderId: "ord_rot_mock",
      money: { amount: 500, currency: "USD" },
      subject: "Rotating",
    });
    const rotEvt = rotating.completeOrder("ord_rot_mock");
    const signedWithPrimary = await rotating.createSignedWebhookRequest(rotEvt);
    const signedWithPrevious = await rotating.createSignedWebhookRequest(rotEvt, {
      secret: "whsec_mock_previous",
    });
    const signedWithUntrusted = await rotating.createSignedWebhookRequest(rotEvt, {
      secret: "whsec_mock_untrusted",
    });
    expect((await rotating.verifyAndParseWebhook(signedWithPrimary)).orderId).toBe("ord_rot_mock");
    expect((await rotating.verifyAndParseWebhook(signedWithPrevious)).orderId).toBe("ord_rot_mock");
    await expect(rotating.verifyAndParseWebhook(signedWithUntrusted)).rejects.toMatchObject({
      code: "signature_invalid",
    });
  });

  it("populates deterministic requestId across all returned results without altering resource IDs and resets on reset()", async () => {
    const provider = new MockProvider();

    const session = await provider.createCheckout({
      orderId: "ord_req_1",
      money: { amount: 2500, currency: "USD" },
      subject: "Req ID Plan",
      paymentType: "subscription",
      interval: "month",
      customerId: "cus_req_1",
    });
    expect(session.providerOrderId).toBe("chk_mock_1");
    expect(session.requestId).toBe("req_mock_1");

    const order = await provider.getOrder({ orderId: "ord_req_1" });
    expect(order.requestId).toBe("req_mock_2");

    const sub = await provider.getSubscription({ subscriptionId: order.subscriptionId! });
    expect(sub.requestId).toBe("req_mock_3");

    const canceledSub = await provider.cancelSubscription({
      subscriptionId: order.subscriptionId!,
      cancelAtPeriodEnd: true,
    });
    expect(canceledSub.requestId).toBe("req_mock_4");

    const portal = await provider.createPortalSession({ customerId: "cus_req_1" });
    expect(portal.requestId).toBe("req_mock_5");

    provider.completeOrder("ord_req_1");
    const refund = await provider.refund({
      orderId: "ord_req_1",
      refundId: "ref_req_1",
      money: { amount: 1000, currency: "USD" },
    });
    expect(refund.requestId).toBe("req_mock_6");

    const replayedRefund = await provider.refund({
      orderId: "ord_req_1",
      refundId: "ref_req_1",
      money: { amount: 1000, currency: "USD" },
    });
    expect(replayedRefund.requestId).toBe("req_mock_7");

    const fetchedRefund = await provider.getRefund({ refundId: "ref_req_1" });
    expect(fetchedRefund.requestId).toBe("req_mock_8");

    await provider.createCheckout({
      orderId: "ord_req_2",
      money: { amount: 500, currency: "USD" },
      subject: "Closeable",
    });
    const closed = await provider.closeOrder({ orderId: "ord_req_2" });
    expect(closed.requestId).toBe("req_mock_10");
    const closedAgain = await provider.closeOrder({ orderId: "ord_req_2" });
    expect(closedAgain.requestId).toBe("req_mock_11");

    provider.reset();
    const afterReset = await provider.createCheckout({
      orderId: "ord_req_after",
      money: { amount: 500, currency: "USD" },
      subject: "Reset Check",
    });
    expect(afterReset.providerOrderId).toBe("chk_mock_1");
    expect(afterReset.requestId).toBe("req_mock_1");
  });

  it("validates quantity, idempotencyKey, and providerOptions consistently with real providers", async () => {
    const generic = new MockProvider();

    // Invalid quantity rejected
    await expect(
      generic.createCheckout({
        orderId: "ord_qty_0",
        money: { amount: 100, currency: "USD" },
        subject: "Zero Qty",
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.createCheckout({
        orderId: "ord_qty_float",
        money: { amount: 100, currency: "USD" },
        subject: "Float Qty",
        quantity: 1.5,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });

    // Invalid idempotencyKey rejected on createCheckout, closeOrder, refund, cancelSubscription, createPortalSession
    const tooLongKey = "k".repeat(256);
    await expect(
      generic.createCheckout({
        orderId: "ord_idem_bad",
        money: { amount: 100, currency: "USD" },
        subject: "Bad Idem",
        idempotencyKey: "   ",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.createCheckout({
        orderId: "ord_idem_long",
        money: { amount: 100, currency: "USD" },
        subject: "Long Idem",
        idempotencyKey: tooLongKey,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });

    await generic.createCheckout({
      orderId: "ord_idem_ok",
      money: { amount: 500, currency: "USD" },
      subject: "Good Order",
      paymentType: "subscription",
      quantity: 2,
      idempotencyKey: "idem_checkout_1",
      providerOptions: { stripe: { allowPromotionCodes: true } },
    });
    const subOrder = await generic.getOrder({ orderId: "ord_idem_ok" });

    await expect(
      generic.closeOrder({ orderId: "ord_idem_ok", idempotencyKey: "" }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.refund({
        orderId: "ord_idem_ok",
        refundId: "ref_idem_1",
        money: { amount: 100, currency: "USD" },
        idempotencyKey: tooLongKey,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.cancelSubscription({
        subscriptionId: subOrder.subscriptionId!,
        idempotencyKey: "  ",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.createPortalSession({
        customerId: "cus_1",
        idempotencyKey: tooLongKey,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });

    // Generic mock providerOptions validation: non-object, unknown key, non-object value
    await expect(
      generic.createCheckout({
        orderId: "ord_po_bad1",
        money: { amount: 100, currency: "USD" },
        subject: "Bad PO",
        providerOptions: "stripe" as unknown as Record<string, never>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.createCheckout({
        orderId: "ord_po_bad2",
        money: { amount: 100, currency: "USD" },
        subject: "Bad PO Key",
        providerOptions: { paypal: {} } as unknown as Record<string, never>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });
    await expect(
      generic.createCheckout({
        orderId: "ord_po_bad3",
        money: { amount: 100, currency: "USD" },
        subject: "Bad PO Value",
        providerOptions: { stripe: [] as unknown as Record<string, never> },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "mock" });

    // Provider-named mock rejects options targeting another provider
    const stripeMock = new MockProvider({ name: "stripe" });
    await expect(
      stripeMock.createCheckout({
        orderId: "ord_stripe_po_ok",
        money: { amount: 100, currency: "USD" },
        subject: "Stripe PO OK",
        providerOptions: { stripe: { locale: "en" } },
      }),
    ).resolves.toMatchObject({ provider: "stripe", orderId: "ord_stripe_po_ok" });

    await expect(
      stripeMock.createCheckout({
        orderId: "ord_stripe_po_other",
        money: { amount: 100, currency: "USD" },
        subject: "Wrong Provider PO",
        providerOptions: { alipay: { target: "page" } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
  });

  it("supports createRiskEvent for dispute.created, dispute.closed, fraud.warning, and signed webhook round-trip", async () => {
    const baseMs = Date.parse("2026-12-20T10:00:00.000Z");
    const provider = new MockProvider({
      webhookSecret: "whsec_risk_test",
      now: () => baseMs,
    });

    await provider.createCheckout({
      orderId: "ord_risk_1",
      money: { amount: 4200, currency: "USD" },
      subject: "Risk Order",
      customerId: "cus_risk_1",
      metadata: { source: "web" },
    });
    provider.completeOrder("ord_risk_1");

    const disputeCreated = provider.createRiskEvent("ord_risk_1", "dispute.created");
    expect(disputeCreated.type).toBe("dispute.created");
    expect(disputeCreated.orderId).toBe("ord_risk_1");
    expect(disputeCreated.customerId).toBe("cus_risk_1");
    expect(disputeCreated.amount).toBe(4200);
    expect(disputeCreated.currency).toBe("USD");
    expect(disputeCreated.metadata).toEqual({ source: "web" });

    const disputeClosed = provider.createRiskEvent("ord_risk_1", "dispute.closed");
    expect(disputeClosed.type).toBe("dispute.closed");
    expect(disputeClosed.amount).toBe(4200);
    expect(disputeClosed.currency).toBe("USD");

    const fraudWarning = provider.createRiskEvent("ord_risk_1", "fraud.warning");
    expect(fraudWarning.type).toBe("fraud.warning");
    expect(fraudWarning.orderId).toBe("ord_risk_1");
    expect(fraudWarning.amount).toBeUndefined();
    expect(fraudWarning.currency).toBeUndefined();

    // Signed webhook round-trip
    const disputeReq = await provider.createSignedWebhookRequest(disputeCreated);
    const verifiedDispute = await provider.verifyAndParseWebhook(disputeReq);
    expect(verifiedDispute.type).toBe("dispute.created");
    expect(verifiedDispute.orderId).toBe("ord_risk_1");
    expect(verifiedDispute.amount).toBe(4200);

    const fraudReq = await provider.createSignedWebhookRequest(fraudWarning);
    const verifiedFraud = await provider.verifyAndParseWebhook(fraudReq);
    expect(verifiedFraud.type).toBe("fraud.warning");
    expect(verifiedFraud.amount).toBeUndefined();

    // Invalid risk event type & missing order rejected
    expect(() =>
      provider.createRiskEvent("ord_risk_1", "payment.succeeded" as unknown as "dispute.created"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "mock" }));
    expect(() => provider.createRiskEvent("ord_missing", "dispute.created")).toThrowError(
      expect.objectContaining({ code: "not_found", provider: "mock" }),
    );
  });

  it("supports checkoutBaseUrl, getCheckoutRecord, listOrders, and failOrder overrides", async () => {
    const baseMs = Date.parse("2026-12-24T12:00:00.000Z");
    const provider = new MockProvider({
      checkoutBaseUrl: "http://localhost:3000/api/dev/paykeel/",
      now: () => baseMs,
    });

    const redirectSession = await provider.createCheckout({
      orderId: "ord/special 1",
      money: { amount: 1999, currency: "USD" },
      subject: "Starter Plan",
      mode: "redirect",
      quantity: 3,
      productId: "prod_starter",
      successUrl: "https://app.test/success",
      cancelUrl: "https://app.test/cancel",
      notifyUrl: "https://app.test/webhooks/mock",
    });
    expect(redirectSession.checkoutUrl).toBe(
      "http://localhost:3000/api/dev/paykeel/checkout/ord%2Fspecial%201",
    );

    const qrSession = await provider.createCheckout({
      orderId: "ord_qr_local",
      money: { amount: 800, currency: "CNY" },
      subject: "QR Item",
      mode: "qrcode",
    });
    expect(qrSession.qrCodeUrl).toBe("http://localhost:3000/api/dev/paykeel/checkout/ord_qr_local");

    const record = provider.getCheckoutRecord("ord/special 1");
    expect(record).toEqual({
      orderId: "ord/special 1",
      subject: "Starter Plan",
      paymentType: "one_time",
      mode: "redirect",
      quantity: 3,
      productId: "prod_starter",
      successUrl: "https://app.test/success",
      cancelUrl: "https://app.test/cancel",
      notifyUrl: "https://app.test/webhooks/mock",
      createdAt: new Date(baseMs).toISOString(),
    });
    expect(provider.getCheckoutRecord("   ")).toBeUndefined();
    expect(provider.getCheckoutRecord("missing")).toBeUndefined();

    const orders = provider.listOrders();
    expect(orders).toHaveLength(2);
    expect(orders.map((o) => o.orderId)).toEqual(["ord/special 1", "ord_qr_local"]);

    const failEvt = provider.failOrder("ord_qr_local", {
      eventId: "evt_custom_fail_1",
      raw: { reason: "insufficient_funds" },
    });
    expect(failEvt.type).toBe("payment.failed");
    expect(failEvt.eventId).toBe("evt_custom_fail_1");
    expect(failEvt.raw).toEqual({ reason: "insufficient_funds" });

    provider.reset();
    expect(provider.getCheckoutRecord("ord/special 1")).toBeUndefined();
    expect(provider.listOrders()).toEqual([]);

    // Root-relative checkoutBaseUrl & invalid values
    const relProvider = new MockProvider({ checkoutBaseUrl: "/api/dev/paykeel/" });
    const h5Session = await relProvider.createCheckout({
      orderId: "ord_rel_1",
      money: { amount: 500, currency: "USD" },
      subject: "Relative H5",
      mode: "h5",
    });
    expect(h5Session.checkoutUrl).toBe("/api/dev/paykeel/checkout/ord_rel_1");

    expect(() => new MockProvider({ checkoutBaseUrl: "   " })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => new MockProvider({ checkoutBaseUrl: "javascript:alert(1)" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => new MockProvider({ checkoutBaseUrl: "//evil.test/checkout" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
  });

  it("supports resumeSubscription and updateSubscription with validation, conflict, capability, and fault injection", async () => {
    const provider = new MockProvider();
    await provider.createCheckout({
      orderId: "ord_sub_mgmt",
      money: { amount: 2900, currency: "USD" },
      subject: "Pro Monthly",
      paymentType: "subscription",
      productId: "price_pro_monthly",
      interval: "month",
      metadata: { team: "alpha" },
    });

    const order = await provider.getOrder({ orderId: "ord_sub_mgmt" });
    const subId = order.subscriptionId!;

    // Schedule cancel at period end, then resume
    const scheduled = await provider.cancelSubscription({
      subscriptionId: subId,
      cancelAtPeriodEnd: true,
    });
    expect(scheduled.cancelAtPeriodEnd).toBe(true);

    const resumed = await provider.resumeSubscription({
      subscriptionId: subId,
      idempotencyKey: "idem_resume_1",
    });
    expect(resumed.status).toBe("active");
    expect(resumed.cancelAtPeriodEnd).toBe(false);
    expect(resumed.requestId).toBeDefined();

    // Update subscription productId, quantity, prorationBehavior, metadata
    const updated = await provider.updateSubscription({
      subscriptionId: subId,
      productId: "price_team_monthly",
      quantity: 5,
      prorationBehavior: "always_invoice",
      metadata: { seatTier: "business" },
      idempotencyKey: "idem_update_1",
    });
    expect(updated.productId).toBe("price_team_monthly");
    expect(updated.metadata).toEqual({ team: "alpha", seatTier: "business" });
    expect(updated.raw).toMatchObject({
      quantity: 5,
      prorationBehavior: "always_invoice",
    });
    expect(updated.requestId).toBeDefined();

    // Fault injection marks network_error as isWriteUnknown: true for write methods
    provider.failNext("resumeSubscription", "network_error");
    await expect(provider.resumeSubscription({ subscriptionId: subId })).rejects.toMatchObject({
      code: "network_error",
      isWriteUnknown: true,
    });

    provider.failNext("updateSubscription", "network_error");
    await expect(
      provider.updateSubscription({ subscriptionId: subId, quantity: 6 }),
    ).rejects.toMatchObject({
      code: "network_error",
      isWriteUnknown: true,
    });

    // Validation & not_found edges
    await expect(provider.resumeSubscription({ subscriptionId: "  " })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      provider.resumeSubscription({ subscriptionId: "sub_missing" }),
    ).rejects.toMatchObject({ code: "not_found" });
    await expect(provider.updateSubscription({ subscriptionId: subId })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      provider.updateSubscription({ subscriptionId: subId, productId: "   " }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      provider.updateSubscription({
        subscriptionId: subId,
        quantity: 2,
        prorationBehavior: "invalid_mode" as unknown as "none",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      provider.updateSubscription({ subscriptionId: "sub_missing", quantity: 2 }),
    ).rejects.toMatchObject({ code: "not_found" });

    // Terminal canceled subscription rejects both resumeSubscription and updateSubscription with conflict
    await provider.cancelSubscription({ subscriptionId: subId, cancelAtPeriodEnd: false });
    await expect(provider.resumeSubscription({ subscriptionId: subId })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(
      provider.updateSubscription({ subscriptionId: subId, quantity: 2 }),
    ).rejects.toMatchObject({ code: "conflict" });

    // Capability gating when subscription capability is disabled
    const noSub = new MockProvider({ capabilities: { subscription: false } });
    await expect(noSub.resumeSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(
      noSub.updateSubscription({ subscriptionId: "sub_1", quantity: 2 }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });
});
