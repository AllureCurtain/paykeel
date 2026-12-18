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
  attachProviderMaxWebhookBodyBytes,
  formatRfc3339CstTimestamp,
  getProviderMaxWebhookBodyBytes,
  isWebhookSizeChecked,
  markWebhookSizeChecked,
  normalizeBaseUrl,
  normalizeMetadata,
  toIsoTimestamp,
  trimString,
  unixSecondsToIso,
  validateBillingInterval,
  validateMaxBodyBytes,
  validatePaymentType,
  validateRuntimeMode,
  validateTimeoutMs,
  validateWebhookToleranceSeconds,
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

  it("recognizes cross-realm / dual-copy PaymentError instances via Symbol.for brand and keeps it non-enumerable", () => {
    const realErr = new PaymentError({
      code: "unsupported",
      provider: "stripe",
      message: "ignored event",
    });
    expect(isPaymentError(realErr)).toBe(true);
    expect(Object.keys(realErr)).not.toContain("paykeel.PaymentError");

    const foreignCopy = {
      [Symbol.for("paykeel.PaymentError")]: true,
      code: "unsupported",
      message: "from second bundle copy",
    };
    expect(isPaymentError(foreignCopy)).toBe(true);

    expect(isPaymentError({ code: "unsupported", message: "unbranded" })).toBe(false);
    expect(isPaymentError({ [Symbol.for("paykeel.PaymentError")]: true })).toBe(false);
    expect(isPaymentError(null)).toBe(false);
    expect(isPaymentError("error")).toBe(false);
  });

  it("supports Node string[] headers, cross-realm Request/Headers, invalid header rejection, and streaming maxBodyBytes caps", async () => {
    // Node IncomingHttpHeaders string[] values are joined with ", "
    const withArrays = await extractRawWebhook(
      {
        headers: {
          "x-multi": ["v1", "v2"],
          "x-empty-arr": [],
          "stripe-signature": "t=1,v1=abc",
        },
        rawBody: '{"ok":true}',
      },
      "stripe",
    );
    expect(withArrays.headers.get("x-multi")).toBe("v1, v2");
    expect(withArrays.headers.get("x-empty-arr")).toBeNull();
    expect(withArrays.headers.get("stripe-signature")).toBe("t=1,v1=abc");

    // Null / array headers throw PaymentError("validation") instead of TypeError
    await expect(
      extractRawWebhook(
        { headers: null as unknown as Record<string, string>, rawBody: "{}" },
        "stripe",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      extractRawWebhook(
        { headers: [] as unknown as Record<string, string>, rawBody: "{}" },
        "stripe",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    await expect(
      extractRawWebhook("not-an-object" as unknown as Request, "stripe"),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });

    // Cross-realm Request-like and Headers-like objects
    const foreignHeaders = {
      get: (k: string) => (k.toLowerCase() === "x-sig" ? "sig_foreign" : null),
      forEach: (cb: (v: string, k: string) => void) => cb("sig_foreign", "x-sig"),
    };
    const foreignReq = {
      bodyUsed: false,
      headers: foreignHeaders,
      arrayBuffer: async () => new TextEncoder().encode('{"foreign":true}').buffer,
    };
    const extractedForeign = await extractRawWebhook(foreignReq as unknown as Request, "creem");
    expect(extractedForeign.headers.get("x-sig")).toBe("sig_foreign");
    expect(extractedForeign.rawText).toBe('{"foreign":true}');

    // Content-Length pre-check rejects oversized Request with statusCode 413
    const clReq = new Request("https://paykeel.test/hook", {
      method: "POST",
      headers: { "content-length": "9999" },
      body: "small",
    });
    await expect(
      extractRawWebhook(clReq, { provider: "stripe", maxBodyBytes: 64 }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "stripe" });

    // Chunked streaming overflow cancels reader and rejects with statusCode 413 without reading remainder
    let chunksPulled = 0;
    let canceled = false;
    const chunkedStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(40));
      },
      cancel() {
        canceled = true;
      },
    });
    const streamReq = new Request("https://paykeel.test/hook", {
      method: "POST",
      body: chunkedStream,
      duplex: "half",
    } as RequestInit);
    await expect(
      extractRawWebhook(streamReq, { provider: "wechat", maxBodyBytes: 64 }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "wechat" });
    expect(canceled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(3);

    // RawWebhookInput string / Uint8Array / ArrayBuffer oversize caps + maxBodyBytes: 0 disable + invalid cap
    await expect(
      extractRawWebhook({ headers: {}, rawBody: "x".repeat(100) }, { maxBodyBytes: 64 }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413 });
    await expect(
      extractRawWebhook({ headers: {}, rawBody: new Uint8Array(100) }, { maxBodyBytes: 64 }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413 });
    await expect(
      extractRawWebhook({ headers: {}, rawBody: new ArrayBuffer(100) }, { maxBodyBytes: 64 }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413 });

    const unlimited = await extractRawWebhook(
      { headers: {}, rawBody: "x".repeat(200) },
      { maxBodyBytes: 0 },
    );
    expect(unlimited.rawBytes.byteLength).toBe(200);

    await expect(
      extractRawWebhook({ headers: {}, rawBody: "{}" }, { maxBodyBytes: -1 }),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("validates timeoutMs, webhookToleranceSeconds, currency/money types, and createPaymentClient invariants", async () => {
    for (const badTimeout of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateTimeoutMs(badTimeout, "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
      await expect(
        edgeFetch({
          url: "https://api.example.test",
          method: "GET",
          provider: "stripe",
          timeoutMs: badTimeout,
          fetch: async () => new Response("ok"),
        }),
      ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
      await expect(
        edgeFetchRaw({
          url: "https://api.example.test",
          method: "GET",
          provider: "stripe",
          timeoutMs: badTimeout,
          fetch: async () => new Response("ok"),
        }),
      ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    }

    expect(validateWebhookToleranceSeconds(undefined, "stripe", 300)).toBe(300);
    expect(validateWebhookToleranceSeconds(0, "stripe", 300)).toBe(0);
    for (const badTol of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateWebhookToleranceSeconds(badTol, "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }

    expect(() => normalizeCurrency(123 as unknown as string, "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() =>
      normalizeMoney(null as unknown as { amount: number; currency: string }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    expect(() => createPaymentClient({ name: "  " } as unknown as PaymentProvider)).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createPaymentClient({
        name: "incomplete",
        capabilities: freezeCapabilities({
          checkoutModes: ["redirect"],
          oneTimePayment: true,
          subscription: false,
          customerPortal: false,
          refund: false,
          closeOrder: false,
          webhookVerify: "hmac-sha256",
        }),
      } as unknown as PaymentProvider),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "incomplete" }));
  });

  it("handles locked Request streams, mid-stream read errors, invalid header names, and internal validation helpers", async () => {
    // Locked Request body returns validation PaymentError instead of raw TypeError
    const lockedReq = new Request("https://paykeel.test/hook", {
      method: "POST",
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array([1, 2, 3]));
        },
      }),
      duplex: "half",
    } as RequestInit);
    const reader = lockedReq.body!.getReader();
    try {
      await expect(extractRawWebhook(lockedReq, "stripe")).rejects.toMatchObject({
        code: "validation",
        provider: "stripe",
      });
    } finally {
      reader.releaseLock();
      await lockedReq.body!.cancel();
    }

    // Mid-stream read error maps to network_error (so webhook gateways retry)
    const brokenReq = new Request("https://paykeel.test/hook", {
      method: "POST",
      body: new ReadableStream({
        pull() {
          throw new Error("connection reset mid-stream");
        },
      }),
      duplex: "half",
    } as RequestInit);
    await expect(extractRawWebhook(brokenReq, "stripe")).rejects.toMatchObject({
      code: "network_error",
      provider: "stripe",
    });

    // Invalid HTTP header name maps to validation PaymentError instead of raw TypeError
    await expect(
      extractRawWebhook({ headers: { "bad header": "value" }, rawBody: "{}" }, "creem"),
    ).rejects.toMatchObject({ code: "validation", provider: "creem" });

    // markWebhookSizeChecked skips redundant downstream cap when adapter already checked size
    const marked = markWebhookSizeChecked({ headers: {}, rawBody: "x".repeat(200) });
    expect(isWebhookSizeChecked(marked)).toBe(true);
    const extracted = await extractRawWebhook(marked, { maxBodyBytes: 64 });
    expect(extracted.rawBytes.byteLength).toBe(200);

    // Internal validation helpers
    expect(trimString("  abc  ")).toBe("abc");
    expect(trimString("   ")).toBeUndefined();
    expect(trimString(123)).toBeUndefined();

    expect(validateMaxBodyBytes(undefined, "stripe")).toBe(1_048_576);
    expect(validateMaxBodyBytes(0, "stripe")).toBe(0);
    expect(() => validateMaxBodyBytes(-5, "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() => validateMaxBodyBytes(12.5, "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );

    expect(validatePaymentType(undefined, "stripe")).toBe("one_time");
    expect(validatePaymentType("subscription", "stripe")).toBe("subscription");
    expect(() => validatePaymentType("recurring", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );

    expect(validateBillingInterval(undefined, "stripe")).toBeUndefined();
    expect(validateBillingInterval("year", "stripe")).toBe("year");
    expect(() => validateBillingInterval("quarter", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );

    expect(validateRuntimeMode(undefined, "creem")).toBeUndefined();
    expect(validateRuntimeMode("test", "creem")).toBe("test");
    expect(() => validateRuntimeMode("staging", "creem")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "creem" }),
    );

    const tagged = attachProviderMaxWebhookBodyBytes({ id: 1 }, 2_097_152);
    expect(getProviderMaxWebhookBodyBytes(tagged)).toBe(2_097_152);
    expect(getProviderMaxWebhookBodyBytes({})).toBeUndefined();

    // normalizeMetadata: accepts undefined / plain string records, rejects primitives/arrays/nested values
    expect(normalizeMetadata(undefined, "stripe")).toBeUndefined();
    expect(normalizeMetadata({ plan: "pro", tier: "1" }, "stripe")).toEqual({
      plan: "pro",
      tier: "1",
    });
    for (const badMeta of ["abc", ["a"], null, 123, { nested: { a: 1 } }, { num: 42 }]) {
      expect(() => normalizeMetadata(badMeta, "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }

    // normalizeBaseUrl: falls back when undefined, strips trailing slashes, rejects empty/non-http(s)
    expect(normalizeBaseUrl(undefined, "https://api.example.test///", "stripe")).toBe(
      "https://api.example.test",
    );
    expect(normalizeBaseUrl("  https://sandbox.example.test/v1/ ", "https://default.test")).toBe(
      "https://sandbox.example.test/v1",
    );
    for (const badUrl of ["", "   ", "not-a-url", "ftp://api.example.test", "file:///etc/passwd"]) {
      expect(() => normalizeBaseUrl(badUrl, "https://default.test", "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }

    // ReadableStream yielding ArrayBufferView / ArrayBuffer normalizes cleanly; non-binary chunk rejects
    const viewReq = {
      bodyUsed: false,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new DataView(new TextEncoder().encode('{"ok":1}').buffer));
          controller.close();
        },
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    const extractedView = await extractRawWebhook(viewReq as unknown as Request, "stripe");
    expect(extractedView.rawText).toBe('{"ok":1}');

    const badChunkReq = {
      bodyUsed: false,
      headers: new Headers(),
      body: new ReadableStream({
        start(controller) {
          controller.enqueue("not-binary" as unknown as Uint8Array);
          controller.close();
        },
      }),
      arrayBuffer: async () => new ArrayBuffer(0),
    };
    await expect(
      extractRawWebhook(badChunkReq as unknown as Request, "stripe"),
    ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
  });
});
