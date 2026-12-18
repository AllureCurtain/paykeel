import { type NormalizedWebhookEvent, PaymentError } from "@paykeel/core";
import { describe, expect, it, vi } from "vitest";
import {
  createHonoWebhookHandler,
  createNextWebhookHandler,
  createTanStackWebhookHandler,
  createWebhookHandler,
} from "../src/index.js";

const LOCAL_URL = "http://localhost:8787/webhooks/test";

function makeEvent(provider: string): NormalizedWebhookEvent {
  return {
    eventId: "evt_1",
    provider,
    type: "payment.succeeded",
    occurredAt: "2026-12-16T00:00:00.000Z",
    orderId: "ord_1",
    metadata: {},
    raw: {},
  };
}

describe("@paykeel/adapters", () => {
  it("rejects non-POST methods with 405 and returns provider-specific success ACKs", async () => {
    const onEvent = vi.fn();

    const stripeHandler = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
      onEvent,
    });

    const getRes = await stripeHandler(new Request(LOCAL_URL, { method: "GET" }));
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("Allow")).toBe("POST");
    expect(onEvent).not.toHaveBeenCalled();

    const stripeRes = await stripeHandler(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(stripeRes.status).toBe(200);
    expect(await stripeRes.json()).toEqual({ received: true });
    expect(onEvent).toHaveBeenCalledTimes(1);

    const alipayHandler = createWebhookHandler({
      provider: {
        name: "alipay",
        verifyAndParseWebhook: async () => makeEvent("alipay"),
      },
      onEvent,
    });
    const alipayRes = await alipayHandler(new Request(LOCAL_URL, { method: "POST", body: "" }));
    expect(alipayRes.status).toBe(200);
    expect(await alipayRes.text()).toBe("success");
    expect(onEvent).toHaveBeenCalledTimes(2);
  });

  it("maps signature_invalid to 400, isolates onError throws, and ACKs unsupported events with 200", async () => {
    const onError = vi.fn(() => {
      throw new Error("logger failure");
    });

    const badSigHandler = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "signature_invalid",
            provider: "stripe",
            message: "bad signature",
          });
        },
      },
      onEvent: vi.fn(),
      onError,
    });
    const badRes = await badSigHandler(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(badRes.status).toBe(400);
    expect(onError).toHaveBeenCalledTimes(1);

    const ignoredHandler = createWebhookHandler({
      provider: {
        name: "alipay",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "unsupported",
            provider: "alipay",
            message: "ignored event",
          });
        },
      },
      onEvent: vi.fn(),
    });
    const ignoredRes = await ignoredHandler(new Request(LOCAL_URL, { method: "POST", body: "" }));
    expect(ignoredRes.status).toBe(200);
    expect(await ignoredRes.text()).toBe("success");
  });

  it("supports Hono, TanStack Start, and Next.js structural contexts", async () => {
    const provider = {
      name: "creem",
      verifyAndParseWebhook: async () => makeEvent("creem"),
    };
    const onEvent = vi.fn();

    const hono = createHonoWebhookHandler({ provider, onEvent });
    const honoRes = await hono({
      req: { raw: new Request(LOCAL_URL, { method: "POST", body: "{}" }) },
    });
    expect(honoRes.status).toBe(200);

    const tanstack = createTanStackWebhookHandler({ provider, onEvent });
    const tsRes = await tanstack({
      request: new Request(LOCAL_URL, { method: "POST", body: "{}" }),
    });
    expect(tsRes.status).toBe(200);

    const next = createNextWebhookHandler({ provider, onEvent });
    const nextRes = await next(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(nextRes.status).toBe(200);

    expect(onEvent).toHaveBeenCalledTimes(3);
  });

  it("returns WeChat APIv3 SUCCESS/FAIL bodies and sanitizes public error responses while preserving onError details", async () => {
    const capturedErrors: unknown[] = [];
    const onIgnored = vi.fn();

    const wechatOk = createWebhookHandler({
      provider: {
        name: "wechat",
        verifyAndParseWebhook: async () => makeEvent("wechat"),
      },
      onEvent: vi.fn(),
    });
    const okRes = await wechatOk(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ code: "SUCCESS", message: "OK" });

    const sensitiveMessage =
      "Expected mchId=1900000109 appId=wx_secret_123 serial=PUB_KEY_ID_PRIVATE_999";
    const wechatFail = createWebhookHandler({
      provider: {
        name: "wechat",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "validation",
            provider: "wechat",
            message: sensitiveMessage,
          });
        },
      },
      onEvent: vi.fn(),
      onError: (err) => {
        capturedErrors.push(err);
      },
    });
    const failRes = await wechatFail(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(failRes.status).toBe(400);
    const failBody = (await failRes.json()) as { code: string; message: string };
    expect(failBody).toEqual({ code: "FAIL", message: "Invalid webhook payload." });
    expect(JSON.stringify(failBody)).not.toContain("1900000109");
    expect(JSON.stringify(failBody)).not.toContain("wx_secret_123");
    expect(JSON.stringify(failBody)).not.toContain("PUB_KEY_ID_PRIVATE_999");
    expect(capturedErrors).toHaveLength(1);
    expect((capturedErrors[0] as PaymentError).message).toBe(sensitiveMessage);

    // onEvent throwing -> HTTP 500 with sanitized public response
    const stripeThrow = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
      onEvent: async () => {
        throw new Error("postgres connection string leaked://secret");
      },
    });
    const throwRes = await stripeThrow(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(throwRes.status).toBe(500);
    const throwBody = (await throwRes.json()) as {
      received: boolean;
      code: string;
      message: string;
    };
    expect(throwBody).toEqual({
      received: false,
      code: "internal_error",
      message: "Webhook processing failed.",
    });

    // Ignored event invokes onIgnored and returns WeChat SUCCESS ACK
    const wechatIgnored = createWebhookHandler({
      provider: {
        name: "wechat",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "unsupported",
            provider: "wechat",
            message: "Unhandled event",
          });
        },
      },
      onEvent: vi.fn(),
      onIgnored,
    });
    const ignoredRes = await wechatIgnored(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(ignoredRes.status).toBe(200);
    expect(await ignoredRes.json()).toEqual({ code: "SUCCESS", message: "OK" });
    expect(onIgnored).toHaveBeenCalledTimes(1);

    // Custom errorResponse applies to 405 Method Not Allowed as well
    const customHandler = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
      onEvent: vi.fn(),
      errorResponse: (_err, status) => new Response(`custom:${status}`, { status }),
      successResponse: (evt) => new Response(`ok:${evt.eventId}`, { status: 202 }),
    });
    const custom405 = await customHandler(new Request(LOCAL_URL, { method: "DELETE" }));
    expect(custom405.status).toBe(405);
    expect(await custom405.text()).toBe("custom:405");
    const custom202 = await customHandler(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
    expect(custom202.status).toBe(202);
    expect(await custom202.text()).toBe("ok:evt_1");

    // Alipay error -> plain-text "failure"; unauthorized/forbidden/provider_error status mappings
    const alipayFail = createWebhookHandler({
      provider: {
        name: "alipay",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "signature_invalid",
            provider: "alipay",
            message: "RSA2 mismatch",
          });
        },
      },
      onEvent: vi.fn(),
    });
    const alipayFailRes = await alipayFail(new Request(LOCAL_URL, { method: "POST", body: "" }));
    expect(alipayFailRes.status).toBe(400);
    expect(await alipayFailRes.text()).toBe("failure");

    for (const [code, expectedStatus, expectedMsg] of [
      ["unauthorized", 401, "Unauthorized."],
      ["forbidden", 403, "Forbidden."],
      ["provider_error", 500, "Webhook processing failed."],
    ] as const) {
      const h = createWebhookHandler({
        provider: {
          name: "creem",
          verifyAndParseWebhook: async () => {
            throw new PaymentError({ code, provider: "creem", message: "internal detail" });
          },
        },
        onEvent: vi.fn(),
      });
      const r = await h(new Request(LOCAL_URL, { method: "POST", body: "{}" }));
      expect(r.status).toBe(expectedStatus);
      expect(await r.json()).toEqual({ received: false, code, message: expectedMsg });
    }
  });
});
