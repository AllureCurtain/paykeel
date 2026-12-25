import {
  extractRawWebhook,
  type NormalizedWebhookEvent,
  PaymentError,
  type WebhookInput,
} from "@paykeel/core";
import { attachProviderMaxWebhookBodyBytes } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import {
  createNodeWebhookHandler,
  createNodeWebhookRouter,
  type NodeIncomingMessageLike,
  type NodeServerResponseLike,
} from "../src/index.js";

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function makeEvent(provider: string, eventId = "evt_node_1"): NormalizedWebhookEvent {
  return {
    eventId,
    provider,
    type: "payment.succeeded",
    occurredAt: "2026-12-25T00:00:00.000Z",
    orderId: "ord_node_1",
    metadata: {},
    raw: {},
  };
}

async function computeHmacHex(secret: string, rawBytes: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, rawBytes.slice().buffer);
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function createFakeNodeRequest(opts: {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers?: Record<string, string | readonly string[] | undefined>;
  params?: Record<string, string | undefined>;
  chunks?: ReadonlyArray<Uint8Array | string>;
  rawBody?: Uint8Array | ArrayBuffer | string;
  body?: unknown;
  readableEnded?: boolean;
  onIterate?: () => void;
  destroy?: (error?: Error) => void;
}): NodeIncomingMessageLike {
  const chunks = opts.chunks ?? [];
  return {
    method: opts.method ?? "POST",
    url: opts.url ?? "/webhooks/test",
    originalUrl: opts.originalUrl,
    headers: opts.headers ?? {},
    params: opts.params,
    rawBody: opts.rawBody,
    body: opts.body,
    readableEnded: opts.readableEnded,
    destroy: opts.destroy,
    async *[Symbol.asyncIterator]() {
      opts.onIterate?.();
      for (const chunk of chunks) {
        yield chunk;
      }
    },
  };
}

interface FakeNodeResponse extends NodeServerResponseLike {
  headers: Map<string, string | readonly string[]>;
  bodyBytes: Uint8Array;
  text(): string;
  json(): unknown;
}

function createFakeNodeResponse(): FakeNodeResponse {
  const headers = new Map<string, string | readonly string[]>();
  const res: FakeNodeResponse = {
    statusCode: 200,
    headers,
    bodyBytes: new Uint8Array(0),
    setHeader(name: string, value: string | readonly string[]) {
      headers.set(name.toLowerCase(), value);
      return res;
    },
    end(chunk?: Uint8Array | string) {
      if (chunk instanceof Uint8Array) {
        res.bodyBytes = chunk;
      } else if (typeof chunk === "string") {
        res.bodyBytes = encoder.encode(chunk);
      }
      return res;
    },
    text() {
      return decoder.decode(res.bodyBytes);
    },
    json() {
      return JSON.parse(decoder.decode(res.bodyBytes));
    },
  };
  return res;
}

describe("Node / Express / Fastify pure-Web-Standard webhook adapter", () => {
  it("streams POST raw wire bytes, verifies HMAC-SHA256 signature, and writes provider-specific ACKs", async () => {
    const secret = "whsec_node_test_secret";
    const payload = JSON.stringify({ id: "evt_stream_1", amount: 1990 });
    const rawBytes = encoder.encode(payload);
    const expectedSig = await computeHmacHex(secret, rawBytes);

    const makeHmacProvider = (name: string) => ({
      name,
      verifyAndParseWebhook: async (input: Request | { headers: Headers; rawBody: Uint8Array }) => {
        const extracted = await extractRawWebhook(input, name);
        const actualSig = await computeHmacHex(secret, extracted.rawBytes);
        const providedSig = extracted.headers.get("x-signature");
        if (actualSig !== providedSig) {
          throw new PaymentError({
            code: "signature_invalid",
            provider: name,
            message: "HMAC mismatch",
          });
        }
        return makeEvent(name, "evt_stream_1");
      },
    });

    // Stripe -> { received: true }
    const stripeOnEvent = vi.fn();
    const stripeHandler = createNodeWebhookHandler({
      provider: makeHmacProvider("stripe"),
      onEvent: stripeOnEvent,
    });
    const stripeReq = createFakeNodeRequest({
      url: "/webhooks/stripe",
      headers: { "x-signature": expectedSig, "content-type": "application/json" },
      chunks: [rawBytes.slice(0, 12), rawBytes.slice(12)],
    });
    const stripeRes = createFakeNodeResponse();
    await stripeHandler(stripeReq, stripeRes);
    expect(stripeRes.statusCode).toBe(200);
    expect(stripeRes.headers.get("content-type")).toBe("application/json");
    expect(stripeRes.json()).toEqual({ received: true });
    expect(stripeOnEvent).toHaveBeenCalledTimes(1);

    // Alipay -> plain-text "success"
    const alipayOnEvent = vi.fn();
    const alipayHandler = createNodeWebhookHandler({
      provider: makeHmacProvider("alipay"),
      onEvent: alipayOnEvent,
    });
    const alipayReq = createFakeNodeRequest({
      url: "/webhooks/alipay",
      headers: { "x-signature": expectedSig },
      chunks: [payload.slice(0, 10), payload.slice(10)],
    });
    const alipayRes = createFakeNodeResponse();
    await alipayHandler(alipayReq, alipayRes);
    expect(alipayRes.statusCode).toBe(200);
    expect(alipayRes.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(alipayRes.text()).toBe("success");
    expect(alipayOnEvent).toHaveBeenCalledTimes(1);

    // WeChat -> { code: "SUCCESS", message: "OK" }
    const wechatOnEvent = vi.fn();
    const wechatHandler = createNodeWebhookHandler({
      provider: makeHmacProvider("wechat"),
      onEvent: wechatOnEvent,
    });
    const wechatReq = createFakeNodeRequest({
      url: "/webhooks/wechat",
      headers: { "x-signature": expectedSig },
      chunks: [rawBytes],
    });
    const wechatRes = createFakeNodeResponse();
    await wechatHandler(wechatReq, wechatRes);
    expect(wechatRes.statusCode).toBe(200);
    expect(wechatRes.json()).toEqual({ code: "SUCCESS", message: "OK" });
    expect(wechatOnEvent).toHaveBeenCalledTimes(1);
  });

  it("accepts pre-captured req.rawBody (Uint8Array, ArrayBuffer, string) and express.raw() req.body Uint8Array", async () => {
    const seenPayloads: string[] = [];
    const handler = createNodeWebhookHandler({
      provider: {
        name: "stripe",
        verifyAndParseWebhook: async (input) => {
          const extracted = await extractRawWebhook(input, "stripe");
          seenPayloads.push(extracted.rawText);
          return makeEvent("stripe");
        },
      },
      onEvent: vi.fn(),
    });

    const onIterate = vi.fn();

    // 1. req.rawBody as Uint8Array
    const res1 = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        rawBody: encoder.encode('{"case":"uint8"}'),
        readableEnded: true,
        onIterate,
      }),
      res1,
    );
    expect(res1.statusCode).toBe(200);

    // 2. req.rawBody as ArrayBuffer
    const res2 = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        rawBody: encoder.encode('{"case":"arraybuffer"}').slice().buffer,
        readableEnded: true,
        onIterate,
      }),
      res2,
    );
    expect(res2.statusCode).toBe(200);

    // 3. req.rawBody as string
    const res3 = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        rawBody: '{"case":"string"}',
        readableEnded: true,
        onIterate,
      }),
      res3,
    );
    expect(res3.statusCode).toBe(200);

    // 4. express.raw() simulation: req.body is Uint8Array
    const res4 = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        body: encoder.encode('{"case":"express-raw"}'),
        readableEnded: true,
        onIterate,
      }),
      res4,
    );
    expect(res4.statusCode).toBe(200);

    expect(onIterate).not.toHaveBeenCalled();
    expect(seenPayloads).toEqual([
      '{"case":"uint8"}',
      '{"case":"arraybuffer"}',
      '{"case":"string"}',
      '{"case":"express-raw"}',
    ]);
  });

  it("rejects already-consumed streams (express.json() footgun) with 400 sanitized error and diagnostic onError", async () => {
    const capturedErrors: unknown[] = [];
    const verifySpy = vi.fn(async () => makeEvent("stripe"));
    const handler = createNodeWebhookHandler({
      provider: { name: "stripe", verifyAndParseWebhook: verifySpy },
      onEvent: vi.fn(),
      onError: (err) => {
        capturedErrors.push(err);
      },
    });

    const req = createFakeNodeRequest({
      url: "/webhooks/stripe",
      readableEnded: true,
      body: { parsed: true },
    });
    const res = createFakeNodeResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      received: false,
      code: "validation",
      message: "Invalid webhook payload.",
    });
    expect(verifySpy).not.toHaveBeenCalled();
    expect(capturedErrors).toHaveLength(1);
    const diag = capturedErrors[0] as PaymentError;
    expect(diag.code).toBe("validation");
    expect(diag.message).toContain("express.json()");
    expect(diag.message).toContain("express.raw");
    expect(diag.message).toContain("req.rawBody");
  });

  it("rejects oversized Content-Length and oversized streaming bodies with 413 and destroys stream", async () => {
    const verifySpy = vi.fn(async () => makeEvent("stripe"));
    const onError = vi.fn();
    const handler = createNodeWebhookHandler({
      provider: { name: "stripe", verifyAndParseWebhook: verifySpy },
      onEvent: vi.fn(),
      onError,
      maxBodyBytes: 32,
    });

    // 1. Oversized Content-Length header
    const destroyCl = vi.fn();
    const onIterateCl = vi.fn();
    const resCl = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        headers: { "content-length": "128" },
        chunks: [new Uint8Array(128)],
        onIterate: onIterateCl,
        destroy: destroyCl,
      }),
      resCl,
    );
    expect(resCl.statusCode).toBe(413);
    expect(resCl.json()).toEqual({
      received: false,
      code: "payload_too_large",
      message: "Webhook payload too large.",
    });
    expect(onIterateCl).not.toHaveBeenCalled();
    expect(destroyCl).toHaveBeenCalledTimes(1);

    // 2. Oversized streaming body without Content-Length
    const destroyStream = vi.fn();
    const resStream = createFakeNodeResponse();
    await handler(
      createFakeNodeRequest({
        chunks: [new Uint8Array(20), new Uint8Array(20)],
        destroy: destroyStream,
      }),
      resStream,
    );
    expect(resStream.statusCode).toBe(413);
    expect(resStream.json()).toEqual({
      received: false,
      code: "payload_too_large",
      message: "Webhook payload too large.",
    });
    expect(destroyStream).toHaveBeenCalledTimes(1);
    expect(verifySpy).not.toHaveBeenCalled();
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("rejects non-POST requests with 405 and Allow: POST without draining stream", async () => {
    const onIterate = vi.fn();
    const onEvent = vi.fn();
    const handler = createNodeWebhookHandler({
      provider: { name: "stripe", verifyAndParseWebhook: async () => makeEvent("stripe") },
      onEvent,
    });

    const req = createFakeNodeRequest({
      method: "GET",
      url: "/webhooks/stripe",
      chunks: [encoder.encode("should-not-be-read")],
      onIterate,
    });
    const res = createFakeNodeResponse();
    await handler(req, res);

    expect(res.statusCode).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
    expect(onIterate).not.toHaveBeenCalled();
    expect(onEvent).not.toHaveBeenCalled();
  });

  it("supports createNodeWebhookRouter with req.params, URL tail, custom resolver, 404, and provider maxWebhookBodyBytes", async () => {
    const seen: string[] = [];
    const tinyProvider = attachProviderMaxWebhookBodyBytes(
      {
        name: "stripe",
        verifyAndParseWebhook: vi.fn(async () => makeEvent("stripe")),
      },
      32,
    );
    const bigPayload = "x".repeat(1_100_000);
    const largeProvider = attachProviderMaxWebhookBodyBytes(
      {
        name: "creem",
        verifyAndParseWebhook: async (input: WebhookInput) => {
          const extracted = await extractRawWebhook(input, {
            provider: "creem",
            maxBodyBytes: 1_500_000,
          });
          expect(extracted.rawBytes.byteLength).toBe(bigPayload.length);
          return makeEvent("creem");
        },
      },
      1_500_000,
    );

    const providers = {
      stripe: tinyProvider,
      alipay: {
        name: "alipay",
        verifyAndParseWebhook: async () => makeEvent("alipay"),
      },
      wechat: {
        name: "wechat",
        verifyAndParseWebhook: async () => makeEvent("wechat"),
      },
      creem: largeProvider,
    };

    const router = createNodeWebhookRouter({
      providers,
      onEvent: (_evt, _req, key) => {
        seen.push(key);
      },
    });

    // 1. req.params.provider on non-trailing path
    const resParamProvider = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        originalUrl: "/api/webhooks/alipay/callback",
        params: { provider: "alipay" },
        chunks: [encoder.encode("a=1")],
      }),
      resParamProvider,
    );
    expect(resParamProvider.statusCode).toBe(200);
    expect(resParamProvider.text()).toBe("success");

    // 2. req.params.channel
    const resParamChannel = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/callback",
        params: { channel: " wechat " },
        chunks: [encoder.encode("{}")],
      }),
      resParamChannel,
    );
    expect(resParamChannel.statusCode).toBe(200);
    expect(resParamChannel.json()).toEqual({ code: "SUCCESS", message: "OK" });

    // 3. URL trailing segment fallback
    const resTail = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/stripe",
        chunks: [encoder.encode("{}")],
      }),
      resTail,
    );
    expect(resTail.statusCode).toBe(200);
    expect(resTail.json()).toEqual({ received: true });

    // 4. Unknown provider -> 404 without draining stream
    const unknownIterate = vi.fn();
    const res404 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/unknown",
        chunks: [encoder.encode("{}")],
        onIterate: unknownIterate,
      }),
      res404,
    );
    expect(res404.statusCode).toBe(404);
    expect(res404.json()).toEqual({
      received: false,
      code: "not_found",
      message: "Unknown webhook provider.",
    });
    expect(unknownIterate).not.toHaveBeenCalled();

    // 5. Provider-level smaller maxWebhookBodyBytes (32 bytes) enforces 413
    const destroyTiny = vi.fn();
    const resTiny413 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/stripe",
        chunks: [new Uint8Array(64)],
        destroy: destroyTiny,
      }),
      resTiny413,
    );
    expect(resTiny413.statusCode).toBe(413);
    expect(destroyTiny).toHaveBeenCalledTimes(1);

    // 6. Provider-level raised maxWebhookBodyBytes (> 1 MiB) is honored
    const resLarge200 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/creem",
        headers: { "content-length": String(bigPayload.length) },
        rawBody: encoder.encode(bigPayload),
      }),
      resLarge200,
    );
    expect(resLarge200.statusCode).toBe(200);

    // 7. Custom resolveProviderKey overrides params and URL tail
    const customRouter = createNodeWebhookRouter({
      providers,
      resolveProviderKey: (req) => req.headers.get("x-provider") ?? undefined,
      onEvent: (_evt, _req, key) => {
        seen.push(`custom:${key}`);
      },
    });
    const resCustom = createFakeNodeResponse();
    await customRouter(
      createFakeNodeRequest({
        url: "/webhooks/ignored",
        params: { provider: "stripe" },
        headers: { "x-provider": "alipay" },
        chunks: [encoder.encode("a=1")],
      }),
      resCustom,
    );
    expect(resCustom.statusCode).toBe(200);
    expect(resCustom.text()).toBe("success");

    expect(seen).toEqual(["alipay", "wechat", "stripe", "creem", "custom:alipay"]);
  });

  it("guards against prototype-lookup route keys (constructor / toString) and returns gateway-native 413/400/500 error responses", async () => {
    const providers = {
      alipay: {
        name: "alipay",
        verifyAndParseWebhook: vi.fn(async () => makeEvent("alipay")),
      },
      wechat: {
        name: "wechat",
        verifyAndParseWebhook: vi.fn(async () => makeEvent("wechat")),
      },
      stripe: {
        name: "stripe",
        verifyAndParseWebhook: vi.fn(async () => makeEvent("stripe")),
      },
    };

    const router = createNodeWebhookRouter({
      providers: { providers },
      onEvent: vi.fn(),
      maxBodyBytes: 16,
      onError: () => {
        throw new Error("logger failure should be isolated");
      },
    });

    // 1. Prototype keys must safely 404 without draining stream
    for (const protoKey of ["constructor", "toString"]) {
      const onIterate = vi.fn();
      const res = createFakeNodeResponse();
      await router(
        createFakeNodeRequest({
          url: `/api/webhooks/${protoKey}`,
          chunks: [encoder.encode("{}")],
          onIterate,
        }),
        res,
      );
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({
        received: false,
        code: "not_found",
        message: "Unknown webhook provider.",
      });
      expect(onIterate).not.toHaveBeenCalled();
    }

    // 2. Alipay 413 & express.json() 400 via router -> plain-text "failure"
    const alipay413 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/alipay",
        rawBody: new Uint8Array(64),
      }),
      alipay413,
    );
    expect(alipay413.statusCode).toBe(413);
    expect(alipay413.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(alipay413.text()).toBe("failure");

    const alipay400 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/alipay",
        readableEnded: true,
        body: { parsed: true },
      }),
      alipay400,
    );
    expect(alipay400.statusCode).toBe(400);
    expect(alipay400.text()).toBe("failure");

    // 3. WeChat 413 & express.json() 400 via handler and router -> { code: "FAIL", message }
    const wechatHandler = createNodeWebhookHandler({
      provider: providers.wechat,
      onEvent: vi.fn(),
      maxBodyBytes: 16,
      onError: () => {
        throw new Error("isolated handler logger error");
      },
    });

    const wechat413 = createFakeNodeResponse();
    await wechatHandler(
      createFakeNodeRequest({
        url: "/webhooks/wechat",
        body: new Uint8Array(64),
      }),
      wechat413,
    );
    expect(wechat413.statusCode).toBe(413);
    expect(wechat413.json()).toEqual({ code: "FAIL", message: "Webhook payload too large." });

    const wechat400 = createFakeNodeResponse();
    await router(
      createFakeNodeRequest({
        url: "/api/webhooks/wechat",
        readableEnded: true,
        body: { parsed: true },
      }),
      wechat400,
    );
    expect(wechat400.statusCode).toBe(400);
    expect(wechat400.json()).toEqual({ code: "FAIL", message: "Invalid webhook payload." });

    // 4. Mid-stream unexpected error -> 500 internal_error
    const brokenStreamReq: NodeIncomingMessageLike = {
      method: "POST",
      url: "/api/webhooks/stripe",
      headers: {},
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array(0);
        throw new Error("socket reset");
      },
    };
    const res500 = createFakeNodeResponse();
    await router(brokenStreamReq, res500);
    expect(res500.statusCode).toBe(500);
    expect(res500.json()).toEqual({
      received: false,
      code: "internal_error",
      message: "Webhook processing failed.",
    });
  });
});
