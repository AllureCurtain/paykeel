import { bytesToHex, hmacSha256Sign } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import { CREEM_CAPABILITIES, createCreemProvider } from "../src/index.js";

const TEST_KEY = "creem_test_key_123";
const LIVE_KEY = "creem_live_key_123";
const WEBHOOK_SECRET = "creem_whsec_test_paykeel";
const LOCAL_BASE = "http://localhost:8787";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("@paykeel/provider-creem", () => {
  it("freezes capabilities, enforces bidirectional key/mode checks, and gates unsupported methods", async () => {
    expect(Object.isFrozen(CREEM_CAPABILITIES)).toBe(true);
    expect(CREEM_CAPABILITIES.closeOrder).toBe(false);
    expect(CREEM_CAPABILITIES.refund).toBe(false);

    expect(() =>
      createCreemProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        mode: "live",
      }),
    ).toThrowError(/conflicts with configured mode/);

    expect(() =>
      createCreemProvider({
        apiKey: LIVE_KEY,
        webhookSecret: WEBHOOK_SECRET,
        mode: "test",
      }),
    ).toThrowError(/conflicts with configured mode/);

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });

    await expect(creem.closeOrder({ providerOrderId: "chk_1" })).rejects.toMatchObject({
      code: "unsupported",
    });

    await expect(
      creem.refund({
        refundId: "ref_1",
        providerOrderId: "tx_1",
        money: { amount: 1000, currency: "USD" },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("creates checkout session against test API base and validates productId", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toContain("/v1/checkouts");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("x-api-key")).toBe(TEST_KEY);
      expect(headers.get("Idempotency-Key")).toBeNull();

      const body = JSON.parse(String(init?.body));
      expect(body.product_id).toBe("prod_pro_monthly");
      expect(body.request_id).toBe("ord_creem_1");
      expect(body.metadata.order_id).toBe("ord_creem_1");

      return jsonResponse({
        id: "chk_test_1",
        mode: "test",
        checkout_url: `${LOCAL_BASE}/creem/chk_test_1`,
      });
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const session = await creem.createCheckout({
      orderId: "ord_creem_1",
      productId: "prod_pro_monthly",
      money: { amount: 1900, currency: "USD" },
      subject: "Pro Monthly",
      customerEmail: "buyer@localhost",
      successUrl: `${LOCAL_BASE}/success`,
    });

    expect(session.provider).toBe("creem");
    expect(session.providerOrderId).toBe("chk_test_1");
    expect(session.checkoutUrl).toBe(`${LOCAL_BASE}/creem/chk_test_1`);
  });

  it("queries orders, handles scheduled subscription cancellation, and creates portal link", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/v1/checkouts?checkout_id=chk_test_1")) {
        return jsonResponse({
          id: "chk_test_1",
          mode: "sandbox",
          status: "completed",
          request_id: "ord_1",
          customer: "cust_1",
          order: { amount: 1900, currency: "usd" },
          metadata: { order_id: "ord_1" },
        });
      }
      if (url.includes("/v1/subscriptions/sub_1/cancel")) {
        const body = JSON.parse(String(init?.body));
        expect(body.mode).toBe("scheduled");
        return jsonResponse({
          id: "sub_1",
          mode: "test",
          status: "scheduled_cancel",
          customer: "cust_1",
          product: { id: "prod_1", billing_period: "every-month" },
          metadata: { order_id: "ord_1" },
        });
      }
      if (url.endsWith("/v1/customers/billing")) {
        return jsonResponse({ customer_portal_link: `${LOCAL_BASE}/creem/portal` });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const order = await creem.getOrder({ providerOrderId: "chk_test_1" });
    expect(order.status).toBe("succeeded");
    expect(order.money).toEqual({ amount: 1900, currency: "USD" });

    const sub = await creem.cancelSubscription({
      subscriptionId: "sub_1",
      cancelAtPeriodEnd: true,
    });
    expect(sub.status).toBe("active");
    expect(sub.cancelAtPeriodEnd).toBe(true);
    expect(sub.interval).toBe("month");

    const portal = await creem.createPortalSession({
      customerId: "cust_1",
      returnUrl: `${LOCAL_BASE}/billing`,
    });
    expect(portal.url).toBe(`${LOCAL_BASE}/creem/portal`);
  });

  it("verifies creem-signature over raw bytes, accepts mode='prod' in live mode, and maps subscription lifecycle events", async () => {
    const creemTest = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });

    const payload = JSON.stringify({
      id: "evt_creem_1",
      eventType: "checkout.completed",
      created_at: 1_750_000_000_000,
      object: {
        id: "chk_1",
        mode: "test",
        request_id: "ord_42",
        customer: "cust_42",
        order: { id: "order_9", amount: 2900, currency: "usd", transaction: "tx_42" },
        metadata: { order_id: "ord_42" },
      },
    });

    const sigHex = bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, payload));
    const event = await creemTest.verifyAndParseWebhook({
      headers: { "creem-signature": `sha256=${sigHex}` },
      rawBody: payload,
    });

    expect(event.eventId).toBe("evt_creem_1");
    expect(event.type).toBe("payment.succeeded");
    expect(event.orderId).toBe("ord_42");
    expect(event.providerOrderId).toBe("tx_42");
    expect(event.amount).toBe(2900);
    expect(event.currency).toBe("USD");

    // Live provider MUST accept Creem's official object.mode === "prod"
    const creemLive = createCreemProvider({
      apiKey: LIVE_KEY,
      webhookSecret: WEBHOOK_SECRET,
      mode: "live",
    });
    const prodPayload = JSON.stringify({
      id: "evt_prod_trial",
      eventType: "subscription.trialing",
      created_at: 1_750_000_000_000,
      object: {
        id: "sub_prod_1",
        mode: "prod",
        status: "trialing",
        customer: "cust_prod_1",
        metadata: { orderId: "ord_prod_1" },
      },
    });
    const prodSig = bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, prodPayload));
    const prodEvent = await creemLive.verifyAndParseWebhook({
      headers: { "creem-signature": prodSig },
      rawBody: prodPayload,
    });
    expect(prodEvent.type).toBe("subscription.active");
    expect(prodEvent.subscriptionId).toBe("sub_prod_1");
    expect(prodEvent.orderId).toBe("ord_prod_1");

    // Test provider MUST reject prod webhooks
    await expect(
      creemTest.verifyAndParseWebhook({
        headers: { "creem-signature": prodSig },
        rawBody: prodPayload,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      creemTest.verifyAndParseWebhook({
        headers: { "creem-signature": "00".repeat(32) },
        rawBody: payload,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
  });

  it("supports catalog checkout without money/subject, optional portal returnUrl, getRefund unsupported, getSubscription, immediate cancel, and webhook lifecycle/errors", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/checkouts") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.product_id).toBe("prod_starter");
        return jsonResponse({ id: "chk_cat_1", mode: "test", checkout_url: `${LOCAL_BASE}/c/1` });
      }
      if (url.endsWith("/v1/customers/billing")) {
        return jsonResponse({ customer_portal_link: `${LOCAL_BASE}/portal/1` });
      }
      if (url.includes("/v1/subscriptions?subscription_id=sub_42")) {
        return jsonResponse({
          id: "sub_42",
          mode: "test",
          status: "active",
          customer: "cust_42",
          product: { id: "prod_starter", billing_period: "every-year" },
          metadata: { order_id: "ord_42" },
        });
      }
      if (url.endsWith("/v1/subscriptions/sub_42/cancel")) {
        const body = JSON.parse(String(init?.body));
        expect(body.mode).toBe("immediate");
        return jsonResponse({
          id: "sub_42",
          mode: "test",
          status: "canceled",
          customer: "cust_42",
          metadata: {},
        });
      }
      if (url.includes("/v1/checkouts?checkout_id=chk_missing")) {
        return jsonResponse(
          { status: 404, error: "Bad Request", message: ["Checkout not found"] },
          404,
        );
      }
      if (url.includes("/v1/checkouts?checkout_id=chk_expanded")) {
        return jsonResponse({
          id: "chk_expanded",
          mode: "test",
          status: "pending",
          units: 2,
          product: { id: "prod_1", price: 1500, currency: "eur" },
        });
      }
      if (url.includes("/v1/subscriptions?subscription_id=sub_quarterly")) {
        return jsonResponse({
          id: "sub_quarterly",
          mode: "test",
          status: "active",
          product: {
            id: "prod_q",
            billing_period: "every-three-months",
            recurring_interval: "month",
            recurring_interval_count: 3,
          },
        });
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const session = await creem.createCheckout({
      orderId: "ord_cat_creem",
      productId: "prod_starter",
    });
    expect(session.providerOrderId).toBe("chk_cat_1");

    const portal = await creem.createPortalSession({ customerId: "cust_42" });
    expect(portal.url).toBe(`${LOCAL_BASE}/portal/1`);

    await expect(creem.getRefund({ refundId: "ref_1" })).rejects.toMatchObject({
      code: "unsupported",
    });

    const sub = await creem.getSubscription({ subscriptionId: "sub_42" });
    expect(sub.status).toBe("active");
    expect(sub.interval).toBe("year");

    const canceled = await creem.cancelSubscription({
      subscriptionId: "sub_42",
      cancelAtPeriodEnd: false,
    });
    expect(canceled.status).toBe("canceled");
    expect(canceled.cancelAtPeriodEnd).toBe(false);

    await expect(creem.getOrder({ providerOrderId: "chk_missing" })).rejects.toMatchObject({
      code: "not_found",
      statusCode: 404,
      message: "Checkout not found",
    });

    const expanded = await creem.getOrder({ providerOrderId: "chk_expanded" });
    expect(expanded.status).toBe("pending");
    expect(expanded.money).toEqual({ amount: 3000, currency: "EUR" });

    const quarterly = await creem.getSubscription({ subscriptionId: "sub_quarterly" });
    expect(quarterly.interval).toBe("month");
    expect(quarterly.intervalCount).toBe(3);

    // Write network drop flags isWriteUnknown = true
    const failingCreem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: async () => {
        throw new TypeError("connection reset");
      },
    });
    await expect(
      failingCreem.createCheckout({ orderId: "ord_drop", productId: "prod_starter" }),
    ).rejects.toMatchObject({ code: "network_error", isWriteUnknown: true });

    // Webhook refund.created statuses & subscription lifecycle
    async function send(eventType: string, object: Record<string, unknown>) {
      const rawBody = JSON.stringify({
        id: `evt_${eventType}_${String(object.status ?? "ok")}`,
        eventType,
        created_at: 1_750_000_000_000,
        object: { mode: "test", ...object },
      });
      const sig = bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, rawBody));
      return creem.verifyAndParseWebhook({ headers: { "creem-signature": sig }, rawBody });
    }

    const refOk = await send("refund.created", {
      id: "ref_c_1",
      status: "succeeded",
      refund_amount: 1500,
      refund_currency: "usd",
      transaction_id: "tx_1",
    });
    expect(refOk.type).toBe("refund.succeeded");
    expect(refOk.amount).toBe(1500);

    const refFail = await send("refund.created", {
      id: "ref_c_2",
      status: "failed",
      refund_amount: 500,
      refund_currency: "usd",
    });
    expect(refFail.type).toBe("refund.failed");

    await expect(
      send("refund.created", { id: "ref_c_3", status: "pending" }),
    ).rejects.toMatchObject({ code: "unsupported" });

    const subPaid = await send("subscription.paid", {
      id: "sub_42",
      status: "active",
      last_transaction: { id: "tx_sub_1", amount_paid: 1900, currency: "usd" },
      metadata: { order_id: "ord_42" },
    });
    expect(subPaid.type).toBe("payment.succeeded");
    expect(subPaid.amount).toBe(1900);

    const subScheduled = await send("subscription.scheduled_cancel", {
      id: "sub_42",
      status: "scheduled_cancel",
      canceled_at: "2026-12-17T00:00:00Z",
    });
    expect(subScheduled.type).toBe("subscription.updated");
    expect(subScheduled.cancelAtPeriodEnd).toBe(true);
    expect(subScheduled.providerOrderId).toBeUndefined();

    const subCanceled = await send("subscription.canceled", {
      id: "sub_42",
      status: "canceled",
    });
    expect(subCanceled.type).toBe("subscription.canceled");
    expect(subCanceled.cancelAtPeriodEnd).toBe(false);
    expect(subCanceled.providerOrderId).toBeUndefined();
  });

  it("queries Creem transactions directly when providerOrderId starts with tran_", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/transactions?transaction_id=tran_paid_1")) {
        return jsonResponse({
          id: "tran_paid_1",
          object: "transaction",
          amount: 500,
          amount_paid: 500,
          currency: "USD",
          status: "paid",
          refunded_amount: null,
          order: "ord_creem_99",
          subscription: "sub_creem_99",
          customer: "cust_creem_99",
          created_at: 1_750_000_000_000,
          mode: "test",
        });
      }
      if (url.includes("/v1/transactions?transaction_id=tran_partial_1")) {
        return jsonResponse({
          id: "tran_partial_1",
          object: "transaction",
          amount: 500,
          amount_paid: 500,
          currency: "USD",
          status: "partialRefund",
          refunded_amount: 200,
          order: "ord_creem_100",
          customer: "cust_creem_99",
          created_at: 1_750_000_000_000,
          mode: "test",
        });
      }
      if (url.includes("/v1/transactions?transaction_id=tran_full_1")) {
        return jsonResponse({
          id: "tran_full_1",
          object: "transaction",
          amount: 500,
          amount_paid: 500,
          currency: "USD",
          status: "refunded",
          refunded_amount: null,
          order: "ord_creem_101",
          customer: "cust_creem_99",
          created_at: 1_750_000_000_000,
          mode: "test",
        });
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const paid = await creem.getOrder({ providerOrderId: "tran_paid_1" });
    expect(paid.status).toBe("succeeded");
    expect(paid.providerOrderId).toBe("tran_paid_1");
    expect(paid.orderId).toBe("ord_creem_99");
    expect(paid.subscriptionId).toBe("sub_creem_99");
    expect(paid.refundedAmount).toBe(0);
    expect(paid.paidAt).toBe(new Date(1_750_000_000_000).toISOString());

    const partial = await creem.getOrder({ providerOrderId: "tran_partial_1" });
    expect(partial.status).toBe("partially_refunded");
    expect(partial.refundedAmount).toBe(200);

    const full = await creem.getOrder({ providerOrderId: "tran_full_1" });
    expect(full.status).toBe("refunded");
    expect(full.refundedAmount).toBe(500);
  });

  it("ignores recurring checkout.completed to prevent subscription double-crediting, falls back providerOrderId to checkout id, and maps malformed hex signatures to signature_invalid", async () => {
    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
    });

    async function send(eventType: string, object: Record<string, unknown>) {
      const rawBody = JSON.stringify({
        id: `evt_${eventType}_1`,
        eventType,
        created_at: 1_750_000_000_000,
        object: { mode: "test", ...object },
      });
      const sig = bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, rawBody));
      return creem.verifyAndParseWebhook({ headers: { "creem-signature": sig }, rawBody });
    }

    // Recurring subscription checkout.completed is ignored (subscription.paid drives payment.succeeded)
    await expect(
      send("checkout.completed", {
        id: "ch_sub_1",
        request_id: "ord_sub_1",
        subscription: { id: "sub_1", status: "active" },
        order: { id: "ord_creem_1", type: "recurring", amount: 500, currency: "USD" },
        product: { id: "prod_sub", billing_type: "recurring" },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // One-time checkout.completed without order.transaction falls back to ch_ (queryable), not ord_
    const oneTimeNoTx = await send("checkout.completed", {
      id: "ch_onetime_1",
      request_id: "ord_onetime_1",
      order: { id: "ord_internal_99", type: "onetime", amount: 900, currency: "USD" },
      product: { id: "prod_one", billing_type: "onetime" },
    });
    expect(oneTimeNoTx.type).toBe("payment.succeeded");
    expect(oneTimeNoTx.providerOrderId).toBe("ch_onetime_1");

    // Malformed non-hex creem-signature MUST throw signature_invalid (not validation)
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": "not-valid-hex!!!" },
        rawBody: "{}",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "creem" });
  });

  it("merges tx + object metadata, checks top-level webhook mode, and validates config & input edges", async () => {
    expect(() => createCreemProvider({ apiKey: "", webhookSecret: WEBHOOK_SECRET })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => createCreemProvider({ apiKey: TEST_KEY, webhookSecret: "" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createCreemProvider({ apiKey: TEST_KEY, webhookSecret: WEBHOOK_SECRET, timeoutMs: -1 }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/checkouts")) {
        const sent = JSON.parse(String(init?.body)) as Record<string, unknown>;
        // Whitespace-only optional fields should be omitted cleanly
        expect(sent.success_url).toBeUndefined();
        expect(sent.customer).toBeUndefined();
        return jsonResponse({ id: "ch_no_url", mode: "test" });
      }
      if (url.includes("/v1/transactions?transaction_id=tran_failed_1")) {
        return jsonResponse({
          id: "tran_failed_1",
          status: "failed",
          amount: 1000,
          currency: "USD",
          mode: "test",
        });
      }
      if (url.includes("/v1/transactions?transaction_id=tran_void_1")) {
        return jsonResponse({
          id: "tran_void_1",
          status: "void",
          amount: 1000,
          currency: "USD",
          mode: "test",
        });
      }
      if (url.includes("/v1/customers/billing")) {
        return jsonResponse({ mode: "test" });
      }
      if (url.includes("/v1/subscriptions?subscription_id=sub_html")) {
        return new Response("<html>502</html>", { status: 502 });
      }
      if (url.includes("/v1/subscriptions?subscription_id=sub_paused")) {
        return jsonResponse({
          id: "sub_paused",
          status: "paused",
          mode: "test",
          product: { id: "prod_1", billing_period: "every-six-months" },
        });
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
    });

    // Missing checkout_url -> provider_error
    await expect(
      creem.createCheckout({
        orderId: "ord_trim",
        productId: "prod_1",
        successUrl: "   ",
        customerId: "   ",
        customerEmail: "   ",
      }),
    ).rejects.toMatchObject({ code: "provider_error" });

    // Validation errors on empty inputs
    await expect(creem.createCheckout({ orderId: " ", productId: "p1" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(creem.createCheckout({ orderId: "o1" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(creem.getOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(creem.getSubscription({ subscriptionId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(creem.cancelSubscription({ subscriptionId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(creem.createPortalSession({ customerId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(creem.createPortalSession({ customerId: "cus_1" })).rejects.toMatchObject({
      code: "provider_error",
    });
    await expect(creem.getSubscription({ subscriptionId: "sub_html" })).rejects.toMatchObject({
      code: "provider_error",
      statusCode: 502,
    });

    const failedTx = await creem.getOrder({ providerOrderId: "tran_failed_1" });
    expect(failedTx.status).toBe("failed");
    const voidTx = await creem.getOrder({ providerOrderId: "tran_void_1" });
    expect(voidTx.status).toBe("closed");

    const pausedSub = await creem.getSubscription({ subscriptionId: "sub_paused" });
    expect(pausedSub.status).toBe("paused");
    expect(pausedSub.interval).toBe("month");
    expect(pausedSub.intervalCount).toBe(6);

    // Webhook: top-level mode mismatch, metadata merge, missing signature, bad JSON, missing fields, unknown eventType
    async function sign(rawBody: string) {
      return bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, rawBody));
    }

    const topLevelProdMismatch = JSON.stringify({
      id: "evt_prod_mismatch",
      eventType: "checkout.completed",
      mode: "prod",
      object: { id: "ch_1" },
    });
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(topLevelProdMismatch) },
        rawBody: topLevelProdMismatch,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const mergedRefundBody = JSON.stringify({
      id: "evt_ref_merge",
      eventType: "refund.created",
      created_at: 1_750_000_000_000,
      object: {
        id: "ref_1",
        mode: "test",
        status: "succeeded",
        refund_amount: 300,
        refund_currency: "usd",
        metadata: { reason: "customer" },
        transaction: {
          id: "tran_1",
          metadata: { order_id: "ord_from_tx", plan: "pro" },
        },
      },
    });
    const mergedRefundEvt = await creem.verifyAndParseWebhook({
      headers: { "creem-signature": await sign(mergedRefundBody) },
      rawBody: mergedRefundBody,
    });
    expect(mergedRefundEvt.type).toBe("refund.succeeded");
    expect(mergedRefundEvt.orderId).toBe("ord_from_tx");
    expect(mergedRefundEvt.metadata).toEqual({
      order_id: "ord_from_tx",
      plan: "pro",
      reason: "customer",
    });

    await expect(creem.verifyAndParseWebhook({ headers: {}, rawBody: "{}" })).rejects.toMatchObject(
      { code: "signature_invalid" },
    );

    const invalidJson = "{broken";
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(invalidJson) },
        rawBody: invalidJson,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const arrayJson = "[]";
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(arrayJson) },
        rawBody: arrayJson,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const missingFields = JSON.stringify({ id: "evt_only_id" });
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(missingFields) },
        rawBody: missingFields,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const unknownEvt = JSON.stringify({
      id: "evt_unknown",
      eventType: "unknown.event",
      object: { id: "dp_1", mode: "test" },
    });
    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(unknownEvt) },
        rawBody: unknownEvt,
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("validates mode/enums/maxWebhookBodyBytes, requires checkout id, preserves tran_ metadata orderId, merges nested webhook metadata, and uses now() fallback", async () => {
    expect(() =>
      createCreemProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        mode: "sandbox" as unknown as "test",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createCreemProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        maxWebhookBodyBytes: -5,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/checkouts")) {
        return jsonResponse({ checkout_url: "https://creem.io/checkout/missing-id", mode: "test" });
      }
      if (url.includes("/v1/transactions?transaction_id=tran_meta_1")) {
        return jsonResponse({
          id: "tran_meta_1",
          status: "paid",
          amount: 1990,
          currency: "usd",
          order: "ord_creem_internal",
          metadata: { order_id: "ord_merchant_authoritative" },
          mode: "test",
        });
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => fixedNow,
    });

    // Invalid paymentType / interval
    await expect(
      creem.createCheckout({
        orderId: "ord_bad_pt",
        productId: "prod_1",
        paymentType: "prepaid" as unknown as "one_time",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    await expect(
      creem.createCheckout({
        orderId: "ord_bad_int",
        productId: "prod_1",
        paymentType: "subscription",
        interval: "quarter" as unknown as "month",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    // Missing upstream checkout data.id -> provider_error
    await expect(
      creem.createCheckout({ orderId: "ord_no_id", productId: "prod_1" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });

    // getOrder("tran_...") prefers upstream metadata.order_id over caller orderId fallback
    const txOrder = await creem.getOrder({
      providerOrderId: "tran_meta_1",
      orderId: "ord_caller_guess",
    });
    expect(txOrder.orderId).toBe("ord_merchant_authoritative");
    expect(txOrder.status).toBe("succeeded");

    // Webhook: nested checkout/order/last_transaction metadata + request_id + now() fallback + currency omitted without amount
    async function sign(rawBody: string) {
      return bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, rawBody));
    }

    const subPaidBody = JSON.stringify({
      id: "evt_sub_nested_meta",
      eventType: "subscription.paid",
      object: {
        id: "sub_nested_1",
        mode: "test",
        status: "active",
        currency: "usd",
        checkout: {
          request_id: "ord_from_checkout_req",
          metadata: { source: "checkout", shared: "from_checkout" },
        },
        order: {
          metadata: { tier: "pro", shared: "from_order" },
        },
        last_transaction: {
          id: "tran_nested_1",
          metadata: { cycle: "2" },
        },
      },
    });
    const nestedEvt = await creem.verifyAndParseWebhook({
      headers: { "creem-signature": await sign(subPaidBody) },
      rawBody: subPaidBody,
    });
    expect(nestedEvt.type).toBe("payment.succeeded");
    expect(nestedEvt.orderId).toBe("ord_from_checkout_req");
    expect(nestedEvt.providerOrderId).toBe("tran_nested_1");
    expect(nestedEvt.occurredAt).toBe(new Date(fixedNow).toISOString());
    expect(nestedEvt.amount).toBeUndefined();
    expect(nestedEvt.currency).toBeUndefined();
    expect(nestedEvt.metadata).toEqual({
      source: "checkout",
      tier: "pro",
      cycle: "2",
      shared: "from_order",
    });

    // Provider-level maxWebhookBodyBytes
    const smallCreem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      maxWebhookBodyBytes: 48,
    });
    const bigBody = JSON.stringify({ id: "evt_big", pad: "x".repeat(100) });
    await expect(
      smallCreem.verifyAndParseWebhook({
        headers: { "creem-signature": await sign(bigBody) },
        rawBody: bigBody,
      }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "creem" });

    // Invalid baseUrl & runtime metadata validation
    expect(() =>
      createCreemProvider({ apiKey: TEST_KEY, webhookSecret: WEBHOOK_SECRET, baseUrl: "   " }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "creem" }));
    await expect(
      creem.createCheckout({
        orderId: "ord_bad_meta",
        productId: "prod_1",
        metadata: ["not-record"] as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    // Upstream getSubscription / cancelSubscription missing `id` throws provider_error
    const creemMissingSubId = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: async () => jsonResponse({ mode: "test", status: "active" }),
    });
    await expect(
      creemMissingSubId.getSubscription({ subscriptionId: "sub_no_id" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });
    await expect(
      creemMissingSubId.cancelSubscription({ subscriptionId: "sub_no_id" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });
  });

  it("supports providerOptions/quantity, rejects unknown key prefixes, validates getOrder prefixes, propagates requestId, and enforces webhook replay windows and dispute events", async () => {
    // Unknown API key prefix must not silently default to live
    expect(() =>
      createCreemProvider({ apiKey: "mystery_key_123", webhookSecret: WEBHOOK_SECRET }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "creem" }));
    const customKeyCreem = createCreemProvider({
      apiKey: "mystery_key_123",
      webhookSecret: WEBHOOK_SECRET,
      mode: "test",
    });
    expect(customKeyCreem.name).toBe("creem");

    let capturedCheckout: { body: Record<string, unknown>; headers: Headers } | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      if (url.endsWith("/v1/checkouts")) {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        capturedCheckout = { body, headers };
        if (body.request_id === "ord_err") {
          return new Response(
            JSON.stringify({
              message: "bad checkout request",
              trace_secret: "SECRET_RAW_VALUE",
            }),
            {
              status: 400,
              headers: { "Content-Type": "application/json", "request-id": "req_creem_err" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            id: "chk_opt_1",
            mode: "test",
            checkout_url: `${LOCAL_BASE}/creem/chk_opt_1`,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "request-id": "req_creem_1" },
          },
        );
      }
      if (url.includes("/v1/checkouts?checkout_id=ch_pending_1")) {
        return new Response(
          JSON.stringify({
            id: "ch_pending_1",
            mode: "test",
            status: "pending",
            request_id: "ord_pending",
            customer: "cust_pending",
            product: "prod_string_id",
            metadata: { order_id: "ord_pending" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "x-request-id": "req_pending_1" },
          },
        );
      }
      if (url.includes("/v1/checkouts?checkout_id=ch_price_1")) {
        return new Response(
          JSON.stringify({
            id: "ch_price_1",
            mode: "test",
            status: "completed",
            request_id: "ord_price",
            product: { id: "prod_price", price: 500, currency: "eur" },
            units: 3,
            order: { updated_at: "2026-12-18T10:00:00.000Z" },
            metadata: { order_id: "ord_price" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "request-id": "req_price_1" },
          },
        );
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: "mystery_key_123",
      webhookSecret: WEBHOOK_SECRET,
      mode: "test",
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
    });

    // providerOptions / quantity validation
    await expect(
      creem.createCheckout({
        orderId: "ord_bad_opt",
        productId: "prod_1",
        providerOptions: { creem: { foo: "bar" } as unknown as { discountCode?: string } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });
    await expect(
      creem.createCheckout({
        orderId: "ord_blank_discount",
        productId: "prod_1",
        providerOptions: { creem: { discountCode: "   " } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });
    await expect(
      creem.createCheckout({
        orderId: "ord_wrong_opt",
        productId: "prod_1",
        providerOptions: { stripe: { locale: "zh" } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });
    await expect(
      creem.createCheckout({ orderId: "ord_qty_zero", productId: "prod_1", quantity: 0 }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });
    await expect(
      creem.createCheckout({ orderId: "ord_qty_float", productId: "prod_1", quantity: 1.5 }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    // Successful checkout maps quantity -> units, discountCode -> discount_code, and exposes requestId
    const session = await creem.createCheckout({
      orderId: "ord_opt_1",
      productId: "prod_opt_1",
      quantity: 3,
      providerOptions: { creem: { discountCode: " SAVE10 " } },
    });
    expect(session.requestId).toBe("req_creem_1");
    expect(capturedCheckout?.body.units).toBe(3);
    expect(capturedCheckout?.body.discount_code).toBe("SAVE10");
    expect(capturedCheckout?.body.request_id).toBe("ord_opt_1");
    expect(capturedCheckout?.headers.get("Idempotency-Key")).toBeNull();

    // Error responses keep requestId and toJSON() excludes raw upstream body
    let checkoutErr: unknown;
    try {
      await creem.createCheckout({ orderId: "ord_err", productId: "prod_1" });
    } catch (err) {
      checkoutErr = err;
    }
    expect(checkoutErr).toMatchObject({
      code: "validation",
      provider: "creem",
      requestId: "req_creem_err",
    });
    expect(JSON.stringify(checkoutErr)).not.toContain("SECRET_RAW_VALUE");
    expect((checkoutErr as { raw?: unknown }).raw).toEqual({
      message: "bad checkout request",
      trace_secret: "SECRET_RAW_VALUE",
    });

    // getOrder rejects Creem order IDs (ord_) and unknown prefixes with clear validation errors
    await expect(creem.getOrder({ providerOrderId: "ord_123" })).rejects.toMatchObject({
      code: "validation",
      provider: "creem",
    });
    await expect(creem.getOrder({ providerOrderId: "txn_123" })).rejects.toMatchObject({
      code: "validation",
      provider: "creem",
    });
    await expect(creem.getOrder({ providerOrderId: "   " })).rejects.toMatchObject({
      code: "validation",
      provider: "creem",
    });

    // Pending checkout uses documented placeholder money and exposes requestId
    const pending = await creem.getOrder({
      providerOrderId: "ch_pending_1",
      orderId: "ord_fallback",
    });
    expect(pending.status).toBe("pending");
    expect(pending.money).toEqual({ amount: 0, currency: "USD" });
    expect(pending.requestId).toBe("req_pending_1");

    // ch_ prefix accepted; completed order derives amount/currency from product price * units
    const priced = await creem.getOrder({ providerOrderId: "ch_price_1" });
    expect(priced.status).toBe("succeeded");
    expect(priced.money).toEqual({ amount: 1500, currency: "EUR" });
    expect(priced.paidAt).toBe("2026-12-18T10:00:00.000Z");
    expect(priced.requestId).toBe("req_price_1");

    // Webhook replay window + dispute.created mapping
    expect(() =>
      createCreemProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        webhookToleranceSeconds: -1,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "creem" }));

    const fixedNow = Date.UTC(2026, 11, 18, 12, 0, 0);
    const tolerantCreem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      now: () => fixedNow,
      webhookToleranceSeconds: 60,
    });
    async function signCreem(rawBody: string) {
      return bytesToHex(await hmacSha256Sign(WEBHOOK_SECRET, rawBody));
    }
    const withinBody = JSON.stringify({
      id: "evt_creem_within",
      eventType: "checkout.completed",
      created_at: new Date(fixedNow - 30_000).toISOString(),
      object: {
        id: "chk_within",
        mode: "test",
        request_id: "ord_within",
        order: { amount: 2500, currency: "eur", transaction: "tran_within" },
      },
    });
    const withinEvt = await tolerantCreem.verifyAndParseWebhook({
      headers: { "creem-signature": await signCreem(withinBody) },
      rawBody: withinBody,
    });
    expect(withinEvt.type).toBe("payment.succeeded");
    expect(withinEvt.orderId).toBe("ord_within");

    const outsideBody = JSON.stringify({
      id: "evt_creem_outside",
      eventType: "checkout.completed",
      created_at: fixedNow - 120_000,
      object: { id: "chk_outside", mode: "test" },
    });
    await expect(
      tolerantCreem.verifyAndParseWebhook({
        headers: { "creem-signature": await signCreem(outsideBody) },
        rawBody: outsideBody,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "creem" });

    const missingCreatedAt = JSON.stringify({
      id: "evt_creem_no_time",
      eventType: "checkout.completed",
      object: { id: "chk_no_time", mode: "test" },
    });
    await expect(
      tolerantCreem.verifyAndParseWebhook({
        headers: { "creem-signature": await signCreem(missingCreatedAt) },
        rawBody: missingCreatedAt,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "creem" });

    const malformedCreatedAt = JSON.stringify({
      id: "evt_creem_bad_time",
      eventType: "checkout.completed",
      created_at: "not-a-timestamp",
      object: { id: "chk_bad_time", mode: "test" },
    });
    await expect(
      tolerantCreem.verifyAndParseWebhook({
        headers: { "creem-signature": await signCreem(malformedCreatedAt) },
        rawBody: malformedCreatedAt,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "creem" });

    const disputeBody = JSON.stringify({
      id: "evt_creem_dispute",
      eventType: "dispute.created",
      created_at: fixedNow,
      object: {
        id: "dp_1",
        mode: "test",
        metadata: { order_id: "ord_dispute" },
      },
    });
    const disputeEvt = await tolerantCreem.verifyAndParseWebhook({
      headers: { "creem-signature": await signCreem(disputeBody) },
      rawBody: disputeBody,
    });
    expect(disputeEvt).toMatchObject({
      eventId: "evt_creem_dispute",
      provider: "creem",
      type: "dispute.created",
      orderId: "ord_dispute",
      providerOrderId: "dp_1",
    });
    expect(disputeEvt.subscriptionId).toBeUndefined();
    expect(disputeEvt.amount).toBeUndefined();
    expect(disputeEvt.currency).toBeUndefined();
  });

  it("supports zero-downtime webhookSecret array rotation on Creem webhooks", async () => {
    expect(() =>
      createCreemProvider({
        apiKey: TEST_KEY,
        webhookSecret: [],
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "creem" }));

    const PRIMARY_SECRET = "creem_whsec_current";
    const PREVIOUS_SECRET = "creem_whsec_retiring";
    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: [PRIMARY_SECRET, PREVIOUS_SECRET],
    });

    const rawBody = JSON.stringify({
      id: "evt_creem_rot",
      eventType: "checkout.completed",
      created_at: 1_750_000_000_000,
      object: {
        id: "ch_rot_1",
        mode: "test",
        request_id: "ord_creem_rot",
        order: { amount: 1500, currency: "USD", transaction: "tran_rot_1" },
      },
    });

    const sigPrimary = bytesToHex(await hmacSha256Sign(PRIMARY_SECRET, rawBody));
    const sigPrevious = bytesToHex(await hmacSha256Sign(PREVIOUS_SECRET, rawBody));
    const sigUntrusted = bytesToHex(await hmacSha256Sign("creem_whsec_other", rawBody));

    const fromPrimary = await creem.verifyAndParseWebhook({
      headers: { "creem-signature": sigPrimary },
      rawBody,
    });
    expect(fromPrimary.orderId).toBe("ord_creem_rot");

    const fromPrevious = await creem.verifyAndParseWebhook({
      headers: { "creem-signature": sigPrevious },
      rawBody,
    });
    expect(fromPrevious.orderId).toBe("ord_creem_rot");

    await expect(
      creem.verifyAndParseWebhook({
        headers: { "creem-signature": sigUntrusted },
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "creem" });
  });

  it("resumes subscriptions via POST /v1/subscriptions/{id}/resume and validates inputs and response", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      expect(headers.get("Idempotency-Key")).toBeNull();
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body))).toEqual({});

      if (url.endsWith("/v1/subscriptions/sub_resume_1/resume")) {
        return new Response(
          JSON.stringify({
            id: "sub_resume_1",
            mode: "test",
            status: "active",
            customer: "cust_1",
            product: { id: "prod_pro", billing_period: "every-month" },
            metadata: { order_id: "ord_resume_1" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "request-id": "req_resume_1" },
          },
        );
      }
      if (url.endsWith("/v1/subscriptions/sub_no_id/resume")) {
        return jsonResponse({ mode: "test", status: "active" });
      }
      throw new Error(`Unexpected Creem URL: ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
    });

    const resumed = await creem.resumeSubscription({
      subscriptionId: " sub_resume_1 ",
      idempotencyKey: "ignored-by-creem",
    });
    expect(resumed).toMatchObject({
      provider: "creem",
      subscriptionId: "sub_resume_1",
      customerId: "cust_1",
      productId: "prod_pro",
      orderId: "ord_resume_1",
      status: "active",
      cancelAtPeriodEnd: false,
      interval: "month",
      requestId: "req_resume_1",
    });

    await expect(creem.resumeSubscription({ subscriptionId: "   " })).rejects.toMatchObject({
      code: "validation",
      provider: "creem",
    });

    await expect(creem.resumeSubscription({ subscriptionId: "sub_no_id" })).rejects.toMatchObject({
      code: "provider_error",
      provider: "creem",
    });
  });

  it("updates subscription plan via /upgrade with prorationBehavior mapping and updates seat quantity with item resolution", async () => {
    const calls: Array<{ method: string; url: string; body?: unknown }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      expect(headers.get("Idempotency-Key")).toBeNull();
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url, body });

      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_up_1/upgrade")) {
        return new Response(
          JSON.stringify({
            id: "sub_up_1",
            mode: "test",
            status: "active",
            customer: "cust_1",
            product: { id: body.product_id, billing_period: "every-year" },
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "request-id": "req_up_1" },
          },
        );
      }
      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_up_no_id/upgrade")) {
        return jsonResponse({ mode: "test", status: "active" });
      }
      if (method === "GET" && url.includes("/v1/subscriptions?subscription_id=sub_seats_1")) {
        return jsonResponse({
          id: "sub_seats_1",
          mode: "test",
          status: "active",
          items: [{ id: "item_single_1", units: 2 }],
        });
      }
      if (method === "GET" && url.includes("/v1/subscriptions?subscription_id=sub_seats_obj")) {
        return jsonResponse({
          id: "sub_seats_obj",
          mode: "test",
          status: "active",
          item: { id: "item_obj_1" },
        });
      }
      if (method === "GET" && url.includes("/v1/subscriptions?subscription_id=sub_multi_1")) {
        return jsonResponse({
          id: "sub_multi_1",
          mode: "test",
          status: "active",
          items: [{ id: "item_a" }, { id: "item_b" }],
        });
      }
      if (method === "GET" && url.includes("/v1/subscriptions?subscription_id=sub_no_items")) {
        return jsonResponse({
          id: "sub_no_items",
          mode: "test",
          status: "active",
          items: [],
        });
      }
      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_seats_1")) {
        return new Response(
          JSON.stringify({
            id: "sub_seats_1",
            mode: "test",
            status: "active",
            customer: "cust_seats",
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "request-id": "req_seats_1" },
          },
        );
      }
      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_seats_obj")) {
        return jsonResponse({ id: "sub_seats_obj", mode: "test", status: "active" });
      }
      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_explicit_1")) {
        return jsonResponse({ id: "sub_explicit_1", mode: "test", status: "active" });
      }
      if (method === "POST" && url.endsWith("/v1/subscriptions/sub_qty_no_id")) {
        return jsonResponse({ mode: "test", status: "active" });
      }
      throw new Error(`Unexpected Creem call: ${method} ${url}`);
    });

    const creem = createCreemProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
    });

    // Plan upgrades with each prorationBehavior mapping + omitted prorationBehavior
    const behaviors = [
      ["always_invoice", "proration-charge-immediately"],
      ["create_prorations", "proration-charge"],
      ["none", "proration-none"],
    ] as const;

    for (const [behavior, expected] of behaviors) {
      calls.length = 0;
      const upgraded = await creem.updateSubscription({
        subscriptionId: "sub_up_1",
        productId: "prod_enterprise",
        prorationBehavior: behavior,
      });
      expect(upgraded.subscriptionId).toBe("sub_up_1");
      expect(upgraded.productId).toBe("prod_enterprise");
      expect(upgraded.interval).toBe("year");
      expect(upgraded.requestId).toBe("req_up_1");
      expect(calls).toEqual([
        {
          method: "POST",
          url: `${LOCAL_BASE}/v1/subscriptions/sub_up_1/upgrade`,
          body: { product_id: "prod_enterprise", update_behavior: expected },
        },
      ]);
    }

    calls.length = 0;
    await creem.updateSubscription({
      subscriptionId: "sub_up_1",
      productId: "prod_pro",
    });
    expect(calls[0]?.body).toEqual({ product_id: "prod_pro" });

    // Quantity auto-resolving single item from `items` array via GET
    calls.length = 0;
    const seatSub = await creem.updateSubscription({
      subscriptionId: "sub_seats_1",
      quantity: 5,
      prorationBehavior: "create_prorations",
    });
    expect(seatSub.subscriptionId).toBe("sub_seats_1");
    expect(seatSub.requestId).toBe("req_seats_1");
    expect(calls).toEqual([
      {
        method: "GET",
        url: `${LOCAL_BASE}/v1/subscriptions?subscription_id=sub_seats_1`,
        body: undefined,
      },
      {
        method: "POST",
        url: `${LOCAL_BASE}/v1/subscriptions/sub_seats_1`,
        body: {
          items: [{ id: "item_single_1", units: 5 }],
          update_behavior: "proration-charge",
        },
      },
    ]);

    // Quantity auto-resolving single item from `item` object via GET
    calls.length = 0;
    await creem.updateSubscription({
      subscriptionId: "sub_seats_obj",
      quantity: 3,
    });
    expect(calls[1]?.body).toEqual({
      items: [{ id: "item_obj_1", units: 3 }],
    });

    // Quantity with explicit subscriptionItemId skips GET
    calls.length = 0;
    await creem.updateSubscription({
      subscriptionId: "sub_explicit_1",
      subscriptionItemId: "item_explicit_99",
      quantity: 10,
      prorationBehavior: "none",
    });
    expect(calls).toEqual([
      {
        method: "POST",
        url: `${LOCAL_BASE}/v1/subscriptions/sub_explicit_1`,
        body: {
          items: [{ id: "item_explicit_99", units: 10 }],
          update_behavior: "proration-none",
        },
      },
    ]);

    // Rejects multi-item without subscriptionItemId
    await expect(
      creem.updateSubscription({ subscriptionId: "sub_multi_1", quantity: 4 }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    // Missing resolvable item id -> provider_error
    await expect(
      creem.updateSubscription({ subscriptionId: "sub_no_items", quantity: 4 }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });

    // Missing response data.id on upgrade and quantity update -> provider_error
    await expect(
      creem.updateSubscription({ subscriptionId: "sub_up_no_id", productId: "prod_2" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });
    await expect(
      creem.updateSubscription({
        subscriptionId: "sub_qty_no_id",
        subscriptionItemId: "item_1",
        quantity: 2,
      }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });

    // Financial safety & input validations
    await expect(
      creem.updateSubscription({
        subscriptionId: "sub_up_1",
        productId: "prod_2",
        quantity: 3,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    await expect(
      creem.updateSubscription({
        subscriptionId: "sub_up_1",
        productId: "prod_2",
        metadata: { tier: "enterprise" },
      }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "creem" });

    await expect(creem.updateSubscription({ subscriptionId: "sub_up_1" })).rejects.toMatchObject({
      code: "validation",
      provider: "creem",
    });

    await expect(
      creem.updateSubscription({ subscriptionId: "   ", productId: "prod_2" }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    await expect(
      creem.updateSubscription({
        subscriptionId: "sub_up_1",
        productId: "prod_2",
        prorationBehavior: "invalid_mode" as unknown as "none",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    await expect(
      creem.updateSubscription({
        subscriptionId: "sub_up_1",
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });
  });
});
