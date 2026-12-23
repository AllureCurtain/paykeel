import { extractRawWebhook, type NormalizedWebhookEvent, PaymentError } from "@paykeel/core";
import { attachProviderMaxWebhookBodyBytes } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import {
  createHonoWebhookHandler,
  createHonoWebhookRouter,
  createNextWebhookHandler,
  createNextWebhookRouter,
  createTanStackWebhookHandler,
  createTanStackWebhookRouter,
  createWebhookHandler,
  createWebhookRouter,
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

  it("dispatches dynamic multi-provider webhook routes across Web Standard, Hono, TanStack Start, and Next.js App Router", async () => {
    expect(() =>
      createWebhookRouter({
        providers: {},
        onEvent: vi.fn(),
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createWebhookRouter({
        providers: null as unknown as Record<
          string,
          { name: string; verifyAndParseWebhook: () => Promise<NormalizedWebhookEvent> }
        >,
        onEvent: vi.fn(),
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createWebhookRouter({
        providers: {
          "   ": { name: "stripe", verifyAndParseWebhook: async () => makeEvent("stripe") },
        },
        onEvent: vi.fn(),
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const seen: string[] = [];
    const providers = {
      stripe: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
      alipay: {
        name: "alipay",
        verifyAndParseWebhook: async () => makeEvent("alipay"),
      },
      wechat: {
        name: "wechat",
        verifyAndParseWebhook: async () => makeEvent("wechat"),
      },
    };

    // Accepts both `{ providers }` router container and plain record map
    const router = createWebhookRouter({
      providers: { providers },
      onEvent: async (evt, _req, key) => {
        seen.push(`${key}:${evt.provider}`);
      },
    });

    // Preserves native ACKs per gateway via trailing URL segment
    const alipayRes = await router(
      new Request("http://localhost:8787/webhooks/alipay", { method: "POST", body: "a=1" }),
    );
    expect(alipayRes.status).toBe(200);
    expect(await alipayRes.text()).toBe("success");

    const wechatRes = await router(
      new Request("http://localhost:8787/webhooks/wechat", { method: "POST", body: "{}" }),
    );
    expect(wechatRes.status).toBe(200);
    expect(await wechatRes.json()).toEqual({ code: "SUCCESS", message: "OK" });

    // Non-POST returns 405 on both matched and unmatched routes
    const getUnknownRes = await router(
      new Request("http://localhost:8787/webhooks/unknown", { method: "GET" }),
    );
    expect(getUnknownRes.status).toBe(405);

    // Root path (no provider segment) or unknown provider segment -> 404 not_found
    const rootRes = await router(new Request("http://localhost:8787/", { method: "POST" }));
    expect(rootRes.status).toBe(404);
    expect(await rootRes.json()).toEqual({
      received: false,
      code: "not_found",
      message: "Unknown webhook provider.",
    });

    const missingRes = await router(
      new Request("http://localhost:8787/webhooks/perpay", { method: "POST", body: "{}" }),
    );
    expect(missingRes.status).toBe(404);
    expect(await missingRes.json()).toEqual({
      received: false,
      code: "not_found",
      message: "Unknown webhook provider.",
    });

    // Custom errorResponse + throwing onError on unknown provider route
    const onErrorSpy = vi.fn(() => {
      throw new Error("sentry down");
    });
    const customRouter = createWebhookRouter({
      providers,
      onEvent: vi.fn(),
      onError: onErrorSpy,
      errorResponse: (_err, status, key) =>
        new Response(`custom:${status}:${key ?? ""}`, { status }),
    });
    const custom404 = await customRouter(
      new Request("http://localhost:8787/webhooks/missing", { method: "POST", body: "{}" }),
    );
    expect(custom404.status).toBe(404);
    expect(await custom404.text()).toBe("custom:404:missing");
    expect(onErrorSpy).toHaveBeenCalledTimes(1);

    // Hono dynamic route wrapper (prefers req.param("provider" | "channel"), falls back to URL tail)
    const honoDefault = createHonoWebhookRouter({
      providers,
      onEvent: async (evt) => {
        seen.push(`hono:${evt.provider}`);
      },
    });
    const honoRes = await honoDefault({
      req: {
        raw: new Request(LOCAL_URL, { method: "POST", body: "{}" }),
        param: (name: string) => (name === "provider" ? "stripe" : undefined),
      },
    });
    expect(honoRes.status).toBe(200);
    expect(await honoRes.json()).toEqual({ received: true });

    const honoUnknownParam = await honoDefault({
      req: {
        raw: new Request(LOCAL_URL, { method: "POST", body: "{}" }),
        param: () => undefined,
      },
    });
    expect(honoUnknownParam.status).toBe(404);

    // TanStack Start dynamic route wrapper
    const tanstackRouter = createTanStackWebhookRouter({
      providers,
      onEvent: async (evt) => {
        seen.push(`tanstack:${evt.provider}`);
      },
    });
    const tanstackRes = await tanstackRouter({
      request: new Request("http://localhost:8787/api/webhooks/alipay", {
        method: "POST",
        body: "a=1",
      }),
    });
    expect(tanstackRes.status).toBe(200);
    expect(await tanstackRes.text()).toBe("success");

    // Next.js App Router dynamic route wrapper
    const nextRouter = createNextWebhookRouter({
      providers,
      onEvent: async (evt) => {
        seen.push(`next:${evt.provider}`);
      },
    });
    const nextRes = await nextRouter(
      new Request("http://localhost:8787/api/webhooks/wechat", { method: "POST", body: "{}" }),
    );
    expect(nextRes.status).toBe(200);
    expect(await nextRes.json()).toEqual({ code: "SUCCESS", message: "OK" });

    expect(seen).toEqual([
      "alipay:alipay",
      "wechat:wechat",
      "hono:stripe",
      "tanstack:alipay",
      "next:wechat",
    ]);
  });

  it("catches thrown errors from resolveProviderKey and routes them through onError and errorResponse", async () => {
    const providers = {
      stripe: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
    };

    const captured: Array<{ error: unknown; key: string | undefined }> = [];
    const paymentErrRouter = createWebhookRouter({
      providers,
      resolveProviderKey: () => {
        throw new PaymentError({
          code: "unauthorized",
          provider: "stripe",
          message: "secret header token=sk_live_leaked",
        });
      },
      onEvent: vi.fn(),
      onError: (error, _req, providerKey) => {
        captured.push({ error, key: providerKey });
      },
    });

    const unauthRes = await paymentErrRouter(
      new Request("http://localhost:8787/api/webhooks/stripe", { method: "POST", body: "{}" }),
    );
    expect(unauthRes.status).toBe(401);
    const unauthBody = (await unauthRes.json()) as {
      received: boolean;
      code: string;
      message: string;
    };
    expect(unauthBody).toEqual({
      received: false,
      code: "unauthorized",
      message: "Unauthorized.",
    });
    expect(JSON.stringify(unauthBody)).not.toContain("sk_live_leaked");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.key).toBeUndefined();

    const genericErrRouter = createWebhookRouter({
      providers,
      resolveProviderKey: () => {
        throw new Error("internal resolver crash://secret");
      },
      onEvent: vi.fn(),
      onError: (error, _req, providerKey) => {
        captured.push({ error, key: providerKey });
      },
    });
    const err500Res = await genericErrRouter(
      new Request("http://localhost:8787/api/webhooks/stripe", { method: "POST", body: "{}" }),
    );
    expect(err500Res.status).toBe(500);
    expect(await err500Res.json()).toEqual({
      received: false,
      code: "internal_error",
      message: "Webhook processing failed.",
    });
    expect(captured).toHaveLength(2);

    const customErrRouter = createWebhookRouter({
      providers,
      resolveProviderKey: () => {
        throw new PaymentError({ code: "validation", message: "bad route param" });
      },
      onEvent: vi.fn(),
      errorResponse: (_error, status, providerKey) =>
        new Response(`resolver:${status}:${providerKey ?? "none"}`, { status }),
    });
    const customRes = await customErrRouter(
      new Request("http://localhost:8787/api/webhooks/stripe", { method: "POST", body: "{}" }),
    );
    expect(customRes.status).toBe(400);
    expect(await customRes.text()).toBe("resolver:400:none");
  });

  it("supports TanStack Start route params and Next.js App Router sync, async, catch-all, and rejected params", async () => {
    const seen: string[] = [];
    const providers = {
      stripe: {
        name: "stripe",
        verifyAndParseWebhook: async () => makeEvent("stripe"),
      },
      alipay: {
        name: "alipay",
        verifyAndParseWebhook: async () => makeEvent("alipay"),
      },
      wechat: {
        name: "wechat",
        verifyAndParseWebhook: async () => makeEvent("wechat"),
      },
    };

    // TanStack Start params.provider and params.channel on non-trailing routes
    const tanstackRouter = createTanStackWebhookRouter({
      providers,
      onEvent: async (evt, _req, key) => {
        seen.push(`ts:${key}:${evt.provider}`);
      },
    });

    const tsProviderRes = await tanstackRouter({
      request: new Request("http://localhost:8787/api/webhooks/stripe/events", {
        method: "POST",
        body: "{}",
      }),
      params: { provider: " stripe " },
    });
    expect(tsProviderRes.status).toBe(200);
    expect(await tsProviderRes.json()).toEqual({ received: true });

    const tsChannelRes = await tanstackRouter({
      request: new Request("http://localhost:8787/api/webhooks/alipay/events", {
        method: "POST",
        body: "a=1",
      }),
      params: { channel: "alipay" },
    });
    expect(tsChannelRes.status).toBe(200);
    expect(await tsChannelRes.text()).toBe("success");

    // Next.js App Router: sync params, Next.js 15 async Promise params, catch-all array params, and rejected params
    const nextErrors: unknown[] = [];
    const nextRouter = createNextWebhookRouter({
      providers,
      onEvent: async (evt, _req, key) => {
        seen.push(`next:${key}:${evt.provider}`);
      },
      onError: (err) => {
        nextErrors.push(err);
      },
    });

    const nextSyncRes = await nextRouter(
      new Request("http://localhost:8787/api/webhooks/stripe/events", {
        method: "POST",
        body: "{}",
      }),
      { params: { provider: "stripe" } },
    );
    expect(nextSyncRes.status).toBe(200);
    expect(await nextSyncRes.json()).toEqual({ received: true });

    const nextAsyncRes = await nextRouter(
      new Request("http://localhost:8787/api/webhooks/alipay/events", {
        method: "POST",
        body: "a=1",
      }),
      { params: Promise.resolve({ channel: " alipay " }) },
    );
    expect(nextAsyncRes.status).toBe(200);
    expect(await nextAsyncRes.text()).toBe("success");

    const nextArrayRes = await nextRouter(
      new Request("http://localhost:8787/api/webhooks/wechat/events", {
        method: "POST",
        body: "{}",
      }),
      { params: Promise.resolve({ provider: ["   ", " wechat ", "events"] }) },
    );
    expect(nextArrayRes.status).toBe(200);
    expect(await nextArrayRes.json()).toEqual({ code: "SUCCESS", message: "OK" });

    // Rejected params Promise is caught and routed to onError + sanitized JSON
    const rejectedRes = await nextRouter(
      new Request("http://localhost:8787/api/webhooks/stripe/events", {
        method: "POST",
        body: "{}",
      }),
      {
        params: Promise.reject(
          new PaymentError({ code: "validation", message: "invalid dynamic segment" }),
        ),
      },
    );
    expect(rejectedRes.status).toBe(400);
    expect(await rejectedRes.json()).toEqual({
      received: false,
      code: "validation",
      message: "Invalid webhook payload.",
    });
    expect(nextErrors).toHaveLength(1);

    // Custom errorResponse when Next.js params Promise rejects
    const customNextRouter = createNextWebhookRouter({
      providers,
      onEvent: vi.fn(),
      errorResponse: (_err, status, key) =>
        new Response(`next-err:${status}:${key ?? "none"}`, { status }),
    });
    const customRejected = await customNextRouter(
      new Request("http://localhost:8787/api/webhooks/stripe/events", {
        method: "POST",
        body: "{}",
      }),
      { params: Promise.reject(new Error("params exploded")) },
    );
    expect(customRejected.status).toBe(500);
    expect(await customRejected.text()).toBe("next-err:500:none");

    expect(seen).toEqual([
      "ts:stripe:stripe",
      "ts:alipay:alipay",
      "next:stripe:stripe",
      "next:alipay:alipay",
      "next:wechat:wechat",
    ]);
  });
});
