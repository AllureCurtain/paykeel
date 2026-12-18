import { extractRawWebhook, type NormalizedWebhookEvent, PaymentError } from "@paykeel/core";
import { attachProviderMaxWebhookBodyBytes } from "@paykeel/core/internal";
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

  it("never routes ignored (unsupported) events through errorResponse and enforces maxBodyBytes with HTTP 413", async () => {
    const errorResponseSpy = vi.fn(
      (_err: unknown, status: number) => new Response(`err:${status}`, { status }),
    );

    // Ignored Alipay event MUST still return plain-text "success" even when custom errorResponse is configured
    const alipayIgnored = createWebhookHandler({
      provider: {
        name: "alipay",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "unsupported",
            provider: "alipay",
            message: "WAIT_BUYER_PAY ignored",
          });
        },
      },
      onEvent: vi.fn(),
      errorResponse: errorResponseSpy,
    });
    const ignoredRes = await alipayIgnored(new Request(LOCAL_URL, { method: "POST", body: "" }));
    expect(ignoredRes.status).toBe(200);
    expect(await ignoredRes.text()).toBe("success");
    expect(errorResponseSpy).not.toHaveBeenCalled();

    // Custom ignoredResponse explicitly overrides ignored ACK when provided
    const customIgnored = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({
            code: "unsupported",
            provider: "stripe",
            message: "ignored",
          });
        },
      },
      onEvent: vi.fn(),
      ignoredResponse: (err) => new Response(`ack:${err.code}`, { status: 200 }),
    });
    const customIgnoredRes = await customIgnored(
      new Request(LOCAL_URL, { method: "POST", body: "{}" }),
    );
    expect(customIgnoredRes.status).toBe(200);
    expect(await customIgnoredRes.text()).toBe("ack:unsupported");

    // Cross-realm branded PaymentError with code === "unsupported" is recognized as ignored (200)
    const crossRealmIgnored = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => {
          throw {
            [Symbol.for("paykeel.PaymentError")]: true,
            code: "unsupported",
            message: "cross-realm ignored",
          };
        },
      },
      onEvent: vi.fn(),
    });
    const crossRealmRes = await crossRealmIgnored(
      new Request(LOCAL_URL, { method: "POST", body: "{}" }),
    );
    expect(crossRealmRes.status).toBe(200);
    expect(await crossRealmRes.json()).toEqual({ received: true });

    // Oversized Content-Length rejects immediately with HTTP 413 without calling provider
    const verifySpy = vi.fn(async () => makeEvent("stripe"));
    const cappedStripe = createWebhookHandler({
      provider: { name: "stripe", verifyAndParseWebhook: verifySpy },
      onEvent: vi.fn(),
      maxBodyBytes: 32,
    });
    const cl413 = await cappedStripe(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": "256" },
        body: "x".repeat(256),
      }),
    );
    expect(cl413.status).toBe(413);
    expect(await cl413.json()).toEqual({
      received: false,
      code: "payload_too_large",
      message: "Webhook payload too large.",
    });
    expect(verifySpy).not.toHaveBeenCalled();

    // Oversized streaming body (without Content-Length) also rejects with HTTP 413
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        controller.close();
      },
    });
    const stream413 = await cappedStripe(
      new Request(LOCAL_URL, {
        method: "POST",
        body: bigStream,
        duplex: "half",
      } as RequestInit),
    );
    expect(stream413.status).toBe(413);
    expect(verifySpy).not.toHaveBeenCalled();

    // WeChat 413 uses { code: "FAIL", message: "Webhook payload too large." }
    const cappedWechat = createWebhookHandler({
      provider: { name: "wechat", verifyAndParseWebhook: vi.fn(async () => makeEvent("wechat")) },
      onEvent: vi.fn(),
      maxBodyBytes: 16,
    });
    const wx413 = await cappedWechat(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": "64" },
        body: "x".repeat(64),
      }),
    );
    expect(wx413.status).toBe(413);
    expect(await wx413.json()).toEqual({ code: "FAIL", message: "Webhook payload too large." });

    // Invalid maxBodyBytes rejected at creation time
    expect(() =>
      createWebhookHandler({
        provider: { name: "stripe", verifyAndParseWebhook: verifySpy },
        onEvent: vi.fn(),
        maxBodyBytes: -10,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));
  });

  it("coordinates maxBodyBytes cleanly between adapter and provider without double-capping above 1 MiB", async () => {
    const bigPayload = "a".repeat(1_100_000); // > 1 MiB default

    // Provider using default 1 MiB extractRawWebhook() should still accept > 1 MiB when adapter raises or disables maxBodyBytes
    const providerWithDefaultCap = {
      name: "stripe",
      verifyAndParseWebhook: async (input: Request | { headers: Headers; rawBody: Uint8Array }) => {
        const extracted = await extractRawWebhook(input, "stripe");
        expect(extracted.rawBytes.byteLength).toBe(bigPayload.length);
        return makeEvent("stripe");
      },
    };

    const raisedHandler = createWebhookHandler({
      provider: providerWithDefaultCap,
      onEvent: vi.fn(),
      maxBodyBytes: 1_500_000,
    });
    const raisedRes = await raisedHandler(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": String(bigPayload.length) },
        body: bigPayload,
      }),
    );
    expect(raisedRes.status).toBe(200);

    const unlimitedHandler = createWebhookHandler({
      provider: providerWithDefaultCap,
      onEvent: vi.fn(),
      maxBodyBytes: 0,
    });
    const unlimitedRes = await unlimitedHandler(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": String(bigPayload.length) },
        body: bigPayload,
      }),
    );
    expect(unlimitedRes.status).toBe(200);

    // Provider configured with its own > 1 MiB cap is honored when adapter omits maxBodyBytes
    const raisedProvider = attachProviderMaxWebhookBodyBytes(
      {
        name: "stripe",
        verifyAndParseWebhook: async (
          input: Request | { headers: Headers; rawBody: Uint8Array },
        ) => {
          await extractRawWebhook(input, { provider: "stripe", maxBodyBytes: 1_500_000 });
          return makeEvent("stripe");
        },
      },
      1_500_000,
    );
    const defaultAdapterForRaisedProvider = createWebhookHandler({
      provider: raisedProvider,
      onEvent: vi.fn(),
    });
    const providerRaisedRes = await defaultAdapterForRaisedProvider(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": String(bigPayload.length) },
        body: bigPayload,
      }),
    );
    expect(providerRaisedRes.status).toBe(200);

    // Provider configured with smaller cap (64 bytes) enforces 413 in Content-Length pre-check
    const tinyProvider = attachProviderMaxWebhookBodyBytes(
      {
        name: "stripe",
        verifyAndParseWebhook: vi.fn(async () => makeEvent("stripe")),
      },
      64,
    );
    const tinyHandler = createWebhookHandler({
      provider: tinyProvider,
      onEvent: vi.fn(),
    });
    const tinyRes = await tinyHandler(
      new Request(LOCAL_URL, {
        method: "POST",
        headers: { "content-length": "128" },
        body: "x".repeat(128),
      }),
    );
    expect(tinyRes.status).toBe(413);
    expect(tinyProvider.verifyAndParseWebhook).not.toHaveBeenCalled();

    // Isolated onIgnored throw still ACKs 200 and mid-stream network_error returns 500
    const brokenStreamHandler = createWebhookHandler({
      provider: providerWithDefaultCap,
      onEvent: vi.fn(),
      maxBodyBytes: 1024,
    });
    const brokenStreamRes = await brokenStreamHandler(
      new Request(LOCAL_URL, {
        method: "POST",
        body: new ReadableStream({
          pull() {
            throw new Error("stream dropped");
          },
        }),
        duplex: "half",
      } as RequestInit),
    );
    expect(brokenStreamRes.status).toBe(500);

    const throwingIgnored = createWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async () => {
          throw new PaymentError({ code: "unsupported", provider: "stripe", message: "skip" });
        },
      },
      onEvent: vi.fn(),
      onIgnored: () => {
        throw new Error("metrics sink offline");
      },
    });
    expect(
      (await throwingIgnored(new Request(LOCAL_URL, { method: "POST", body: "{}" }))).status,
    ).toBe(200);
  });
});
