import { describe, expect, it } from "vitest";
import {
  assertCapability,
  assertCheckoutModeSupported,
  assertMinorUnitAmount,
  createPaymentClient,
  edgeFetch,
  edgeFetchRaw,
  extractRawWebhook,
  freezeCapabilities,
  isPaymentError,
  mapHttpStatusToErrorCode,
  normalizeCurrency,
  normalizeMoney,
  PAYMENT_ERROR_CODES,
  PaymentError,
  type PaymentProvider,
} from "../src/index.js";
import {
  formatRfc3339CstTimestamp,
  toIsoTimestamp,
  unixSecondsToIso,
} from "../src/internal/utils.js";
import {
  aes256GcmDecrypt,
  bytesToBase64,
  extractSpkiFromX509Certificate,
  rsaSignSha256,
  rsaVerifySha256,
} from "../src/internal/webcrypto.js";

describe("@paykeel/core — money & currency safety", () => {
  it("accepts positive safe integers in minor units and normalizes ISO 4217 currency", () => {
    expect(normalizeMoney({ amount: 1990, currency: " usd " })).toEqual({
      amount: 1990,
      currency: "USD",
    });
    expect(assertMinorUnitAmount(0, { allowZero: true })).toBe(0);
  });

  it("rejects floating-point amounts, NaN, zero (by default), negative numbers, and bad currencies", () => {
    for (const invalidAmount of [19.99, 0.01, Number.NaN, Number.POSITIVE_INFINITY, 0, -100]) {
      expect(() => assertMinorUnitAmount(invalidAmount)).toThrowError(PaymentError);
      try {
        assertMinorUnitAmount(invalidAmount, { provider: "stripe" });
      } catch (err) {
        expect(isPaymentError(err)).toBe(true);
        if (isPaymentError(err)) {
          expect(err.code).toBe("validation");
          expect(err.provider).toBe("stripe");
        }
      }
    }

    for (const badCurrency of ["", "US", "USDT", "123", "$US"]) {
      expect(() => normalizeCurrency(badCurrency)).toThrowError(PaymentError);
    }
  });
});

describe("@paykeel/core — closed error union & capability gating", () => {
  it("exposes the exact 10 closed error codes", () => {
    expect(PAYMENT_ERROR_CODES).toEqual([
      "unauthorized",
      "forbidden",
      "validation",
      "unsupported",
      "not_found",
      "conflict",
      "rate_limited",
      "signature_invalid",
      "provider_error",
      "network_error",
    ]);
    expect(mapHttpStatusToErrorCode(401)).toBe("unauthorized");
    expect(mapHttpStatusToErrorCode(403)).toBe("forbidden");
    expect(mapHttpStatusToErrorCode(404)).toBe("not_found");
    expect(mapHttpStatusToErrorCode(409)).toBe("conflict");
    expect(mapHttpStatusToErrorCode(422)).toBe("validation");
    expect(mapHttpStatusToErrorCode(429)).toBe("rate_limited");
    expect(mapHttpStatusToErrorCode(502)).toBe("provider_error");
  });

  it("freezes provider capabilities and throws 'unsupported' when gated", () => {
    const caps = freezeCapabilities({
      checkoutModes: ["qrcode", "redirect"],
      oneTimePayment: true,
      subscription: false,
      customerPortal: false,
      refund: true,
      closeOrder: true,
      webhookVerify: "rsa-sha256",
    });

    expect(Object.isFrozen(caps)).toBe(true);
    expect(Object.isFrozen(caps.checkoutModes)).toBe(true);

    expect(() => assertCapability("alipay", caps.subscription, "subscription")).toThrowError(
      expect.objectContaining({ code: "unsupported", provider: "alipay" }),
    );
    expect(() => assertCheckoutModeSupported("alipay", caps, "jsapi")).toThrowError(
      expect.objectContaining({ code: "unsupported", provider: "alipay" }),
    );
  });
});

describe("@paykeel/core — raw webhook extraction & non-retry HTTP safety", () => {
  it("extracts exact raw wire bytes from untouched Request and rejects pre-consumed Request", async () => {
    const payload = '{"id":"evt_1","amount":100}';
    const req = new Request("https://paykeel.test/webhook", {
      method: "POST",
      headers: { "stripe-signature": "t=1,v1=abc" },
      body: payload,
    });

    const extracted = await extractRawWebhook(req, "stripe");
    expect(extracted.rawText).toBe(payload);
    expect(extracted.headers.get("stripe-signature")).toBe("t=1,v1=abc");

    const consumedReq = new Request("https://paykeel.test/webhook", {
      method: "POST",
      body: payload,
    });
    await consumedReq.json();
    await expect(extractRawWebhook(consumedReq, "stripe")).rejects.toMatchObject({
      code: "validation",
      provider: "stripe",
    });
  });

  it("never retries write requests on timeout and flags isWriteUnknown = true", async () => {
    let attempts = 0;
    const hangingFetch = (_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        attempts += 1;
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });

    await expect(
      edgeFetch({
        url: "https://api.provider.test/v1/refunds",
        method: "POST",
        operation: "write",
        timeoutMs: 25,
        provider: "wechat",
        fetch: hangingFetch,
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "wechat",
      isWriteUnknown: true,
    });

    expect(attempts).toBe(1);

    // Read operations report network_error with isWriteUnknown = false
    await expect(
      edgeFetch({
        url: "https://api.provider.test/v1/orders/123",
        method: "GET",
        operation: "read",
        timeoutMs: 20,
        provider: "wechat",
        fetch: hangingFetch,
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "wechat",
      isWriteUnknown: false,
    });
    expect(attempts).toBe(2);
  });

  it("wraps body-read timeouts and transport drops in edgeFetchRaw under a single budget", async () => {
    const slowBodyFetch = async () => {
      const stream = new ReadableStream<Uint8Array>({
        start() {
          // Intentionally never closes to simulate stalled response body.
        },
      });
      return new Response(stream, { status: 200 });
    };

    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/checkout",
        method: "POST",
        operation: "write",
        timeoutMs: 30,
        provider: "stripe",
        fetch: slowBodyFetch,
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "stripe",
      isWriteUnknown: true,
    });

    const failingBodyFetch = async () =>
      ({
        status: 200,
        ok: true,
        headers: new Headers(),
        body: null,
        arrayBuffer: async () => {
          throw new Error("socket reset mid-body");
        },
      }) as unknown as Response;

    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/orders/1",
        method: "GET",
        operation: "read",
        timeoutMs: 500,
        provider: "alipay",
        fetch: failingBodyFetch,
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "alipay",
      isWriteUnknown: false,
    });
  });

  it("validates provider structure in createPaymentClient at runtime", () => {
    expect(() => createPaymentClient(null as unknown as PaymentProvider)).toThrowError(
      PaymentError,
    );
    expect(() =>
      createPaymentClient({ name: "broken", capabilities: {} } as unknown as PaymentProvider),
    ).toThrowError(PaymentError);

    const validProvider: PaymentProvider = {
      name: "stub",
      capabilities: freezeCapabilities({
        checkoutModes: ["redirect"],
        oneTimePayment: true,
        subscription: false,
        customerPortal: false,
        refund: false,
        closeOrder: false,
        webhookVerify: "hmac-sha256",
      }),
      createCheckout: async () => {
        throw new Error("not used");
      },
      getOrder: async () => {
        throw new Error("not used");
      },
      closeOrder: async () => {
        throw new Error("not used");
      },
      refund: async () => {
        throw new Error("not used");
      },
      getRefund: async () => {
        throw new Error("not used");
      },
      getSubscription: async () => {
        throw new Error("not used");
      },
      cancelSubscription: async () => {
        throw new Error("not used");
      },
      createPortalSession: async () => {
        throw new Error("not used");
      },
      verifyAndParseWebhook: async () => {
        throw new Error("not used");
      },
    };

    const client = createPaymentClient(validProvider);
    expect(client.name).toBe("stub");
  });

  it("rejects 4-octet ASN.1 DER lengths with MSB set without signed 32-bit overflow", () => {
    const crafted = new Uint8Array([0x30, 0x84, 0xff, 0xff, 0xff, 0xff, 0x00]);
    expect(() => extractSpkiFromX509Certificate(crafted, "wechat")).toThrowError(
      expect.objectContaining({
        code: "validation",
        provider: "wechat",
      }),
    );
  });

  it("handles out-of-range timestamps without RangeError and maps malformed AES-GCM base64 to signature_invalid", async () => {
    expect(unixSecondsToIso(1e20)).toBeUndefined();
    expect(toIsoTimestamp(1e20)).toBeUndefined();
    expect(toIsoTimestamp(1e20, 1_750_000_000_000)).toBe(new Date(1_750_000_000_000).toISOString());
    expect(() => formatRfc3339CstTimestamp(1e20, "wechat")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "wechat" }),
    );

    await expect(
      aes256GcmDecrypt({
        key: "0123456789abcdef0123456789abcdef",
        nonce: "123456789012",
        ciphertextBase64: "!!!not-valid-base64!!!",
        provider: "wechat",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "wechat" });
  });

  it("extracts raw webhook bytes from Uint8Array, ArrayBuffer, and Record headers, and rejects consumed Request bodies", async () => {
    const textBytes = new TextEncoder().encode('{"ok":true}');

    const fromUint8 = await extractRawWebhook(
      {
        headers: { "X-Test-Sig": "sig_1", "X-Empty": undefined },
        rawBody: textBytes,
      },
      "stripe",
    );
    expect(fromUint8.headers.get("x-test-sig")).toBe("sig_1");
    expect(fromUint8.rawText).toBe('{"ok":true}');

    const ab = textBytes.buffer.slice(
      textBytes.byteOffset,
      textBytes.byteOffset + textBytes.byteLength,
    );
    const fromAb = await extractRawWebhook(
      {
        headers: new Headers({ "x-test-sig": "sig_2" }),
        rawBody: ab,
      },
      "creem",
    );
    expect(fromAb.headers.get("x-test-sig")).toBe("sig_2");
    expect(fromAb.rawText).toBe('{"ok":true}');

    const consumedReq = new Request("http://localhost/hook", {
      method: "POST",
      body: '{"ok":true}',
    });
    await consumedReq.text();
    await expect(extractRawWebhook(consumedReq, "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });

    await expect(
      extractRawWebhook({ headers: {}, rawBody: 12345 as unknown as string }, "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
  });

  it("returns raw Response in edgeFetch and distinguishes read vs write network errors", async () => {
    const ok = await edgeFetch({
      url: "https://api.provider.test/v1/ok",
      method: "GET",
      operation: "read",
      provider: "stripe",
      fetch: async () =>
        new Response(JSON.stringify({ id: "ord_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ id: "ord_1" });

    let readAttempts = 0;
    await expect(
      edgeFetch({
        url: "https://api.provider.test/v1/read-drop",
        method: "GET",
        operation: "read",
        provider: "creem",
        fetch: async () => {
          readAttempts += 1;
          throw new TypeError("transient socket reset");
        },
      }),
    ).rejects.toMatchObject({ code: "network_error", isWriteUnknown: false, provider: "creem" });
    expect(readAttempts).toBe(1);

    await expect(
      edgeFetch({
        url: "https://api.provider.test/v1/write-drop",
        method: "POST",
        operation: "write",
        provider: "creem",
        fetch: async () => {
          throw new TypeError("connection dropped");
        },
      }),
    ).rejects.toMatchObject({ code: "network_error", isWriteUnknown: true, provider: "creem" });
  });

  it("accepts single-line PEM keys with literal escaped \\n sequences from edge env stores", async () => {
    const keyPair = await globalThis.crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );
    const privB64 = bytesToBase64(
      new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", keyPair.privateKey)),
    );
    const pubB64 = bytesToBase64(
      new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", keyPair.publicKey)),
    );
    const escapedPrivPem = `-----BEGIN PRIVATE KEY-----\\n${privB64.slice(0, 64)}\\n${privB64.slice(64)}\\n-----END PRIVATE KEY-----`;
    const escapedPubPem = `-----BEGIN PUBLIC KEY-----\\r\\n${pubB64}\\r\\n-----END PUBLIC KEY-----`;

    const sig = await rsaSignSha256(escapedPrivPem, "paykeel-escaped-pem", "alipay");
    const valid = await rsaVerifySha256(escapedPubPem, "paykeel-escaped-pem", sig, "alipay");
    expect(valid).toBe(true);
  });
});
