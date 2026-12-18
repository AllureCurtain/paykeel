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
      expect(headers.get("Idempotency-Key")).toBe("paykeel:checkout:ord_creem_1");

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
});
