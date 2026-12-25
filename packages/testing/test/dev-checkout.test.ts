import type { NormalizedWebhookEvent } from "@paykeel/core";
import { describe, expect, it } from "vitest";
import { createWebhookHandler } from "../../adapters/src/index.js";
import { createMockCheckoutServer, MockProvider } from "../src/index.js";

describe("@paykeel/testing — createMockCheckoutServer local visual checkout simulator", () => {
  it("renders HTML checkout with strict XSS escaping, security headers, and blocks javascript: URLs", async () => {
    const provider = new MockProvider({
      checkoutBaseUrl: "/api/dev/paykeel",
    });

    const session = await provider.createCheckout({
      orderId: "ord_xss_1",
      money: { amount: 2599, currency: "USD" },
      subject: '<script>alert("xss")</script> & Pro Plan',
      successUrl: "javascript:alert(1)",
      cancelUrl: "data:text/html,<script>alert(2)</script>",
      metadata: {
        note: '<img src=x onerror="alert(3)">',
      },
    });

    expect(session.checkoutUrl).toBe("/api/dev/paykeel/checkout/ord_xss_1");

    const handler = createMockCheckoutServer({ provider });
    const res = await handler(
      new Request("http://localhost:3000/api/dev/paykeel/checkout/ord_xss_1"),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("x-robots-tag")).toBe("noindex");
    expect(res.headers.get("content-security-policy")).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
    );

    const html = await res.text();
    expect(html).toContain("Paykeel Dev Mock Checkout");
    expect(html).toContain("$25.99");
    expect(html).toContain("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt; &amp; Pro Plan");
    expect(html).toContain("&lt;img src=x onerror=&quot;alert(3)&quot;&gt;");
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("javascript:alert(1)");
    expect(html).not.toContain("data:text/html");

    // Submitting complete with redirect=1 must NOT redirect to javascript:alert(1)
    const completeRes = await handler(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_xss_1", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "action=complete&redirect=1",
      }),
    );
    expect(completeRes.status).toBe(303);
    expect(completeRes.headers.get("location")).toBe("/api/dev/paykeel/checkout/ord_xss_1");
  });

  it("runs complete -> signed webhook ACK -> idempotent replay -> refund -> dispute -> fraud loop", async () => {
    const baseMs = Date.parse("2026-12-24T15:00:00.000Z");
    const provider = new MockProvider({
      name: "mock",
      webhookSecret: "whsec_dev_checkout_loop",
      checkoutBaseUrl: "http://localhost:3000/api/dev/paykeel",
      now: () => baseMs,
    });

    const receivedEvents: NormalizedWebhookEvent[] = [];
    const seenEventIds = new Set<string>();
    const webhookHandler = createWebhookHandler({
      provider,
      onEvent(event) {
        receivedEvents.push(event);
        seenEventIds.add(event.eventId);
      },
    });

    const devCheckout = createMockCheckoutServer({
      provider,
      webhookUrl: "http://localhost:3000/api/webhooks/pay/mock",
      onWebhookRequest: webhookHandler,
    });

    await provider.createCheckout({
      orderId: "ord_loop_1",
      money: { amount: 5000, currency: "USD" },
      subject: "Full Loop Plan",
      successUrl: "https://app.local/thanks?order=ord_loop_1",
      cancelUrl: "https://app.local/cart",
      metadata: { userId: "usr_7" },
    });

    // 1. Complete via JSON API
    const completeRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_loop_1", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ action: "complete" }),
      }),
    );
    expect(completeRes.status).toBe(200);
    const completeJson = (await completeRes.json()) as {
      ok: boolean;
      action: string;
      order: { status: string };
      event: NormalizedWebhookEvent;
      delivery: {
        status: number;
        ok: boolean;
        eventId: string;
        eventType: string;
        replayed: boolean;
      };
    };
    expect(completeJson.ok).toBe(true);
    expect(completeJson.order.status).toBe("succeeded");
    expect(completeJson.delivery.status).toBe(200);
    expect(completeJson.delivery.ok).toBe(true);
    expect(completeJson.delivery.eventType).toBe("payment.succeeded");
    expect(completeJson.delivery.replayed).toBe(false);
    expect(receivedEvents).toHaveLength(1);
    expect(receivedEvents[0]!.eventId).toBe(completeJson.event.eventId);

    // 2. Replay sends identical eventId (idempotency check)
    const replayRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_loop_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "replay" }),
      }),
    );
    expect(replayRes.status).toBe(200);
    const replayJson = (await replayRes.json()) as {
      event: NormalizedWebhookEvent;
      delivery: { status: number; eventId: string; replayed: boolean };
    };
    expect(replayJson.event.eventId).toBe(completeJson.event.eventId);
    expect(replayJson.delivery.eventId).toBe(completeJson.event.eventId);
    expect(replayJson.delivery.replayed).toBe(true);
    expect(replayJson.delivery.status).toBe(200);
    expect(receivedEvents).toHaveLength(2);
    expect(seenEventIds.size).toBe(1);

    // 3. Full refund
    const refundRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_loop_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "refund" }),
      }),
    );
    expect(refundRes.status).toBe(200);
    const refundJson = (await refundRes.json()) as {
      order: { status: string; refundedAmount: number };
      event: NormalizedWebhookEvent;
      delivery: { status: number; eventType: string };
    };
    expect(refundJson.order.status).toBe("refunded");
    expect(refundJson.order.refundedAmount).toBe(5000);
    expect(refundJson.event.type).toBe("refund.succeeded");
    expect(refundJson.delivery.status).toBe(200);

    // 4. Dispute created
    const disputeRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_loop_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "dispute" }),
      }),
    );
    expect(disputeRes.status).toBe(200);
    const disputeJson = (await disputeRes.json()) as {
      event: NormalizedWebhookEvent;
      delivery: { status: number; eventType: string };
    };
    expect(disputeJson.event.type).toBe("dispute.created");
    expect(disputeJson.delivery.status).toBe(200);

    // 5. Fraud warning
    const fraudRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/action/ord_loop_1", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "fraud" }),
      }),
    );
    expect(fraudRes.status).toBe(200);
    const fraudJson = (await fraudRes.json()) as {
      event: NormalizedWebhookEvent;
      delivery: { status: number; eventType: string };
    };
    expect(fraudJson.event.type).toBe("fraud.warning");
    expect(fraudJson.delivery.status).toBe(200);
    expect(receivedEvents).toHaveLength(5);

    // 6. HTML page reflects updated status + last webhook delivery
    const htmlRes = await devCheckout(
      new Request("http://localhost:3000/api/dev/paykeel/checkout/ord_loop_1"),
    );
    const html = await htmlRes.text();
    expect(html).toContain("fraud.warning");
    expect(html).toContain(fraudJson.event.eventId);
    expect(html).toContain("https://app.local/thanks?order=ord_loop_1");
  });

  it("supports fail, expire, JSON polling, safe 303 redirects, custom fetch, and error statuses", async () => {
    const provider = new MockProvider({
      webhookSecret: "whsec_dev_fetch",
    });

    const fetchedUrls: string[] = [];
    const customFetch = async (input: string | URL | Request): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input);
      fetchedUrls.push(req.url);
      const evt = await provider.verifyAndParseWebhook(req);
      return new Response(JSON.stringify({ ack: evt.type }), { status: 200 });
    };

    const devCheckout = createMockCheckoutServer({
      provider,
      basePath: "/dev-pay/",
      webhookUrl: "https://hooks.local/paykeel",
      fetch: customFetch,
    });

    // Order 1: complete with redirect=1 -> 303 to safe successUrl
    await provider.createCheckout({
      orderId: "ord_redir_ok",
      money: { amount: 1500, currency: "USD" },
      subject: "Redirect Order",
      successUrl: "https://shop.local/success",
      cancelUrl: "https://shop.local/cancel",
    });
    const okRedir = await devCheckout(
      new Request("http://localhost:3000/dev-pay/action/ord_redir_ok", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "action=complete&redirect=1",
      }),
    );
    expect(okRedir.status).toBe(303);
    expect(okRedir.headers.get("location")).toBe("https://shop.local/success");
    expect(fetchedUrls).toEqual(["https://hooks.local/paykeel"]);

    // JSON polling endpoint returns order, checkout, and lastDelivery
    const pollRes = await devCheckout(
      new Request("http://localhost:3000/dev-pay/api/orders/ord_redir_ok"),
    );
    expect(pollRes.status).toBe(200);
    expect(pollRes.headers.get("cache-control")).toBe("no-store");
    const pollJson = (await pollRes.json()) as {
      order: { status: string };
      checkout: { subject: string };
      lastDelivery: { status: number; eventType: string; responseBody: string };
    };
    expect(pollJson.order.status).toBe("succeeded");
    expect(pollJson.checkout.subject).toBe("Redirect Order");
    expect(pollJson.lastDelivery.status).toBe(200);
    expect(pollJson.lastDelivery.eventType).toBe("payment.succeeded");
    expect(pollJson.lastDelivery.responseBody).toContain("payment.succeeded");

    // Order 2: fail with redirect=1 -> 303 to safe cancelUrl
    await provider.createCheckout({
      orderId: "ord_fail_flow",
      money: { amount: 900, currency: "USD" },
      subject: "Fail Flow",
      cancelUrl: "https://shop.local/cancelled",
    });
    const failRedir = await devCheckout(
      new Request("http://localhost:3000/dev-pay/action/ord_fail_flow", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "action=fail&redirect=1",
      }),
    );
    expect(failRedir.status).toBe(303);
    expect(failRedir.headers.get("location")).toBe("https://shop.local/cancelled");
    expect((await provider.getOrder({ orderId: "ord_fail_flow" })).status).toBe("failed");

    // Order 3: expire via JSON
    await provider.createCheckout({
      orderId: "ord_expire_flow",
      money: { amount: 700, currency: "USD" },
      subject: "Expire Flow",
    });
    const expireRes = await devCheckout(
      new Request("http://localhost:3000/dev-pay/action/ord_expire_flow", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "expire" }),
      }),
    );
    expect(expireRes.status).toBe(200);
    expect((await provider.getOrder({ orderId: "ord_expire_flow" })).status).toBe("closed");

    // Error cases: 404 unknown order (HTML + JSON), 400 invalid action, 409 conflict on replay before event
    const missingHtml = await devCheckout(
      new Request("http://localhost:3000/dev-pay/checkout/ord_does_not_exist"),
    );
    expect(missingHtml.status).toBe(404);

    const missingApi = await devCheckout(
      new Request("http://localhost:3000/dev-pay/api/orders/ord_does_not_exist"),
    );
    expect(missingApi.status).toBe(404);

    const badAction = await devCheckout(
      new Request("http://localhost:3000/dev-pay/action/ord_redir_ok", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "chargeback_magic" }),
      }),
    );
    expect(badAction.status).toBe(400);

    await provider.createCheckout({
      orderId: "ord_no_evt",
      money: { amount: 500, currency: "USD" },
      subject: "No Event Yet",
    });
    const replayConflict = await devCheckout(
      new Request("http://localhost:3000/dev-pay/action/ord_no_evt", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "replay" }),
      }),
    );
    expect(replayConflict.status).toBe(409);

    // Invalid option validation
    expect(() => createMockCheckoutServer({ provider, basePath: "no-leading-slash" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createMockCheckoutServer({ provider, webhookUrl: "javascript:alert(1)" }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
  });
});
