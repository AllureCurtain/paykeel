import { isPaymentError } from "@paykeel/core";
import { bytesToHex, hmacSha256Sign } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import { createStripeProvider, STRIPE_CAPABILITIES } from "../src/index.js";

const TEST_KEY = "sk_test_1234567890";
const WEBHOOK_SECRET = "whsec_test_secret_paykeel";
const FIXED_NOW_MS = 1_750_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);
const LOCAL_BASE = "http://localhost:8787";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function signStripePayload(
  secret: string,
  payload: string,
  timestamp = FIXED_NOW_SEC,
  extraV1?: string[],
): Promise<string> {
  const mac = await hmacSha256Sign(secret, `${timestamp}.${payload}`);
  const hex = bytesToHex(mac);
  const v1Parts = [...(extraV1 ?? []), hex].map((sig) => `v1=${sig}`);
  return `t=${timestamp},${v1Parts.join(",")}`;
}

describe("@paykeel/provider-stripe", () => {
  it("freezes capabilities and enforces key/mode consistency", () => {
    expect(Object.isFrozen(STRIPE_CAPABILITIES)).toBe(true);
    expect(STRIPE_CAPABILITIES.checkoutModes).toEqual(["redirect"]);
    expect(STRIPE_CAPABILITIES.webhookVerify).toBe("hmac-sha256");

    expect(() =>
      createStripeProvider({
        apiKey: "sk_live_abc",
        webhookSecret: WEBHOOK_SECRET,
        mode: "test",
      }),
    ).toThrowError(/conflicts with configured mode/);
  });

  it("creates one-time checkout session without polluting cancel_url when omitted", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(String(input)).toContain("/v1/checkout/sessions");
      expect(init?.method).toBe("POST");
      const headers = new Headers(init?.headers);
      expect(headers.get("Authorization")).toBe(`Bearer ${TEST_KEY}`);
      expect(headers.get("Idempotency-Key")).toBe("paykeel:checkout:ord_1");

      const body = init?.body as URLSearchParams;
      expect(body.get("mode")).toBe("payment");
      expect(body.get("success_url")).toBe(`${LOCAL_BASE}/success`);
      expect(body.get("cancel_url")).toBeNull();
      expect(body.get("client_reference_id")).toBe("ord_1");
      expect(body.get("line_items[0][price_data][currency]")).toBe("usd");
      expect(body.get("line_items[0][price_data][unit_amount]")).toBe("1999");
      expect(body.get("metadata[order_id]")).toBe("ord_1");

      return jsonResponse({
        id: "cs_test_001",
        url: `${LOCAL_BASE}/checkout/cs_test_001`,
        expires_at: FIXED_NOW_SEC + 1800,
        livemode: false,
      });
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const session = await stripe.createCheckout({
      orderId: "ord_1",
      money: { amount: 1999, currency: "usd" },
      subject: "Pro License",
      successUrl: `${LOCAL_BASE}/success`,
    });

    expect(session.provider).toBe("stripe");
    expect(session.providerOrderId).toBe("cs_test_001");
    expect(session.checkoutUrl).toBe(`${LOCAL_BASE}/checkout/cs_test_001`);
    expect(session.mode).toBe("redirect");
  });

  it("rejects floating-point amounts and blank subjects before sending HTTP requests", async () => {
    const fetchMock = vi.fn();
    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    await expect(
      stripe.createCheckout({
        orderId: "ord_bad",
        money: { amount: 19.99, currency: "USD" },
        subject: "Bad Amount",
        successUrl: `${LOCAL_BASE}/success`,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    await expect(
      stripe.createCheckout({
        orderId: "ord_blank_subj",
        money: { amount: 1999, currency: "USD" },
        subject: "   ",
        successUrl: `${LOCAL_BASE}/success`,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("queries checkout session with expanded charge refund state and expires order", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET") {
        expect(url).toContain(
          "/v1/checkout/sessions/cs_test_001?expand[]=payment_intent.latest_charge&expand[]=invoice",
        );
        return jsonResponse({
          id: "cs_test_001",
          client_reference_id: "ord_1",
          payment_status: "paid",
          status: "complete",
          amount_total: 2500,
          currency: "usd",
          created: FIXED_NOW_SEC,
          customer: { id: "cus_123", object: "customer" },
          payment_intent: {
            id: "pi_001",
            amount: 2500,
            latest_charge: { id: "ch_001", amount_refunded: 1000 },
          },
          metadata: { order_id: "ord_1" },
          livemode: false,
        });
      }
      expect(url).toContain("/v1/checkout/sessions/cs_test_001/expire");
      return jsonResponse({
        id: "cs_test_001",
        client_reference_id: "ord_1",
        status: "expired",
        livemode: false,
      });
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const order = await stripe.getOrder({ providerOrderId: "cs_test_001" });
    expect(order.status).toBe("partially_refunded");
    expect(order.refundedAmount).toBe(1000);
    expect(order.customerId).toBe("cus_123");
    expect(order.money).toEqual({ amount: 2500, currency: "USD" });

    const closed = await stripe.closeOrder({ providerOrderId: "cs_test_001" });
    expect(closed.closed).toBe(true);
  });

  it("resolves cs_ checkout session IDs during refund() and flags write-unknown on network drop", async () => {
    const okFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === "GET" && url.endsWith("/v1/checkout/sessions/cs_test_99")) {
        return jsonResponse({
          id: "cs_test_99",
          payment_intent: { id: "pi_123" },
          livemode: false,
        });
      }
      const headers = new Headers(init?.headers);
      expect(headers.get("Idempotency-Key")).toBe("paykeel:refund:ref_1");
      const body = init?.body as URLSearchParams;
      expect(body.get("payment_intent")).toBe("pi_123");
      expect(body.get("amount")).toBe("500");
      return jsonResponse({
        id: "re_123",
        payment_intent: "pi_123",
        amount: 500,
        currency: "usd",
        status: "succeeded",
        livemode: false,
      });
    });

    const stripeOk = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: okFetch,
    });

    const refund = await stripeOk.refund({
      refundId: "ref_1",
      providerOrderId: "cs_test_99",
      money: { amount: 500, currency: "USD" },
    });
    expect(refund.status).toBe("succeeded");
    expect(refund.providerRefundId).toBe("re_123");
    expect(refund.providerOrderId).toBe("pi_123");

    const dropFetch = vi.fn(async () => {
      throw new TypeError("fetch failed");
    });
    const stripeDrop = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: dropFetch,
    });

    try {
      await stripeDrop.refund({
        refundId: "ref_2",
        providerOrderId: "pi_123",
        money: { amount: 500, currency: "USD" },
      });
      expect.unreachable();
    } catch (err) {
      expect(isPaymentError(err)).toBe(true);
      if (isPaymentError(err)) {
        expect(err.code).toBe("network_error");
        expect(err.isWriteUnknown).toBe(true);
      }
    }
  });

  it("separates cancelAtPeriodEnd from terminal canceled status and creates portal session", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/billing_portal/sessions")) {
        return jsonResponse({ url: `${LOCAL_BASE}/portal/abc`, livemode: false });
      }
      if (init?.method === "POST") {
        const body = init.body as URLSearchParams;
        expect(body.get("cancel_at_period_end")).toBe("true");
        return jsonResponse({
          id: "sub_1",
          customer: "cus_1",
          status: "active",
          cancel_at_period_end: true,
          current_period_end: FIXED_NOW_SEC + 86400,
          livemode: false,
          metadata: {},
        });
      }
      return jsonResponse({
        id: "sub_1",
        customer: "cus_1",
        status: "canceled",
        cancel_at_period_end: false,
        livemode: false,
        metadata: {},
      });
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const scheduled = await stripe.cancelSubscription({
      subscriptionId: "sub_1",
      cancelAtPeriodEnd: true,
    });
    expect(scheduled.status).toBe("active");
    expect(scheduled.cancelAtPeriodEnd).toBe(true);

    const immediate = await stripe.cancelSubscription({
      subscriptionId: "sub_1",
      cancelAtPeriodEnd: false,
    });
    expect(immediate.status).toBe("canceled");
    expect(immediate.cancelAtPeriodEnd).toBe(false);

    const portal = await stripe.createPortalSession({
      customerId: "cus_1",
      returnUrl: `${LOCAL_BASE}/billing`,
    });
    expect(portal.url).toBe(`${LOCAL_BASE}/portal/abc`);
  });

  it("verifies rotated HMAC webhook signatures, failed invoice amount_due, and livemode safety", async () => {
    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      now: () => FIXED_NOW_MS,
    });

    const payload = JSON.stringify({
      id: "evt_123",
      type: "checkout.session.completed",
      created: FIXED_NOW_SEC,
      livemode: false,
      data: {
        object: {
          id: "cs_test_1",
          livemode: false,
          payment_intent: { id: "pi_test_1" },
          payment_status: "paid",
          client_reference_id: "ord_99",
          amount_total: 4900,
          currency: "usd",
          customer: { id: "cus_99" },
          metadata: { order_id: "ord_99" },
        },
      },
    });

    const rotatedHeader = await signStripePayload(WEBHOOK_SECRET, payload, FIXED_NOW_SEC, [
      "deadbeef".repeat(8),
    ]);
    const req = new Request(`${LOCAL_BASE}/webhooks/stripe`, {
      method: "POST",
      headers: { "Stripe-Signature": rotatedHeader },
      body: payload,
    });

    const event = await stripe.verifyAndParseWebhook(req);
    expect(event.eventId).toBe("evt_123");
    expect(event.type).toBe("payment.succeeded");
    expect(event.orderId).toBe("ord_99");
    expect(event.providerOrderId).toBe("pi_test_1");
    expect(event.customerId).toBe("cus_99");
    expect(event.amount).toBe(4900);
    expect(event.currency).toBe("USD");

    // Failed recurring invoice where amount_paid === 0 must report amount_due (2900)
    const failedInvoicePayload = JSON.stringify({
      id: "evt_inv_fail",
      type: "invoice.payment_failed",
      created: FIXED_NOW_SEC,
      livemode: false,
      data: {
        object: {
          id: "in_test_1",
          livemode: false,
          amount_paid: 0,
          amount_due: 2900,
          currency: "usd",
          customer: "cus_99",
          parent: {
            subscription_details: {
              subscription: "sub_acacia_1",
              metadata: { order_id: "ord_sub_99" },
            },
          },
          metadata: {},
        },
      },
    });
    const failedInvSig = await signStripePayload(
      WEBHOOK_SECRET,
      failedInvoicePayload,
      FIXED_NOW_SEC,
    );
    const failedInvEvent = await stripe.verifyAndParseWebhook({
      headers: { "stripe-signature": failedInvSig },
      rawBody: failedInvoicePayload,
    });
    expect(failedInvEvent.type).toBe("payment.failed");
    expect(failedInvEvent.amount).toBe(2900);
    expect(failedInvEvent.subscriptionId).toBe("sub_acacia_1");
    expect(failedInvEvent.orderId).toBe("ord_sub_99");

    const staleHeader = await signStripePayload(WEBHOOK_SECRET, payload, FIXED_NOW_SEC - 1000);
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": staleHeader },
        rawBody: payload,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Reject mismatch on data.object.livemode even if outer event.livemode matches
    const innerLivePayload = JSON.stringify({
      id: "evt_mismatch",
      type: "checkout.session.completed",
      created: FIXED_NOW_SEC,
      livemode: false,
      data: {
        object: {
          id: "cs_live_1",
          livemode: true,
          payment_status: "paid",
          amount_total: 1000,
          currency: "usd",
        },
      },
    });
    const innerLiveHeader = await signStripePayload(
      WEBHOOK_SECRET,
      innerLivePayload,
      FIXED_NOW_SEC,
    );
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": innerLiveHeader },
        rawBody: innerLivePayload,
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("supports catalog productId checkout without money, pi_ getOrder/closeOrder, no_payment_required, latest_charge.created paidAt, getRefund, and basil subscription periods", async () => {
    const paidAtSec = FIXED_NOW_SEC - 120;
    const periodStartSec = FIXED_NOW_SEC;
    const periodEndSec = FIXED_NOW_SEC + 30 * 86400;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v1/checkout/sessions") && init?.method === "POST") {
        const body = init.body as URLSearchParams;
        expect(body.get("line_items[0][price]")).toBe("price_pro_monthly");
        expect(body.get("mode")).toBe("subscription");
        return jsonResponse({
          id: "cs_test_cat_1",
          url: `${LOCAL_BASE}/checkout/cs_test_cat_1`,
          livemode: false,
        });
      }
      if (url.includes("/v1/payment_intents/pi_test_99?expand[]=latest_charge")) {
        return jsonResponse({
          id: "pi_test_99",
          status: "succeeded",
          amount: 4000,
          currency: "usd",
          created: FIXED_NOW_SEC - 600,
          latest_charge: {
            id: "ch_test_99",
            created: paidAtSec,
            amount_refunded: 0,
          },
          customer: "cus_pi_99",
          metadata: { order_id: "ord_pi_99" },
          livemode: false,
        });
      }
      if (url.endsWith("/v1/payment_intents/pi_test_open/cancel") && init?.method === "POST") {
        return jsonResponse({
          id: "pi_test_open",
          status: "canceled",
          metadata: { order_id: "ord_pi_open" },
          livemode: false,
        });
      }
      if (
        url.includes("/v1/checkout/sessions/cs_test_free?expand[]=payment_intent.latest_charge")
      ) {
        return jsonResponse({
          id: "cs_test_free",
          payment_status: "no_payment_required",
          status: "complete",
          amount_total: 0,
          currency: "usd",
          client_reference_id: "ord_free",
          livemode: false,
        });
      }
      if (url.endsWith("/v1/refunds/re_test_77") && init?.method === "GET") {
        return jsonResponse({
          id: "re_test_77",
          payment_intent: "pi_test_99",
          amount: 1200,
          currency: "usd",
          status: "succeeded",
          metadata: { refund_id: "ref_77", order_id: "ord_pi_99" },
          livemode: false,
        });
      }
      if (url.endsWith("/v1/subscriptions/sub_basil_1") && init?.method === "GET") {
        return jsonResponse({
          id: "sub_basil_1",
          customer: "cus_basil",
          status: "active",
          cancel_at_period_end: false,
          items: {
            data: [
              {
                current_period_start: periodStartSec,
                current_period_end: periodEndSec,
                price: {
                  id: "price_pro_monthly",
                  recurring: { interval: "month", interval_count: 1 },
                },
              },
            ],
          },
          metadata: {},
          livemode: false,
        });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const catSession = await stripe.createCheckout({
      orderId: "ord_cat_1",
      productId: "price_pro_monthly",
      paymentType: "subscription",
      successUrl: `${LOCAL_BASE}/ok`,
    });
    expect(catSession.providerOrderId).toBe("cs_test_cat_1");

    const piOrder = await stripe.getOrder({ providerOrderId: "pi_test_99" });
    expect(piOrder.status).toBe("succeeded");
    expect(piOrder.paidAt).toBe(new Date(paidAtSec * 1000).toISOString());

    const canceledPi = await stripe.closeOrder({ providerOrderId: "pi_test_open" });
    expect(canceledPi.closed).toBe(true);
    expect(canceledPi.orderId).toBe("ord_pi_open");

    const freeOrder = await stripe.getOrder({ providerOrderId: "cs_test_free" });
    expect(freeOrder.status).toBe("succeeded");

    const refund = await stripe.getRefund({ providerRefundId: "re_test_77" });
    expect(refund.refundId).toBe("ref_77");
    expect(refund.money).toEqual({ amount: 1200, currency: "USD" });

    const sub = await stripe.getSubscription({ subscriptionId: "sub_basil_1" });
    expect(sub.currentPeriodStart).toBe(new Date(periodStartSec * 1000).toISOString());
    expect(sub.currentPeriodEnd).toBe(new Date(periodEndSec * 1000).toISOString());

    // Reject invalid ID prefixes
    await expect(stripe.getOrder({ providerOrderId: "foo_invalid" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.closeOrder({ providerOrderId: "ch_invalid" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.getRefund({ providerRefundId: "pi_invalid" })).rejects.toMatchObject({
      code: "validation",
    });
  });

  it("maps refund.created/updated/failed and ignores legacy invoice.payment_succeeded to prevent double-crediting", async () => {
    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      now: () => FIXED_NOW_MS,
    });

    async function send(eventObj: Record<string, unknown>) {
      const rawBody = JSON.stringify({
        created: FIXED_NOW_SEC,
        livemode: false,
        ...eventObj,
      });
      const sig = await signStripePayload(WEBHOOK_SECRET, rawBody, FIXED_NOW_SEC);
      return stripe.verifyAndParseWebhook({ headers: { "stripe-signature": sig }, rawBody });
    }

    const refOk = await send({
      id: "evt_ref_ok",
      type: "refund.created",
      data: {
        object: {
          id: "re_1",
          livemode: false,
          status: "succeeded",
          amount: 750,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: { refund_id: "ref_1", order_id: "ord_1" },
        },
      },
    });
    expect(refOk.type).toBe("refund.succeeded");
    expect(refOk.refundId).toBe("ref_1");
    expect(refOk.providerRefundId).toBe("re_1");
    expect(refOk.amount).toBe(750);

    const refFail = send({
      id: "evt_ref_fail",
      type: "refund.updated",
      data: {
        object: {
          id: "re_2",
          livemode: false,
          status: "failed",
          amount: 500,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: {},
        },
      },
    });
    await expect(refFail).rejects.toMatchObject({ code: "unsupported" });

    const refFailedEvt = await send({
      id: "evt_ref_failed_evt",
      type: "refund.failed",
      data: {
        object: {
          id: "re_3",
          livemode: false,
          status: "failed",
          amount: 500,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: {},
        },
      },
    });
    expect(refFailedEvt.type).toBe("refund.failed");

    // Legacy invoice.payment_succeeded MUST be ignored (code: "unsupported"); only invoice.paid emits payment.succeeded
    await expect(
      send({
        id: "evt_dup_inv",
        type: "invoice.payment_succeeded",
        data: { object: { id: "in_1", livemode: false, amount_paid: 1000, currency: "usd" } },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Fake refund.succeeded is not a real Stripe event type
    await expect(
      send({
        id: "evt_fake_ref",
        type: "refund.succeeded",
        data: { object: { id: "re_x", livemode: false, status: "succeeded" } },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Pending refund.created is ignored until terminal status
    await expect(
      send({
        id: "evt_ref_pend",
        type: "refund.created",
        data: { object: { id: "re_p", livemode: false, status: "pending" } },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Post-settlement refund.updated (destination_details enrichment without status change) is ignored
    await expect(
      send({
        id: "evt_ref_enrich",
        type: "refund.updated",
        data: {
          object: {
            id: "re_1",
            livemode: false,
            status: "succeeded",
            amount: 750,
            currency: "usd",
          },
          previous_attributes: { destination_details: { card: { reference_status: "pending" } } },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Genuine async pending -> succeeded refund.updated emits refund.succeeded
    const refAsyncSettled = await send({
      id: "evt_ref_async_ok",
      type: "refund.updated",
      data: {
        object: {
          id: "re_async",
          livemode: false,
          status: "succeeded",
          amount: 750,
          currency: "usd",
          payment_intent: "pi_1",
          metadata: { refund_id: "ref_async", order_id: "ord_1" },
        },
        previous_attributes: { status: "pending" },
      },
    });
    expect(refAsyncSettled.type).toBe("refund.succeeded");
    expect(refAsyncSettled.refundId).toBe("ref_async");

    // Legacy charge.refunded MUST be ignored (code: "unsupported") to prevent duplicate refunds
    // and cumulative amount_refunded corruption when refund.created/updated/failed are active
    await expect(
      send({
        id: "evt_chg_ref",
        type: "charge.refunded",
        data: {
          object: {
            id: "ch_1",
            livemode: false,
            payment_intent: "pi_1",
            amount_refunded: 300,
            currency: "usd",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Malformed trailing-garbage timestamp in Stripe-Signature header MUST be rejected as signature_invalid
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": `t=${FIXED_NOW_SEC}abc,v1=${"00".repeat(32)}` },
        rawBody: "{}",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Setup and subscription checkout.session.completed are ignored (subscription payments arrive via invoice.paid)
    await expect(
      send({
        id: "evt_cs_setup",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_setup_1",
            livemode: false,
            mode: "setup",
            payment_status: "no_payment_required",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    await expect(
      send({
        id: "evt_cs_sub",
        type: "checkout.session.completed",
        data: {
          object: {
            id: "cs_sub_1",
            livemode: false,
            mode: "subscription",
            payment_status: "paid",
            amount_total: 700,
            currency: "usd",
          },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("distinguishes untouched vs declined requires_payment_method and reads subscription paidAt from expanded invoice", async () => {
    const invoicePaidAtSec = FIXED_NOW_SEC - 60;
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/payment_intents/pi_fresh")) {
        return jsonResponse({
          id: "pi_fresh",
          status: "requires_payment_method",
          last_payment_error: null,
          amount: 2000,
          currency: "usd",
          metadata: { order_id: "ord_fresh" },
          livemode: false,
        });
      }
      if (url.includes("/v1/payment_intents/pi_declined")) {
        return jsonResponse({
          id: "pi_declined",
          status: "requires_payment_method",
          last_payment_error: { code: "card_declined", message: "Your card was declined." },
          amount: 2000,
          currency: "usd",
          metadata: { order_id: "ord_declined" },
          livemode: false,
        });
      }
      if (url.includes("/v1/checkout/sessions/cs_sub_paid")) {
        expect(url).toContain("expand[]=invoice");
        return jsonResponse({
          id: "cs_sub_paid",
          mode: "subscription",
          status: "complete",
          payment_status: "paid",
          payment_intent: null,
          amount_total: 700,
          currency: "usd",
          customer: "cus_sub_1",
          subscription: "sub_1",
          invoice: {
            id: "in_sub_1",
            status: "paid",
            status_transitions: { paid_at: invoicePaidAtSec },
          },
          metadata: { order_id: "ord_sub_paid" },
          livemode: false,
        });
      }
      if (url.includes("/v1/invoices/in_sub_1")) {
        expect(url).toContain("expand[]=payments.data.payment.payment_intent");
        expect(url).not.toContain("latest_charge");
        return jsonResponse({
          id: "in_sub_1",
          status: "paid",
          status_transitions: { paid_at: invoicePaidAtSec },
          currency: "usd",
          payments: {
            data: [
              {
                payment: {
                  payment_intent: {
                    id: "pi_sub_1",
                    latest_charge: { id: "ch_sub_1", amount_refunded: 0 },
                  },
                },
              },
            ],
          },
          livemode: false,
        });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const freshOrder = await stripe.getOrder({ providerOrderId: "pi_fresh" });
    expect(freshOrder.status).toBe("pending");

    const declinedOrder = await stripe.getOrder({ providerOrderId: "pi_declined" });
    expect(declinedOrder.status).toBe("failed");

    const subOrder = await stripe.getOrder({ providerOrderId: "cs_sub_paid" });
    expect(subOrder.status).toBe("succeeded");
    expect(subOrder.paidAt).toBe(new Date(invoicePaidAtSec * 1000).toISOString());
    expect(subOrder.subscriptionId).toBe("sub_1");
  });

  it("merges invoice + subscription metadata, preserves charge-only refund providerOrderId, supports camelCase refundId, and handles all webhook edge branches", async () => {
    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      now: () => FIXED_NOW_MS,
    });

    async function send(payload: Record<string, unknown>, extraV1?: string[]) {
      const rawBody = JSON.stringify({ livemode: false, created: FIXED_NOW_SEC, ...payload });
      const sig = await signStripePayload(WEBHOOK_SECRET, rawBody, FIXED_NOW_SEC, extraV1);
      return stripe.verifyAndParseWebhook({ headers: { "stripe-signature": sig }, rawBody });
    }

    // Invoice metadata + subscription_details metadata MUST merge without losing subscription keys
    const invEvt = await send(
      {
        id: "evt_inv_merge",
        type: "invoice.paid",
        data: {
          object: {
            id: "in_merge_1",
            livemode: false,
            amount_paid: 2900,
            currency: "usd",
            customer: "cus_1",
            metadata: { invoice_note: "cycle_2", shared: "from_invoice" },
            parent: {
              subscription_details: {
                subscription: "sub_merge_1",
                metadata: { order_id: "ord_sub_merge", user_id: "u_99", shared: "from_sub" },
              },
            },
          },
        },
      },
      // Include a malformed hex v1 + stale rotated v1 before the valid signature
      ["not-hex!", "00".repeat(32)],
    );
    expect(invEvt.type).toBe("payment.succeeded");
    expect(invEvt.orderId).toBe("ord_sub_merge");
    expect(invEvt.subscriptionId).toBe("sub_merge_1");
    expect(invEvt.metadata).toEqual({
      order_id: "ord_sub_merge",
      user_id: "u_99",
      invoice_note: "cycle_2",
      shared: "from_invoice",
    });

    // Charge-only refund without payment_intent must set providerOrderId to ch_... (NEVER re_...)
    const chargeRefundEvt = await send({
      id: "evt_ref_charge_only",
      type: "refund.created",
      data: {
        object: {
          id: "re_charge_1",
          livemode: false,
          status: "succeeded",
          amount: 450,
          currency: "usd",
          charge: "ch_legacy_1",
          metadata: { refundId: "ref_camel_1", orderId: "ord_camel_1" },
        },
      },
    });
    expect(chargeRefundEvt.type).toBe("refund.succeeded");
    expect(chargeRefundEvt.providerRefundId).toBe("re_charge_1");
    expect(chargeRefundEvt.providerOrderId).toBe("ch_legacy_1");
    expect(chargeRefundEvt.refundId).toBe("ref_camel_1");
    expect(chargeRefundEvt.orderId).toBe("ord_camel_1");

    // refund.created with failed/canceled status & refund.updated pending -> failed
    const refCreatedCanceled = await send({
      id: "evt_ref_created_cancel",
      type: "refund.created",
      data: {
        object: { id: "re_c1", livemode: false, status: "canceled", amount: 100, currency: "usd" },
      },
    });
    expect(refCreatedCanceled.type).toBe("refund.failed");
    expect(refCreatedCanceled.providerOrderId).toBeUndefined();

    const refUpdatedFailed = send({
      id: "evt_ref_upd_fail",
      type: "refund.updated",
      data: {
        object: {
          id: "re_u1",
          livemode: false,
          status: "failed",
          amount: 100,
          currency: "usd",
          payment_intent: "pi_u1",
        },
        previous_attributes: { status: "pending" },
      },
    });
    await expect(refUpdatedFailed).rejects.toMatchObject({ code: "unsupported" });

    await expect(
      send({
        id: "evt_ref_upd_pending",
        type: "refund.updated",
        data: {
          object: { id: "re_u2", livemode: false, status: "pending", amount: 100, currency: "usd" },
          previous_attributes: { status: "requires_action" },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Async payment succeeded (one-time vs subscription ignored), unpaid checkout ignored, expired, failed
    const asyncOk = await send({
      id: "evt_async_ok",
      type: "checkout.session.async_payment_succeeded",
      data: {
        object: {
          id: "cs_async_1",
          livemode: false,
          mode: "payment",
          amount_total: 1500,
          currency: "eur",
          client_reference_id: "ord_async_1",
        },
      },
    });
    expect(asyncOk.type).toBe("payment.succeeded");
    expect(asyncOk.orderId).toBe("ord_async_1");

    await expect(
      send({
        id: "evt_async_sub_ignored",
        type: "checkout.session.async_payment_succeeded",
        data: { object: { id: "cs_async_sub", livemode: false, mode: "subscription" } },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    await expect(
      send({
        id: "evt_unpaid_ignored",
        type: "checkout.session.completed",
        data: {
          object: { id: "cs_unpaid", livemode: false, mode: "payment", payment_status: "unpaid" },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    const expiredEvt = await send({
      id: "evt_cs_exp",
      type: "checkout.session.expired",
      data: {
        object: { id: "cs_exp_1", livemode: false, amount_total: 500, currency: "usd" },
      },
    });
    expect(expiredEvt.type).toBe("payment.closed");

    const failedInvEvt = await send({
      id: "evt_inv_fail",
      type: "invoice.payment_failed",
      data: {
        object: { id: "in_fail_1", livemode: false, amount_due: 990, currency: "usd" },
      },
    });
    expect(failedInvEvt.type).toBe("payment.failed");
    expect(failedInvEvt.amount).toBe(990);

    // Subscription status webhook variants (active, canceled via updated, deleted, past_due)
    const subActive = await send({
      id: "evt_sub_act",
      type: "customer.subscription.created",
      data: {
        object: {
          id: "sub_act_1",
          livemode: false,
          status: "trialing",
          cancel_at_period_end: false,
          current_period_end: FIXED_NOW_SEC + 86400,
        },
      },
    });
    expect(subActive.type).toBe("subscription.active");
    expect(subActive.cancelAtPeriodEnd).toBe(false);

    const subCanceledViaUpdate = await send({
      id: "evt_sub_cancel_upd",
      type: "customer.subscription.updated",
      data: {
        object: {
          id: "sub_act_1",
          livemode: false,
          status: "canceled",
          cancel_at_period_end: true,
        },
      },
    });
    expect(subCanceledViaUpdate.type).toBe("subscription.canceled");
    expect(subCanceledViaUpdate.cancelAtPeriodEnd).toBe(false);

    const subDeleted = await send({
      id: "evt_sub_del",
      type: "customer.subscription.deleted",
      data: { object: { id: "sub_act_1", livemode: false, status: "canceled" } },
    });
    expect(subDeleted.type).toBe("subscription.canceled");

    // Webhook validation errors: missing header, invalid signature, invalid JSON, non-object JSON, missing required fields
    await expect(
      stripe.verifyAndParseWebhook({ headers: {}, rawBody: "{}" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    const badSig = `t=${FIXED_NOW_SEC},v1=${"ab".repeat(32)}`;
    await expect(
      stripe.verifyAndParseWebhook({ headers: { "stripe-signature": badSig }, rawBody: "{}" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    const nonJsonBody = "not-json";
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": await signStripePayload(WEBHOOK_SECRET, nonJsonBody) },
        rawBody: nonJsonBody,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const arrayBody = "[1,2,3]";
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": await signStripePayload(WEBHOOK_SECRET, arrayBody) },
        rawBody: arrayBody,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    const incompleteBody = JSON.stringify({ id: "evt_no_obj", type: "invoice.paid" });
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": await signStripePayload(WEBHOOK_SECRET, incompleteBody) },
        rawBody: incompleteBody,
      }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("validates config, checkout/refund/order/subscription/portal inputs, and handles non-JSON / missing-url Stripe responses", async () => {
    expect(() => createStripeProvider({ apiKey: "", webhookSecret: WEBHOOK_SECRET })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => createStripeProvider({ apiKey: TEST_KEY, webhookSecret: " " })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createStripeProvider({ apiKey: TEST_KEY, webhookSecret: WEBHOOK_SECRET, timeoutMs: 0 }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        webhookToleranceSeconds: -5,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith("/v1/checkout/sessions")) {
        return jsonResponse({ id: "cs_missing_url", livemode: false });
      }
      if (url.includes("/v1/refunds/re_camel")) {
        return jsonResponse({
          id: "re_camel",
          status: "pending",
          amount: 250,
          currency: "usd",
          charge: "ch_9",
          metadata: { refundId: "ref_camel_2", orderId: "ord_camel_2" },
          livemode: false,
        });
      }
      if (url.includes("/v1/billing_portal/sessions")) {
        return jsonResponse({ id: "bps_no_url", livemode: false });
      }
      if (url.includes("/v1/subscriptions/sub_bad_json")) {
        return new Response("<html>502</html>", { status: 502 });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
    });

    // Missing money / subject / orderId / successUrl / expiresAt validation
    await expect(
      stripe.createCheckout({
        orderId: " ",
        money: { amount: 100, currency: "USD" },
        subject: "A",
        successUrl: "https://a.test",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({ orderId: "o1", subject: "A", successUrl: "https://a.test" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "USD" },
        successUrl: "https://a.test",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "USD" },
        subject: "A",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "USD" },
        subject: "A",
        successUrl: "https://a.test",
        expiresAt: "not-a-date",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Missing checkout url -> provider_error
    await expect(
      stripe.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "USD" },
        subject: "A",
        successUrl: "https://a.test",
      }),
    ).rejects.toMatchObject({ code: "provider_error" });

    // refund() with missing money object throws PaymentError("validation"), not TypeError
    await expect(
      stripe.refund({
        refundId: "ref_no_money",
        providerOrderId: "pi_1",
        money: undefined as unknown as { amount: number; currency: string },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    // getRefund camelCase fallback
    const refRes = await stripe.getRefund({ providerRefundId: "re_camel" });
    expect(refRes.refundId).toBe("ref_camel_2");
    expect(refRes.orderId).toBe("ord_camel_2");
    expect(refRes.status).toBe("pending");

    // Validation errors on getOrder / closeOrder / getRefund / getSubscription / cancelSubscription / createPortalSession
    await expect(stripe.getOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(stripe.getOrder({ providerOrderId: "bad_1" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.closeOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(stripe.closeOrder({ providerOrderId: "bad_1" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.getRefund({ providerRefundId: "bad_re" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.getSubscription({ subscriptionId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(stripe.cancelSubscription({ subscriptionId: "" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      stripe.createPortalSession({ customerId: "", returnUrl: "https://a.test" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createPortalSession({ customerId: "cus_1", returnUrl: "https://a.test" }),
    ).rejects.toMatchObject({ code: "provider_error" });
    await expect(stripe.getSubscription({ subscriptionId: "sub_bad_json" })).rejects.toMatchObject({
      code: "provider_error",
      statusCode: 502,
    });
  });

  it("covers incomplete_expired webhooks, canceled PI on cs_, expiresAt<=0, invalid enums, refund id check, closeOrder metadata fallback, and maxWebhookBodyBytes", async () => {
    // Invalid mode / maxWebhookBodyBytes
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        mode: "staging" as unknown as "test",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        maxWebhookBodyBytes: -10,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/v1/checkout/sessions/cs_canceled_pi")) {
        return jsonResponse({
          id: "cs_canceled_pi",
          status: "open",
          payment_status: "unpaid",
          payment_intent: { id: "pi_canceled_1", status: "canceled" },
          amount_total: 1200,
          currency: "usd",
          metadata: { order_id: "ord_cs_canceled" },
          livemode: false,
        });
      }
      if (url.includes("/v1/checkout/sessions/cs_close_fallback/expire")) {
        return jsonResponse({
          id: "cs_close_fallback",
          status: "expired",
          metadata: { orderId: "ord_close_camel" },
          livemode: false,
        });
      }
      if (url.endsWith("/v1/refunds")) {
        return jsonResponse({
          status: "succeeded",
          amount: 500,
          currency: "usd",
          livemode: false,
        });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      maxWebhookBodyBytes: 64,
    });

    // Invalid paymentType / interval / expiresAt <= 0 / non-string runtime IDs
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_pt",
        money: { amount: 100, currency: "USD" },
        subject: "S",
        successUrl: "https://a.test",
        paymentType: "lifetime" as unknown as "one_time",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_int",
        money: { amount: 100, currency: "USD" },
        subject: "S",
        successUrl: "https://a.test",
        paymentType: "subscription",
        interval: "quarter" as unknown as "month",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    await expect(
      stripe.createCheckout({
        orderId: "ord_zero_exp",
        money: { amount: 100, currency: "USD" },
        subject: "S",
        successUrl: "https://a.test",
        expiresAt: new Date(0),
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    await expect(
      stripe.getOrder({ providerOrderId: 123 as unknown as string }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    // cs_ session whose PaymentIntent was canceled MUST normalize to "closed"
    const canceledPiOrder = await stripe.getOrder({ providerOrderId: "cs_canceled_pi" });
    expect(canceledPiOrder.status).toBe("closed");
    expect(canceledPiOrder.orderId).toBe("ord_cs_canceled");

    // closeOrder trims caller orderId and falls back to metadata.orderId when omitted
    const closedFallback = await stripe.closeOrder({
      providerOrderId: "cs_close_fallback",
      orderId: "   ",
    });
    expect(closedFallback.orderId).toBe("ord_close_camel");
    expect(closedFallback.closed).toBe(true);

    // refund() missing upstream data.id throws provider_error
    await expect(
      stripe.refund({
        refundId: "ref_missing_id",
        providerOrderId: "pi_1",
        money: { amount: 500, currency: "USD" },
      }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "stripe" });

    // maxWebhookBodyBytes enforced by provider
    const bigBody = JSON.stringify({ id: "evt_big", pad: "x".repeat(120) });
    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": await signStripePayload(WEBHOOK_SECRET, bigBody) },
        rawBody: bigBody,
      }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "stripe" });

    // incomplete_expired subscription emits subscription.canceled (and omits currency when amount is absent)
    const stripeDefaultSize = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      now: () => FIXED_NOW_MS,
    });
    const incompleteExpiredBody = JSON.stringify({
      id: "evt_sub_inc_exp",
      type: "customer.subscription.updated",
      livemode: false,
      created: FIXED_NOW_SEC,
      data: {
        object: {
          id: "sub_inc_exp",
          livemode: false,
          status: "incomplete_expired",
          currency: "usd",
          cancel_at_period_end: false,
        },
      },
    });
    const incExpEvt = await stripeDefaultSize.verifyAndParseWebhook({
      headers: {
        "stripe-signature": await signStripePayload(WEBHOOK_SECRET, incompleteExpiredBody),
      },
      rawBody: incompleteExpiredBody,
    });
    expect(incExpEvt.type).toBe("subscription.canceled");
    expect(incExpEvt.amount).toBeUndefined();
    expect(incExpEvt.currency).toBeUndefined();

    // Config validation: empty apiVersion or empty/invalid baseUrl
    expect(() =>
      createStripeProvider({ apiKey: TEST_KEY, webhookSecret: WEBHOOK_SECRET, apiVersion: "   " }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));
    expect(() =>
      createStripeProvider({ apiKey: TEST_KEY, webhookSecret: WEBHOOK_SECRET, baseUrl: "" }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));

    // Invalid runtime metadata rejected on createCheckout and refund
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_meta",
        money: { amount: 100, currency: "USD" },
        subject: "S",
        successUrl: "https://a.test",
        metadata: "not-a-record" as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.refund({
        refundId: "ref_bad_meta",
        providerOrderId: "pi_1",
        money: { amount: 100, currency: "USD" },
        metadata: { nested: { a: 1 } } as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    // Upstream getSubscription / cancelSubscription missing `id` throws provider_error
    const stripeMissingSubId = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      baseUrl: LOCAL_BASE,
      fetch: async () => jsonResponse({ livemode: false, status: "active" }),
    });
    await expect(
      stripeMissingSubId.getSubscription({ subscriptionId: "sub_empty_1" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "stripe" });
    await expect(
      stripeMissingSubId.cancelSubscription({ subscriptionId: "sub_empty_1" }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "stripe" });
  });

  it("sends 2026-11-18.endive API version, integration_identifier, quantity, providerOptions, and bounded idempotency keys", async () => {
    const requests: Array<{
      url: string;
      method: string;
      headers: Headers;
      body: URLSearchParams | null;
    }> = [];
    const withRequestId = (body: unknown, requestId: string, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "stripe-request-id": requestId },
      });

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body instanceof URLSearchParams ? init.body : null;
      requests.push({ url, method, headers, body });

      if (url.endsWith("/v1/checkout/sessions") && method === "POST") {
        return withRequestId(
          {
            id: "cs_new_1",
            url: `${LOCAL_BASE}/checkout/cs_new_1`,
            expires_at: FIXED_NOW_SEC + 1800,
            livemode: false,
          },
          "req_cs_1",
        );
      }
      if (url.includes("/v1/checkout/sessions/cs_close_1/expire")) {
        return withRequestId(
          { id: "cs_close_1", status: "expired", livemode: false },
          "req_close_1",
        );
      }
      if (url.includes("/v1/payment_intents/pi_close_1/cancel")) {
        return withRequestId(
          {
            id: "pi_close_1",
            status: "canceled",
            metadata: { order_id: "ord_close_pi" },
            livemode: false,
          },
          "req_close_pi_1",
        );
      }
      if (url.endsWith("/v1/subscriptions/sub_new_1") && method === "POST") {
        return withRequestId(
          {
            id: "sub_new_1",
            status: "active",
            cancel_at_period_end: true,
            livemode: false,
          },
          "req_sub_sched_1",
        );
      }
      if (url.endsWith("/v1/subscriptions/sub_new_1") && method === "DELETE") {
        return withRequestId(
          { id: "sub_new_1", status: "canceled", livemode: false },
          "req_sub_imm_1",
        );
      }
      if (url.endsWith("/v1/billing_portal/sessions")) {
        return withRequestId(
          { url: `${LOCAL_BASE}/portal/new_1`, livemode: false },
          "req_portal_1",
        );
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: "rk_test_restricted_key",
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
      integrationIdentifier: "acme_pay",
    });

    const session = await stripe.createCheckout({
      orderId: "ord_new_1",
      productId: "price_pro",
      paymentType: "subscription",
      quantity: 3,
      successUrl: `${LOCAL_BASE}/ok`,
      idempotencyKey: "custom-checkout-key",
      providerOptions: {
        stripe: {
          trialDays: 14,
          allowPromotionCodes: true,
          automaticTax: true,
          locale: "zh",
          integrationIdentifier: "checkout_override",
        },
      },
    });
    expect(session.requestId).toBe("req_cs_1");
    expect(requests[0]?.headers.get("Stripe-Version")).toBe("2026-11-18.endive");
    expect(requests[0]?.headers.get("Idempotency-Key")).toBe("custom-checkout-key");
    expect(requests[0]?.body?.get("line_items[0][quantity]")).toBe("3");
    expect(requests[0]?.body?.get("allow_promotion_codes")).toBe("true");
    expect(requests[0]?.body?.get("automatic_tax[enabled]")).toBe("true");
    expect(requests[0]?.body?.get("locale")).toBe("zh");
    expect(requests[0]?.body?.get("subscription_data[trial_period_days]")).toBe("14");
    expect(requests[0]?.body?.get("integration_identifier")).toBe("checkout_override");

    const secondSession = await stripe.createCheckout({
      orderId: "ord_new_2",
      money: { amount: 100, currency: "USD" },
      subject: "Standard",
      successUrl: `${LOCAL_BASE}/ok`,
      quantity: 2,
    });
    expect(secondSession.providerOrderId).toBe("cs_new_1");
    expect(requests[1]?.headers.get("Idempotency-Key")).toBe("paykeel:checkout:ord_new_2");
    expect(requests[1]?.body?.get("line_items[0][price_data][unit_amount]")).toBe("100");
    expect(requests[1]?.body?.get("line_items[0][quantity]")).toBe("2");
    expect(requests[1]?.body?.get("integration_identifier")).toBe("acme_pay");

    const expired = await stripe.closeOrder({ providerOrderId: "cs_close_1" });
    expect(expired.closed).toBe(true);
    expect(expired.requestId).toBe("req_close_1");
    expect(
      requests
        .find((req) => req.url.includes("/cs_close_1/expire"))
        ?.headers.get("Idempotency-Key"),
    ).toBe("paykeel:closeOrder:cs_close_1");

    const canceledPi = await stripe.closeOrder({
      providerOrderId: "pi_close_1",
      idempotencyKey: "custom-close-key",
    });
    expect(canceledPi.closed).toBe(true);
    expect(canceledPi.requestId).toBe("req_close_pi_1");
    expect(canceledPi.orderId).toBe("ord_close_pi");
    expect(
      requests
        .find((req) => req.url.includes("/pi_close_1/cancel"))
        ?.headers.get("Idempotency-Key"),
    ).toBe("custom-close-key");

    const scheduled = await stripe.cancelSubscription({
      subscriptionId: "sub_new_1",
      cancelAtPeriodEnd: true,
    });
    expect(scheduled.cancelAtPeriodEnd).toBe(true);
    expect(scheduled.requestId).toBe("req_sub_sched_1");
    expect(
      requests
        .find((req) => req.method === "POST" && req.url.endsWith("/subscriptions/sub_new_1"))
        ?.headers.get("Idempotency-Key"),
    ).toBeNull();

    const immediate = await stripe.cancelSubscription({ subscriptionId: "sub_new_1" });
    expect(immediate.status).toBe("canceled");
    expect(immediate.requestId).toBe("req_sub_imm_1");
    expect(
      requests
        .find((req) => req.method === "DELETE" && req.url.endsWith("/subscriptions/sub_new_1"))
        ?.headers.get("Idempotency-Key"),
    ).toBeNull();

    const portal = await stripe.createPortalSession({
      customerId: "cus_1",
      returnUrl: `${LOCAL_BASE}/billing`,
    });
    expect(portal.requestId).toBe("req_portal_1");
    const portalKey = requests
      .find((req) => req.url.endsWith("/v1/billing_portal/sessions"))
      ?.headers.get("Idempotency-Key");
    expect(portalKey).toBeNull();

    const callsBeforeValidation = fetchMock.mock.calls.length;
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_opt",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_trial",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { trialDays: 7 } },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_provider",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { creem: {} },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_unknown_opt",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { bogus: true } as never },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_opt_type",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { allowPromotionCodes: "yes" as never } },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_locale",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { locale: " " } },
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_idem",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        idempotencyKey: "k".repeat(256),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createCheckout({
        orderId: "ord_bad_idem_empty",
        money: { amount: 100, currency: "USD" },
        subject: "Bad",
        successUrl: `${LOCAL_BASE}/ok`,
        idempotencyKey: "   ",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.closeOrder({ providerOrderId: "cs_x", idempotencyKey: "x".repeat(256) }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.cancelSubscription({
        subscriptionId: "sub_x",
        idempotencyKey: "x".repeat(256),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      stripe.createPortalSession({
        customerId: "cus_1",
        returnUrl: `${LOCAL_BASE}/billing`,
        idempotencyKey: "x".repeat(256),
      }),
    ).rejects.toMatchObject({ code: "validation" });
    expect(fetchMock.mock.calls.length).toBe(callsBeforeValidation);

    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        integrationIdentifier: "bad space!",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        integrationIdentifier: "a".repeat(250),
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const errorStripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: async () =>
        withRequestId(
          { error: { message: "No such payment_intent", code: "resource_missing" } },
          "req_err_1",
          404,
        ),
    });
    try {
      await errorStripe.getOrder({ providerOrderId: "pi_missing" });
      expect.unreachable();
    } catch (err) {
      expect(isPaymentError(err)).toBe(true);
      if (isPaymentError(err)) {
        expect(err.code).toBe("not_found");
        expect(err.requestId).toBe("req_err_1");
        expect(err.providerCode).toBe("resource_missing");
        const serialized = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
        expect(serialized.requestId).toBe("req_err_1");
        expect(serialized).not.toHaveProperty("raw");
      }
    }
  });

  it("supports basil+ invoice payment refs for getOrder/refund/webhooks and maps dispute/fraud events without double refund failure", async () => {
    const withRequestId = (body: unknown, requestId: string, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json", "stripe-request-id": requestId },
      });

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? "GET";

      if (
        url.includes(
          "/v1/checkout/sessions/cs_sub_refund?expand[]=payment_intent.latest_charge&expand[]=invoice",
        )
      ) {
        return withRequestId(
          {
            id: "cs_sub_refund",
            mode: "subscription",
            status: "complete",
            payment_status: "paid",
            payment_intent: null,
            amount_total: 1000,
            currency: "usd",
            customer: "cus_sub_ref",
            subscription: "sub_ref",
            invoice: "in_sub_ref",
            metadata: { order_id: "ord_sub_ref" },
            livemode: false,
          },
          "req_cs_sub_ref",
        );
      }
      if (url.endsWith("/v1/checkout/sessions/cs_sub_refund")) {
        return withRequestId(
          {
            id: "cs_sub_refund",
            mode: "subscription",
            payment_intent: null,
            invoice: "in_sub_ref",
            metadata: { order_id: "ord_sub_ref" },
            livemode: false,
          },
          "req_cs_sub_refund",
        );
      }
      if (url.includes("/v1/invoices/in_sub_ref?")) {
        return withRequestId(
          {
            id: "in_sub_ref",
            status: "paid",
            amount_paid: 1000,
            currency: "usd",
            customer: "cus_sub_ref",
            parent: { subscription_details: { subscription: "sub_ref" } },
            metadata: { order_id: "ord_sub_ref" },
            status_transitions: { paid_at: FIXED_NOW_SEC - 30 },
            payments: {
              data: [
                {
                  payment: {
                    payment_intent: {
                      id: "pi_sub_ref",
                      amount: 1000,
                      currency: "usd",
                      latest_charge: { id: "ch_sub_ref", amount_refunded: 400 },
                    },
                  },
                },
              ],
            },
            livemode: false,
          },
          "req_inv_sub_ref",
        );
      }
      if (url.includes("/v1/invoices/in_legacy?")) {
        return withRequestId(
          {
            id: "in_legacy",
            status: "paid",
            amount_paid: 800,
            currency: "usd",
            payment_intent: "pi_legacy",
            metadata: { order_id: "ord_legacy" },
            status_transitions: { paid_at: FIXED_NOW_SEC - 20 },
            livemode: false,
          },
          "req_inv_legacy",
        );
      }
      if (url.includes("/v1/invoices/in_charge_only?")) {
        return withRequestId(
          {
            id: "in_charge_only",
            status: "paid",
            amount_paid: 600,
            currency: "usd",
            charge: "ch_invoice_only",
            metadata: { orderId: "ord_inv_charge" },
            livemode: false,
          },
          "req_inv_charge",
        );
      }
      if (url.includes("/v1/payment_intents/pi_legacy?expand[]=latest_charge")) {
        return withRequestId(
          {
            id: "pi_legacy",
            status: "succeeded",
            amount: 800,
            currency: "usd",
            customer: "cus_legacy",
            latest_charge: { id: "ch_legacy", amount_refunded: 300 },
            livemode: false,
          },
          "req_pi_legacy",
        );
      }
      if (url.endsWith("/v1/refunds") && method === "POST") {
        const body = init?.body as URLSearchParams;
        if (body.get("payment_intent") === "pi_sub_ref") {
          return withRequestId(
            {
              id: "re_sub_ref",
              payment_intent: "pi_sub_ref",
              amount: 400,
              currency: "usd",
              status: "succeeded",
              livemode: false,
            },
            "req_refund_sub",
          );
        }
        if (body.get("charge") === "ch_invoice_only") {
          return withRequestId(
            {
              id: "re_charge_ref",
              charge: "ch_invoice_only",
              amount: 200,
              currency: "usd",
              status: "pending",
              livemode: false,
            },
            "req_refund_charge",
          );
        }
        throw new Error(`Unexpected refund body: ${body.toString()}`);
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
    });

    const subOrder = await stripe.getOrder({ providerOrderId: "cs_sub_refund" });
    expect(subOrder.status).toBe("partially_refunded");
    expect(subOrder.refundedAmount).toBe(400);
    expect(subOrder.subscriptionId).toBe("sub_ref");
    expect(subOrder.paidAt).toBe(new Date((FIXED_NOW_SEC - 30) * 1000).toISOString());
    expect(subOrder.requestId).toBe("req_cs_sub_ref");

    const legacyOrder = await stripe.getOrder({ providerOrderId: "in_legacy" });
    expect(legacyOrder.status).toBe("partially_refunded");
    expect(legacyOrder.refundedAmount).toBe(300);
    expect(legacyOrder.orderId).toBe("ord_legacy");
    expect(legacyOrder.providerOrderId).toBe("in_legacy");
    expect(legacyOrder.customerId).toBe("cus_legacy");
    expect(legacyOrder.requestId).toBe("req_pi_legacy");

    const subRefund = await stripe.refund({
      refundId: "ref_sub_1",
      providerOrderId: "cs_sub_refund",
      money: { amount: 400, currency: "USD" },
      idempotencyKey: "custom-refund-key",
    });
    expect(subRefund.providerRefundId).toBe("re_sub_ref");
    expect(subRefund.providerOrderId).toBe("pi_sub_ref");
    expect(subRefund.orderId).toBe("ord_sub_ref");
    expect(subRefund.requestId).toBe("req_refund_sub");

    const chargeRefund = await stripe.refund({
      refundId: "ref_charge_1",
      providerOrderId: "in_charge_only",
      money: { amount: 200, currency: "USD" },
    });
    expect(chargeRefund.providerRefundId).toBe("re_charge_ref");
    expect(chargeRefund.providerOrderId).toBe("ch_invoice_only");
    expect(chargeRefund.orderId).toBe("ord_inv_charge");
    expect(chargeRefund.status).toBe("pending");
    expect(chargeRefund.requestId).toBe("req_refund_charge");

    async function sendWebhook(eventObj: Record<string, unknown>) {
      const rawBody = JSON.stringify({
        created: FIXED_NOW_SEC,
        livemode: false,
        ...eventObj,
      });
      const sig = await signStripePayload(WEBHOOK_SECRET, rawBody, FIXED_NOW_SEC);
      return stripe.verifyAndParseWebhook({ headers: { "stripe-signature": sig }, rawBody });
    }

    const invoicePaidNew = await sendWebhook({
      id: "evt_inv_paid_new",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_paid_new",
          livemode: false,
          amount_paid: 1200,
          currency: "usd",
          payments: {
            data: [
              {
                payment: {
                  payment_intent: "pi_paid_new",
                  charge: "ch_paid_new",
                },
              },
            ],
          },
          metadata: { order_id: "ord_inv_paid_new" },
        },
      },
    });
    expect(invoicePaidNew.type).toBe("payment.succeeded");
    expect(invoicePaidNew.providerOrderId).toBe("pi_paid_new");

    const invoicePaidCharge = await sendWebhook({
      id: "evt_inv_paid_charge",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_paid_charge",
          livemode: false,
          amount_paid: 1200,
          currency: "usd",
          payments: { data: [{ payment: { charge: "ch_paid_charge" } }] },
        },
      },
    });
    expect(invoicePaidCharge.providerOrderId).toBe("ch_paid_charge");

    const invoicePaidFallback = await sendWebhook({
      id: "evt_inv_paid_fallback",
      type: "invoice.paid",
      data: {
        object: {
          id: "in_paid_fallback",
          livemode: false,
          amount_paid: 1200,
          currency: "usd",
        },
      },
    });
    expect(invoicePaidFallback.providerOrderId).toBe("in_paid_fallback");

    const disputeCreated = await sendWebhook({
      id: "evt_dispute_created",
      type: "charge.dispute.created",
      data: {
        object: {
          id: "du_1",
          livemode: false,
          charge: "ch_disputed",
          amount: 1500,
          currency: "usd",
          metadata: { order_id: "ord_dispute" },
        },
      },
    });
    expect(disputeCreated.type).toBe("dispute.created");
    expect(disputeCreated.providerOrderId).toBe("ch_disputed");
    expect(disputeCreated.amount).toBe(1500);
    expect(disputeCreated.orderId).toBe("ord_dispute");

    const disputeClosed = await sendWebhook({
      id: "evt_dispute_closed",
      type: "charge.dispute.closed",
      data: {
        object: {
          id: "du_1",
          livemode: false,
          payment_intent: "pi_disputed",
          amount: 1500,
          currency: "usd",
        },
      },
    });
    expect(disputeClosed.type).toBe("dispute.closed");
    expect(disputeClosed.providerOrderId).toBe("pi_disputed");

    const fraudWarning = await sendWebhook({
      id: "evt_fraud_warning",
      type: "radar.early_fraud_warning.created",
      data: {
        object: {
          id: "efw_1",
          livemode: false,
          charge: "ch_fraud",
          payment_intent: "pi_fraud",
        },
      },
    });
    expect(fraudWarning.type).toBe("fraud.warning");
    expect(fraudWarning.providerOrderId).toBe("pi_fraud");

    await expect(
      sendWebhook({
        id: "evt_ref_upd_failed_no_dup",
        type: "refund.updated",
        data: {
          object: { id: "re_fail", livemode: false, status: "failed", amount: 100 },
          previous_attributes: { status: "pending" },
        },
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    const refundUpdatedCanceled = await sendWebhook({
      id: "evt_ref_upd_canceled",
      type: "refund.updated",
      data: {
        object: {
          id: "re_cancel",
          livemode: false,
          status: "canceled",
          amount: 100,
          currency: "usd",
          payment_intent: "pi_1",
        },
        previous_attributes: { status: "pending" },
      },
    });
    expect(refundUpdatedCanceled.type).toBe("refund.failed");

    const refundFailedEvent = await sendWebhook({
      id: "evt_ref_failed_dedicated",
      type: "refund.failed",
      data: {
        object: {
          id: "re_fail",
          livemode: false,
          status: "failed",
          amount: 100,
          currency: "usd",
          payment_intent: "pi_1",
        },
      },
    });
    expect(refundFailedEvent.type).toBe("refund.failed");
  });

  it("supports providerOptions.stripe.invoiceCreation on one-time checkouts and zero-downtime webhookSecret rotation", async () => {
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: [],
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));

    const capturedBodies: URLSearchParams[] = [];
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(init?.body as URLSearchParams);
      return jsonResponse({
        id: "cs_inv_1",
        url: `${LOCAL_BASE}/checkout/cs_inv_1`,
        livemode: false,
      });
    });

    const PRIMARY_SECRET = "whsec_primary_current";
    const PREVIOUS_SECRET = "whsec_previous_retiring";

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: [PRIMARY_SECRET, PREVIOUS_SECRET],
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
    });

    // One-time checkout with invoiceCreation: true
    await stripe.createCheckout({
      orderId: "ord_inv_true",
      money: { amount: 2500, currency: "USD" },
      subject: "Credits Pack",
      successUrl: `${LOCAL_BASE}/ok`,
      providerOptions: { stripe: { invoiceCreation: true } },
    });
    expect(capturedBodies[0]?.get("invoice_creation[enabled]")).toBe("true");

    // One-time checkout with invoiceCreation: false
    await stripe.createCheckout({
      orderId: "ord_inv_false",
      money: { amount: 2500, currency: "USD" },
      subject: "Credits Pack",
      successUrl: `${LOCAL_BASE}/ok`,
      providerOptions: { stripe: { invoiceCreation: false } },
    });
    expect(capturedBodies[1]?.get("invoice_creation[enabled]")).toBe("false");

    // Rejects non-boolean invoiceCreation or invoiceCreation on subscription checkouts
    await expect(
      stripe.createCheckout({
        orderId: "ord_inv_bad_type",
        money: { amount: 2500, currency: "USD" },
        subject: "Credits Pack",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { invoiceCreation: "true" as unknown as boolean } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    await expect(
      stripe.createCheckout({
        orderId: "ord_inv_sub",
        productId: "price_sub_1",
        paymentType: "subscription",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { invoiceCreation: true } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    // Verifies webhook payloads signed with either primary or previous secret, rejects unknown secret
    const rawBody = JSON.stringify({
      id: "evt_rot_1",
      type: "checkout.session.completed",
      livemode: false,
      created: FIXED_NOW_SEC,
      data: {
        object: {
          id: "cs_rot_1",
          livemode: false,
          mode: "payment",
          payment_status: "paid",
          amount_total: 2500,
          currency: "usd",
          client_reference_id: "ord_rot_1",
        },
      },
    });

    const primaryEvt = await stripe.verifyAndParseWebhook({
      headers: { "stripe-signature": await signStripePayload(PRIMARY_SECRET, rawBody) },
      rawBody,
    });
    expect(primaryEvt.orderId).toBe("ord_rot_1");

    const previousEvt = await stripe.verifyAndParseWebhook({
      headers: { "stripe-signature": await signStripePayload(PREVIOUS_SECRET, rawBody) },
      rawBody,
    });
    expect(previousEvt.orderId).toBe("ord_rot_1");

    await expect(
      stripe.verifyAndParseWebhook({
        headers: { "stripe-signature": await signStripePayload("whsec_untrusted", rawBody) },
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "stripe" });
  });

  it("produces deterministic integration_identifier across separate instances, allows dots, and enforces 200-char limit", async () => {
    const captured: string[] = [];
    const makeFetch = () =>
      vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
        const body = init?.body as URLSearchParams;
        captured.push(body.get("integration_identifier") ?? "");
        return jsonResponse({
          id: "cs_retry_1",
          url: `${LOCAL_BASE}/checkout/cs_retry_1`,
          livemode: false,
        });
      });

    const instanceA = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: makeFetch(),
    });
    const instanceB = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: makeFetch(),
    });

    await instanceA.createCheckout({
      orderId: "ord_retry_1",
      money: { amount: 1000, currency: "USD" },
      subject: "Retry Test",
      successUrl: `${LOCAL_BASE}/ok`,
    });
    await instanceB.createCheckout({
      orderId: "ord_retry_1",
      money: { amount: 1000, currency: "USD" },
      subject: "Retry Test",
      successUrl: `${LOCAL_BASE}/ok`,
    });
    expect(captured[0]).toBe("paykeel");
    expect(captured[1]).toBe("paykeel");

    const dottedA = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      integrationIdentifier: " acme.pay_v1-beta ",
      fetch: makeFetch(),
    });
    const dottedB = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      integrationIdentifier: "acme.pay_v1-beta",
      fetch: makeFetch(),
    });
    await dottedA.createCheckout({
      orderId: "ord_dot_1",
      money: { amount: 1000, currency: "USD" },
      subject: "Dot Test",
      successUrl: `${LOCAL_BASE}/ok`,
    });
    await dottedB.createCheckout({
      orderId: "ord_dot_1",
      money: { amount: 1000, currency: "USD" },
      subject: "Dot Test",
      successUrl: `${LOCAL_BASE}/ok`,
    });
    expect(captured[2]).toBe("acme.pay_v1-beta");
    expect(captured[3]).toBe("acme.pay_v1-beta");

    // 200-char identifier accepted; 201-char identifier rejected
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        integrationIdentifier: "a".repeat(200),
      }),
    ).not.toThrow();
    expect(() =>
      createStripeProvider({
        apiKey: TEST_KEY,
        webhookSecret: WEBHOOK_SECRET,
        integrationIdentifier: "a".repeat(201),
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));
    await expect(
      instanceA.createCheckout({
        orderId: "ord_too_long",
        money: { amount: 1000, currency: "USD" },
        subject: "Too Long",
        successUrl: `${LOCAL_BASE}/ok`,
        providerOptions: { stripe: { integrationIdentifier: "b".repeat(201) } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
  });

  it("reports amount_due on unpaid/failed getOrder('in_...') and resolves 2-step invoice payment_intent latest_charge", async () => {
    const requestedUrls: string[] = [];
    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.includes("/v1/invoices/in_open_1")) {
        expect(url).toContain("expand[]=payments.data.payment.payment_intent");
        expect(url).not.toContain("latest_charge");
        return jsonResponse({
          id: "in_open_1",
          status: "open",
          amount_paid: 0,
          amount_due: 2900,
          total: 2900,
          currency: "usd",
          customer: "cus_open",
          metadata: { order_id: "ord_open_1" },
          livemode: false,
        });
      }
      if (url.includes("/v1/invoices/in_uncollectible_1")) {
        return jsonResponse({
          id: "in_uncollectible_1",
          status: "uncollectible",
          amount_paid: 0,
          amount_due: 2900,
          total: 2900,
          currency: "usd",
          customer: "cus_fail",
          metadata: { order_id: "ord_fail_1" },
          livemode: false,
        });
      }
      if (url.includes("/v1/invoices/in_two_step_1")) {
        expect(url).toContain("expand[]=payments.data.payment.payment_intent");
        expect(url).not.toContain("latest_charge");
        return jsonResponse({
          id: "in_two_step_1",
          status: "paid",
          amount_paid: 5000,
          amount_due: 5000,
          currency: "usd",
          customer: "cus_two_step",
          status_transitions: { paid_at: FIXED_NOW_SEC - 10 },
          payments: {
            data: [
              {
                payment: {
                  payment_intent: {
                    id: "pi_two_step_1",
                    status: "succeeded",
                    amount: 5000,
                    currency: "usd",
                    latest_charge: "ch_two_step_1",
                  },
                },
              },
            ],
          },
          metadata: { order_id: "ord_two_step_1" },
          livemode: false,
        });
      }
      if (url.includes("/v1/payment_intents/pi_two_step_1?expand[]=latest_charge")) {
        return jsonResponse({
          id: "pi_two_step_1",
          status: "succeeded",
          amount: 5000,
          currency: "usd",
          latest_charge: { id: "ch_two_step_1", amount_refunded: 1500 },
          livemode: false,
        });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const openOrder = await stripe.getOrder({ providerOrderId: "in_open_1" });
    expect(openOrder.status).toBe("pending");
    expect(openOrder.money).toEqual({ amount: 2900, currency: "USD" });

    const uncollectibleOrder = await stripe.getOrder({ providerOrderId: "in_uncollectible_1" });
    expect(uncollectibleOrder.status).toBe("failed");
    expect(uncollectibleOrder.money).toEqual({ amount: 2900, currency: "USD" });

    const twoStepOrder = await stripe.getOrder({ providerOrderId: "in_two_step_1" });
    expect(twoStepOrder.status).toBe("partially_refunded");
    expect(twoStepOrder.money).toEqual({ amount: 5000, currency: "USD" });
    expect(twoStepOrder.refundedAmount).toBe(1500);
    expect(
      requestedUrls.some((u) =>
        u.includes("/v1/payment_intents/pi_two_step_1?expand[]=latest_charge"),
      ),
    ).toBe(true);
  });

  it("omits Idempotency-Key by default on createPortalSession and cancelSubscription, sending it only when explicitly provided", async () => {
    const seenKeys: Array<{ path: string; method: string; key: string | null }> = [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      seenKeys.push({ path: url.pathname, method, key: headers.get("Idempotency-Key") });
      if (url.pathname === "/v1/billing_portal/sessions") {
        return jsonResponse({ url: `${LOCAL_BASE}/portal/session`, livemode: false });
      }
      if (url.pathname === "/v1/subscriptions/sub_idem_1" && method === "POST") {
        return jsonResponse({
          id: "sub_idem_1",
          status: "active",
          cancel_at_period_end: true,
          livemode: false,
        });
      }
      if (url.pathname === "/v1/subscriptions/sub_idem_1" && method === "DELETE") {
        return jsonResponse({ id: "sub_idem_1", status: "canceled", livemode: false });
      }
      throw new Error(`Unexpected Stripe URL: ${url}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    await stripe.createPortalSession({ customerId: "cus_1", returnUrl: `${LOCAL_BASE}/billing` });
    await stripe.createPortalSession({
      customerId: "cus_1",
      returnUrl: `${LOCAL_BASE}/billing`,
      idempotencyKey: "explicit-portal-key",
    });
    await stripe.cancelSubscription({ subscriptionId: "sub_idem_1", cancelAtPeriodEnd: true });
    await stripe.cancelSubscription({
      subscriptionId: "sub_idem_1",
      cancelAtPeriodEnd: true,
      idempotencyKey: "explicit-cancel-sched-key",
    });
    await stripe.cancelSubscription({ subscriptionId: "sub_idem_1" });
    await stripe.cancelSubscription({
      subscriptionId: "sub_idem_1",
      idempotencyKey: "explicit-cancel-imm-key",
    });

    expect(seenKeys).toEqual([
      { path: "/v1/billing_portal/sessions", method: "POST", key: null },
      { path: "/v1/billing_portal/sessions", method: "POST", key: "explicit-portal-key" },
      { path: "/v1/subscriptions/sub_idem_1", method: "POST", key: null },
      { path: "/v1/subscriptions/sub_idem_1", method: "POST", key: "explicit-cancel-sched-key" },
      { path: "/v1/subscriptions/sub_idem_1", method: "DELETE", key: null },
      { path: "/v1/subscriptions/sub_idem_1", method: "DELETE", key: "explicit-cancel-imm-key" },
    ]);
  });

  it("rejects unrecognized Stripe apiKey prefix without explicit mode and accepts it with explicit mode", () => {
    expect(() =>
      createStripeProvider({
        apiKey: "custom_stripe_key_123",
        webhookSecret: WEBHOOK_SECRET,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "validation",
        provider: "stripe",
        message: expect.stringContaining('Pass mode: "test" or "live" explicitly'),
      }),
    );

    expect(() =>
      createStripeProvider({
        apiKey: "custom_stripe_key_123",
        webhookSecret: WEBHOOK_SECRET,
        mode: "test",
      }),
    ).not.toThrow();

    expect(() =>
      createStripeProvider({
        apiKey: "custom_stripe_key_123",
        webhookSecret: WEBHOOK_SECRET,
        mode: "live",
      }),
    ).not.toThrow();
  });

  it("resumes a scheduled-cancel subscription, forwards explicit Idempotency-Key only when provided, and validates errors", async () => {
    const seen: Array<{ method: string; path: string; key: string | null; body: string | null }> =
      [];
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body instanceof URLSearchParams ? init.body.toString() : null;
      seen.push({ method, path: url.pathname, key: headers.get("Idempotency-Key"), body });

      if (url.pathname === "/v1/subscriptions/sub_resume_missing") {
        return jsonResponse({ status: "active", cancel_at_period_end: false, livemode: false });
      }
      return new Response(
        JSON.stringify({
          id: "sub_resume_1",
          customer: "cus_resume_1",
          status: "active",
          cancel_at_period_end: false,
          current_period_end: FIXED_NOW_SEC + 86400,
          livemode: false,
          metadata: { plan: "pro" },
        }),
        {
          status: 200,
          headers: { "Content-Type": "application/json", "stripe-request-id": "req_resume_1" },
        },
      );
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    const resumedDefault = await stripe.resumeSubscription({ subscriptionId: "sub_resume_1" });
    expect(resumedDefault.subscriptionId).toBe("sub_resume_1");
    expect(resumedDefault.status).toBe("active");
    expect(resumedDefault.cancelAtPeriodEnd).toBe(false);
    expect(resumedDefault.requestId).toBe("req_resume_1");

    const resumedWithKey = await stripe.resumeSubscription({
      subscriptionId: "sub_resume_1",
      idempotencyKey: "explicit-resume-key",
    });
    expect(resumedWithKey.cancelAtPeriodEnd).toBe(false);

    expect(seen).toEqual([
      {
        method: "POST",
        path: "/v1/subscriptions/sub_resume_1",
        key: null,
        body: "cancel_at_period_end=false",
      },
      {
        method: "POST",
        path: "/v1/subscriptions/sub_resume_1",
        key: "explicit-resume-key",
        body: "cancel_at_period_end=false",
      },
    ]);

    await expect(stripe.resumeSubscription({ subscriptionId: "   " })).rejects.toMatchObject({
      code: "validation",
      provider: "stripe",
    });
    await expect(
      stripe.resumeSubscription({
        subscriptionId: "sub_resume_1",
        idempotencyKey: "k".repeat(256),
      }),
    ).rejects.toMatchObject({
      code: "validation",
      provider: "stripe",
    });
    await expect(
      stripe.resumeSubscription({ subscriptionId: "sub_resume_missing" }),
    ).rejects.toMatchObject({
      code: "provider_error",
      provider: "stripe",
    });
  });

  it("updates subscription via auto-resolved single item, skips GET with explicit item or metadata-only, and validates edge cases", async () => {
    const calls: Array<{
      method: string;
      path: string;
      key: string | null;
      body: URLSearchParams | null;
    }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = init?.body instanceof URLSearchParams ? init.body : null;
      calls.push({ method, path: url.pathname, key: headers.get("Idempotency-Key"), body });

      if (method === "GET" && url.pathname === "/v1/subscriptions/sub_single_1") {
        return jsonResponse({
          id: "sub_single_1",
          status: "active",
          items: { data: [{ id: "si_auto_1", price: { id: "price_basic" } }] },
          livemode: false,
        });
      }
      if (method === "GET" && url.pathname === "/v1/subscriptions/sub_multi_1") {
        return jsonResponse({
          id: "sub_multi_1",
          status: "active",
          items: { data: [{ id: "si_1" }, { id: "si_2" }] },
          livemode: false,
        });
      }
      if (method === "GET" && url.pathname === "/v1/subscriptions/sub_empty_items") {
        return jsonResponse({
          id: "sub_empty_items",
          status: "active",
          items: { data: [] },
          livemode: false,
        });
      }
      if (method === "POST" && url.pathname === "/v1/subscriptions/sub_missing_id") {
        return jsonResponse({ status: "active", livemode: false });
      }
      if (method === "POST") {
        const subId = url.pathname.split("/").pop() ?? "sub_unknown";
        return new Response(
          JSON.stringify({
            id: subId,
            customer: "cus_upd_1",
            status: "active",
            cancel_at_period_end: false,
            items: {
              data: [
                {
                  id: body?.get("items[0][id]") ?? "si_auto_1",
                  price: {
                    id: body?.get("items[0][price]") ?? "price_pro",
                    recurring: { interval: "month", interval_count: 1 },
                  },
                },
              ],
            },
            metadata: {
              ...(body?.get("metadata[tier]") ? { tier: body.get("metadata[tier]") } : {}),
              ...(body?.get("metadata[note]") ? { note: body.get("metadata[note]") } : {}),
            },
            livemode: false,
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "stripe-request-id": "req_upd_1" },
          },
        );
      }
      throw new Error(`Unexpected Stripe request: ${method} ${url.pathname}`);
    });

    const stripe = createStripeProvider({
      apiKey: TEST_KEY,
      webhookSecret: WEBHOOK_SECRET,
      fetch: fetchMock,
    });

    // 1. Auto-resolves single item via GET and sends atomic POST with price + quantity + proration_behavior + metadata
    const autoUpdated = await stripe.updateSubscription({
      subscriptionId: "sub_single_1",
      productId: "price_pro_yearly",
      quantity: 5,
      prorationBehavior: "always_invoice",
      metadata: { tier: "enterprise" },
      idempotencyKey: "explicit-update-key",
    });
    expect(autoUpdated.subscriptionId).toBe("sub_single_1");
    expect(autoUpdated.productId).toBe("price_pro_yearly");
    expect(autoUpdated.metadata).toEqual({ tier: "enterprise" });
    expect(autoUpdated.requestId).toBe("req_upd_1");

    expect(calls[0]?.method).toBe("GET");
    expect(calls[0]?.path).toBe("/v1/subscriptions/sub_single_1");
    expect(calls[1]?.method).toBe("POST");
    expect(calls[1]?.path).toBe("/v1/subscriptions/sub_single_1");
    expect(calls[1]?.key).toBe("explicit-update-key");
    expect(calls[1]?.body?.get("items[0][id]")).toBe("si_auto_1");
    expect(calls[1]?.body?.get("items[0][price]")).toBe("price_pro_yearly");
    expect(calls[1]?.body?.get("items[0][quantity]")).toBe("5");
    expect(calls[1]?.body?.get("proration_behavior")).toBe("always_invoice");
    expect(calls[1]?.body?.get("metadata[tier]")).toBe("enterprise");

    // 2. Skips GET when explicit subscriptionItemId is passed
    const callsBeforeExplicit = calls.length;
    await stripe.updateSubscription({
      subscriptionId: "sub_multi_1",
      subscriptionItemId: "si_2",
      productId: "price_addon_v2",
      prorationBehavior: "none",
    });
    expect(calls.length).toBe(callsBeforeExplicit + 1);
    expect(calls[callsBeforeExplicit]?.method).toBe("POST");
    expect(calls[callsBeforeExplicit]?.key).toBeNull();
    expect(calls[callsBeforeExplicit]?.body?.get("items[0][id]")).toBe("si_2");
    expect(calls[callsBeforeExplicit]?.body?.get("items[0][price]")).toBe("price_addon_v2");
    expect(calls[callsBeforeExplicit]?.body?.get("items[0][quantity]")).toBeNull();
    expect(calls[callsBeforeExplicit]?.body?.get("proration_behavior")).toBe("none");

    // 3. Skips GET when only metadata is updated (and sends no items)
    const callsBeforeMeta = calls.length;
    await stripe.updateSubscription({
      subscriptionId: "sub_meta_only",
      metadata: { note: "vip" },
    });
    expect(calls.length).toBe(callsBeforeMeta + 1);
    expect(calls[callsBeforeMeta]?.method).toBe("POST");
    expect(calls[callsBeforeMeta]?.body?.get("items[0][id]")).toBeNull();
    expect(calls[callsBeforeMeta]?.body?.get("metadata[note]")).toBe("vip");

    // 4. Rejects multi-item subscription without explicit subscriptionItemId (validation)
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_multi_1",
        quantity: 3,
      }),
    ).rejects.toMatchObject({
      code: "validation",
      provider: "stripe",
      message: expect.stringContaining("subscriptionItemId"),
    });

    // 5. Rejects 0-item subscription (provider_error) and missing POST response id (provider_error)
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_empty_items",
        quantity: 2,
      }),
    ).rejects.toMatchObject({
      code: "provider_error",
      provider: "stripe",
    });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_missing_id",
        metadata: { note: "x" },
      }),
    ).rejects.toMatchObject({
      code: "provider_error",
      provider: "stripe",
    });

    // 6. Client-side validation errors (no HTTP calls made)
    const callsBeforeValidation = calls.length;
    await expect(
      stripe.updateSubscription({ subscriptionId: "", metadata: { a: "1" } }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({ subscriptionId: "sub_single_1" }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_single_1",
        productId: "price_pro",
        prorationBehavior: "invalid_mode" as never,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_single_1",
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_single_1",
        quantity: 1.5,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_single_1",
        productId: "   ",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      stripe.updateSubscription({
        subscriptionId: "sub_single_1",
        metadata: { bad: 123 } as never,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    expect(calls.length).toBe(callsBeforeValidation);
  });
});
