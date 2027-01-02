import { describe, expect, it } from "vitest";
import {
  assertCapability,
  assertCheckoutModeSupported,
  assertMinorUnitAmount,
  CURRENCY_EXPONENTS,
  createPaymentClient,
  createPaymentRouter,
  DEFAULT_MAX_RESPONSE_BYTES,
  edgeFetch,
  edgeFetchRaw,
  extractRawWebhook,
  extractRequestId,
  freezeCapabilities,
  getCurrencyExponent,
  isPaymentError,
  mapHttpStatusToErrorCode,
  normalizeCurrency,
  normalizeMoney,
  PAYMENT_ERROR_CODES,
  PaymentError,
  type PaymentProvider,
} from "../src/index.js";
import {
  assertAllowedProviderOptionKeys,
  attachProviderMaxWebhookBodyBytes,
  formatRfc3339CstTimestamp,
  getProviderMaxWebhookBodyBytes,
  getProviderOptionsEntry,
  isWebhookSizeChecked,
  markWebhookSizeChecked,
  normalizeBaseUrl,
  normalizeMetadata,
  normalizeSecretList,
  toIsoTimestamp,
  trimString,
  unixSecondsToIso,
  validateBillingInterval,
  validateIdempotencyKey,
  validateMaxBodyBytes,
  validatePaymentType,
  validateQuantity,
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
import { compactProviders } from "../src/router.js";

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
      resumeSubscription: async () => {
        throw new Error("not used");
      },
      updateSubscription: async () => {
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

    const { resumeSubscription: _resume, ...missingResume } = validProvider;
    expect(() => createPaymentClient(missingResume as unknown as PaymentProvider)).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stub" }),
    );

    const { updateSubscription: _update, ...missingUpdate } = validProvider;
    expect(() => createPaymentClient(missingUpdate as unknown as PaymentProvider)).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stub" }),
    );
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

describe("@paykeel/core — currency exponents, requestId tracking, safe serialization & providerOptions", () => {
  it("exposes frozen ISO 4217 currency exponents for zero/three/four-decimal currencies", () => {
    expect(Object.isFrozen(CURRENCY_EXPONENTS)).toBe(true);
    expect(CURRENCY_EXPONENTS.JPY).toBe(0);
    expect(CURRENCY_EXPONENTS.KRW).toBe(0);
    expect(CURRENCY_EXPONENTS.VND).toBe(0);
    expect(CURRENCY_EXPONENTS.BHD).toBe(3);
    expect(CURRENCY_EXPONENTS.KWD).toBe(3);
    expect(CURRENCY_EXPONENTS.OMR).toBe(3);
    expect(CURRENCY_EXPONENTS.CLF).toBe(4);

    expect(getCurrencyExponent("usd")).toBe(2);
    expect(getCurrencyExponent(" CNY ")).toBe(2);
    expect(getCurrencyExponent("jpy")).toBe(0);
    expect(getCurrencyExponent("KWD")).toBe(3);
    expect(getCurrencyExponent("clf")).toBe(4);
    expect(getCurrencyExponent("ZZZ")).toBe(2);
    expect(() => getCurrencyExponent("US", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
  });

  it("serializes PaymentError with toJSON() while excluding raw upstream payloads", () => {
    const err = new PaymentError({
      code: "provider_error",
      provider: "stripe",
      message: "boom",
      statusCode: 502,
      providerCode: "api_error",
      requestId: "req_123",
      isWriteUnknown: true,
      raw: { secret: "sk_live_should_not_leak", token: "tok_123" },
      cause: new Error("inner"),
    });
    expect(err.requestId).toBe("req_123");
    expect(err.isWriteUnknown).toBe(true);
    expect(err.toJSON()).toEqual({
      name: "PaymentError",
      code: "provider_error",
      message: "boom",
      provider: "stripe",
      statusCode: 502,
      providerCode: "api_error",
      requestId: "req_123",
      isWriteUnknown: true,
    });
    const json = JSON.stringify(err);
    expect(json).not.toContain("sk_live_should_not_leak");
    expect(json).not.toContain("tok_123");
    expect(JSON.parse(json)).toMatchObject({
      name: "PaymentError",
      code: "provider_error",
      requestId: "req_123",
    });
    expect(err.raw).toEqual({
      secret: "sk_live_should_not_leak",
      token: "tok_123",
    });
    // Optional fields remain present on the object but serialize away as undefined
    const minimal = new PaymentError({ code: "unsupported", message: "nope" });
    expect(minimal.isWriteUnknown).toBe(false);
    expect(minimal.toJSON().isWriteUnknown).toBe(false);
    expect(JSON.parse(JSON.stringify(minimal))).toEqual({
      name: "PaymentError",
      code: "unsupported",
      message: "nope",
      isWriteUnknown: false,
    });
  });

  it("validates quantity, idempotency keys (255-byte limit), and typed providerOptions", () => {
    expect(validateQuantity(undefined, "stripe")).toBe(1);
    expect(validateQuantity(5, "stripe")).toBe(5);
    for (const bad of [0, -1, 1.5, Number.NaN, "2", null]) {
      expect(() => validateQuantity(bad, "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }

    expect(validateIdempotencyKey(undefined, "stripe")).toBeUndefined();
    expect(validateIdempotencyKey("ord_1", "stripe")).toBe("ord_1");
    expect(validateIdempotencyKey("a".repeat(255), "stripe")).toBe("a".repeat(255));
    for (const bad of ["", "   ", 123, null, "a".repeat(256), "é".repeat(128)]) {
      expect(() => validateIdempotencyKey(bad, "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }
    expect(validateIdempotencyKey("é".repeat(127), "stripe")).toBe("é".repeat(127));

    expect(getProviderOptionsEntry(undefined, "stripe", "stripe")).toBeUndefined();
    expect(getProviderOptionsEntry({}, "stripe", "stripe")).toBeUndefined();
    expect(getProviderOptionsEntry({ stripe: { quantity: 2 } }, "stripe", "stripe")).toEqual({
      quantity: 2,
    });
    expect(
      getProviderOptionsEntry({ stripe: undefined, wechat: undefined }, "stripe", "stripe"),
    ).toBeUndefined();
    expect(() => getProviderOptionsEntry("bad", "stripe", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() => getProviderOptionsEntry([], "stripe", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() => getProviderOptionsEntry({ paypal: {} }, "stripe", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() =>
      getProviderOptionsEntry({ alipay: { target: "page" } }, "stripe", "stripe"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));
    expect(() => getProviderOptionsEntry({ stripe: "nope" }, "stripe", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );
    expect(() => getProviderOptionsEntry({ stripe: [] }, "stripe", "stripe")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "stripe" }),
    );

    expect(() =>
      assertAllowedProviderOptionKeys(
        { trialDays: 7, locale: "zh" },
        ["trialDays"],
        "stripe",
        "stripe",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "stripe" }));
    expect(() => assertAllowedProviderOptionKeys({}, [], "stripe", "stripe")).not.toThrow();
    expect(() =>
      assertAllowedProviderOptionKeys({ trialDays: 7 }, ["trialDays"], "stripe", "stripe"),
    ).not.toThrow();
  });

  it("extracts upstream request IDs from provider-specific headers and tolerates malformed Headers", () => {
    expect(extractRequestId(undefined)).toBeUndefined();
    expect(extractRequestId(new Headers())).toBeUndefined();
    expect(extractRequestId(new Headers({ "stripe-request-id": "  req_stripe  " }))).toBe(
      "req_stripe",
    );
    expect(extractRequestId(new Headers({ "wechatpay-request-id": "req_wx" }))).toBe("req_wx");
    expect(extractRequestId(new Headers({ "alipay-trace-id": "req_ali" }))).toBe("req_ali");
    expect(extractRequestId(new Headers({ "request-id": "req_generic" }))).toBe("req_generic");
    expect(extractRequestId(new Headers({ "x-request-id": "req_x" }))).toBe("req_x");
    // Earlier provider-specific headers take precedence over generic fallbacks
    expect(
      extractRequestId(
        new Headers({
          "x-request-id": "req_x",
          "stripe-request-id": "req_stripe",
          "request-id": "req_generic",
        }),
      ),
    ).toBe("req_stripe");
    expect(
      extractRequestId({
        get() {
          throw new Error("unsupported header");
        },
      } as unknown as Headers),
    ).toBeUndefined();
  });

  it("rejects redirects safely via manual fetch mode by default, validates transport options, and streams with maxResponseBytes", async () => {
    expect(DEFAULT_MAX_RESPONSE_BYTES).toBe(4 * 1024 * 1024);

    const seenInits: Array<RequestInit | undefined> = [];
    const fetchSpy = async (_input: string | URL | Request, init?: RequestInit) => {
      // Simulate default Cloudflare workerd rejecting redirect:'error' without fetch_redirect_error flag
      if (init?.redirect === "error") {
        throw new TypeError(
          'Invalid redirect value. Use "follow" or "manual". To use "error", enable the fetch_redirect_error compatibility flag.',
        );
      }
      seenInits.push(init);
      return new Response("ok", { status: 200 });
    };
    await edgeFetch({
      url: "https://api.provider.test/v1/x",
      method: "GET",
      provider: "stripe",
      fetch: fetchSpy,
    });
    await edgeFetchRaw({
      url: "https://api.provider.test/v1/x",
      method: "GET",
      provider: "stripe",
      fetch: fetchSpy,
    });
    expect(seenInits).toHaveLength(2);
    expect(seenInits[0]?.redirect).toBe("manual");
    expect(seenInits[1]?.redirect).toBe("manual");

    // Default redirect:'error' policy MUST reject 301/302/307/308 responses without following them
    let redirectBodyCanceled = false;
    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/x",
        method: "POST",
        operation: "write",
        provider: "stripe",
        fetch: async (_input, init) => {
          expect(init?.redirect).toBe("manual");
          return new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                redirectBodyCanceled = true;
              },
            }),
            { status: 302, headers: { location: "https://evil.example/steal" } },
          );
        },
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "stripe",
      isWriteUnknown: true,
    });
    expect(redirectBodyCanceled).toBe(true);

    await expect(
      edgeFetch({
        url: "https://api.provider.test/v1/x",
        method: "GET",
        operation: "read",
        provider: "stripe",
        fetch: async () =>
          new Response(null, { status: 307, headers: { location: "https://evil.example/steal" } }),
      }),
    ).rejects.toMatchObject({
      code: "network_error",
      provider: "stripe",
      isWriteUnknown: false,
    });

    await edgeFetch({
      url: "https://api.provider.test/v1/x",
      method: "GET",
      provider: "stripe",
      redirect: "follow",
      maxResponseBytes: 10,
      fetch: async (_input, init) => {
        expect(init?.redirect).toBe("follow");
        return new Response("0123456789");
      },
    });
    const manualRedirectRes = await edgeFetchRaw({
      url: "https://api.provider.test/v1/x",
      method: "GET",
      provider: "stripe",
      redirect: "manual",
      maxResponseBytes: 0,
      fetch: async (_input, init) => {
        expect(init?.redirect).toBe("manual");
        return new Response("redirect-body", {
          status: 302,
          headers: { location: "https://proxy.example/next" },
        });
      },
    });
    expect(manualRedirectRes.status).toBe(302);
    expect(manualRedirectRes.rawText).toBe("redirect-body");

    for (const badRedirect of ["bogus", "", null]) {
      await expect(
        edgeFetchRaw({
          url: "https://api.provider.test/v1/x",
          method: "GET",
          provider: "stripe",
          redirect: badRedirect as unknown as RequestRedirect,
          fetch: fetchSpy,
        }),
      ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    }
    for (const badMax of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, "10"]) {
      await expect(
        edgeFetchRaw({
          url: "https://api.provider.test/v1/x",
          method: "GET",
          provider: "stripe",
          maxResponseBytes: badMax as unknown as number,
          fetch: fetchSpy,
        }),
      ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
      await expect(
        edgeFetch({
          url: "https://api.provider.test/v1/x",
          method: "GET",
          provider: "stripe",
          maxResponseBytes: badMax as unknown as number,
          fetch: fetchSpy,
        }),
      ).rejects.toMatchObject({ code: "validation", provider: "stripe" });
    }

    // Streaming overflow cancels the active reader and reports provider_error
    let cancelCalled = false;
    let pulls = 0;
    const overflowing = await edgeFetchRaw({
      url: "https://api.provider.test/v1/stream",
      method: "GET",
      operation: "read",
      provider: "stripe",
      maxResponseBytes: 8,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              pulls += 1;
              controller.enqueue(new Uint8Array(6));
            },
            cancel() {
              cancelCalled = true;
            },
          }),
          { status: 200 },
        ),
    }).catch((err) => err);
    expect(overflowing).toBeInstanceOf(PaymentError);
    expect(overflowing).toMatchObject({ code: "provider_error", provider: "stripe" });
    expect(cancelCalled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);

    // ...but non-stream fallback path also enforces cap
    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/fallback",
        method: "GET",
        provider: "creem",
        maxResponseBytes: 4,
        fetch: async () =>
          ({
            status: 200,
            ok: true,
            headers: new Headers(),
            body: null,
            arrayBuffer: async () => new TextEncoder().encode("12345").buffer,
          }) as unknown as Response,
      }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "creem" });

    // At-cap success, chunk normalization (DataView / ArrayBuffer / empty skipped),
    // requestId extraction, and timeout cancellation of active reader.
    const raw = await edgeFetchRaw({
      url: "https://api.provider.test/v1/ok",
      method: "GET",
      provider: "stripe",
      maxResponseBytes: 6,
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array([0x68])); // h
              controller.enqueue(new Uint8Array(0));
              controller.enqueue(
                new DataView(new TextEncoder().encode("ello").buffer) as unknown as Uint8Array,
              );
              controller.enqueue(new TextEncoder().encode("!").buffer as unknown as Uint8Array);
              controller.close();
            },
          }),
          {
            status: 200,
            headers: { "Stripe-Request-Id": " req_stream_1 " },
          },
        ),
    });
    expect(raw.rawText).toBe("hello!");
    expect(raw.requestId).toBe("req_stream_1");
    expect(raw.ok).toBe(true);

    // Reader read timeout cancels reader (activeReader cancellation path)
    let timeoutReaderCanceled = false;
    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/slow",
        method: "GET",
        provider: "stripe",
        timeoutMs: 25,
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              pull() {
                return new Promise(() => {});
              },
              cancel() {
                timeoutReaderCanceled = true;
              },
            }),
            { status: 200 },
          ),
      }),
    ).rejects.toMatchObject({ code: "network_error", provider: "stripe", isWriteUnknown: true });
    expect(timeoutReaderCanceled).toBe(true);

    // Timeout race before fetch resolves
    await expect(
      edgeFetchRaw({
        url: "https://api.provider.test/v1/slow-fetch",
        method: "GET",
        operation: "read",
        provider: "stripe",
        timeoutMs: 20,
        fetch: () => new Promise<Response>(() => {}),
      }),
    ).rejects.toMatchObject({ code: "network_error", provider: "stripe", isWriteUnknown: false });

    // Non-Response-like body with undefined body reads via arrayBuffer fallback
    const fallbackOk = await edgeFetchRaw({
      url: "https://api.provider.test/v1/resp-like",
      method: "GET",
      provider: "alipay",
      fetch: async () =>
        ({
          status: 201,
          ok: true,
          headers: undefined,
          body: null,
          arrayBuffer: async () => new TextEncoder().encode('{"ok":1}').buffer,
        }) as unknown as Response,
      maxResponseBytes: 0,
    });
    expect(fallbackOk.status).toBe(201);
    expect(fallbackOk.rawText).toBe('{"ok":1}');
    expect(fallbackOk.requestId).toBeUndefined();
  });

  it("normalizes secret lists and routes multi-provider operations via createPaymentRouter", async () => {
    expect(normalizeSecretList("  whsec_1  ", "webhookSecret", "stripe")).toEqual(["whsec_1"]);
    const deduped = normalizeSecretList(
      ["  whsec_cur ", "whsec_prev", "whsec_cur"],
      "webhookSecret",
      "stripe",
    );
    expect(deduped).toEqual(["whsec_cur", "whsec_prev"]);
    expect(Object.isFrozen(deduped)).toBe(true);

    for (const badSecret of ["", "   ", [], ["whsec_ok", "  "], 123, null, [123]]) {
      expect(() => normalizeSecretList(badSecret, "webhookSecret", "stripe")).toThrowError(
        expect.objectContaining({ code: "validation", provider: "stripe" }),
      );
    }

    const makeStubProvider = (name: string, subscription: boolean): PaymentProvider => ({
      name,
      capabilities: freezeCapabilities({
        checkoutModes: ["redirect", "qrcode"],
        oneTimePayment: true,
        subscription,
        customerPortal: subscription,
        refund: true,
        closeOrder: true,
        webhookVerify: "hmac-sha256",
      }),
      createCheckout: async (input) => ({
        provider: name,
        mode: input.mode ?? "redirect",
        orderId: input.orderId,
        providerOrderId: `${name}_${input.orderId}`,
        checkoutUrl: `https://${name}.test/${input.orderId}`,
        raw: {},
      }),
      getOrder: async (input) => ({
        provider: name,
        orderId: input.orderId ?? "ord_1",
        providerOrderId: input.providerOrderId ?? `${name}_ord_1`,
        status: "succeeded",
        money: { amount: 1000, currency: "USD" },
        metadata: {},
        raw: {},
      }),
      closeOrder: async (input) => ({
        provider: name,
        orderId: input.orderId,
        providerOrderId: input.providerOrderId,
        closed: true,
        raw: {},
      }),
      refund: async (input) => ({
        provider: name,
        refundId: input.refundId,
        providerRefundId: `re_${name}_${input.refundId}`,
        orderId: input.orderId,
        status: "succeeded",
        money: input.money,
        raw: {},
      }),
      getRefund: async (input) => ({
        provider: name,
        refundId: input.refundId ?? "ref_1",
        providerRefundId: input.providerRefundId ?? `re_${name}_1`,
        status: "succeeded",
        money: { amount: 500, currency: "USD" },
        raw: {},
      }),
      getSubscription: async (input) => ({
        provider: name,
        subscriptionId: input.subscriptionId,
        status: "active",
        cancelAtPeriodEnd: false,
        metadata: {},
        raw: {},
      }),
      cancelSubscription: async (input) => ({
        provider: name,
        subscriptionId: input.subscriptionId,
        status: input.cancelAtPeriodEnd ? "active" : "canceled",
        cancelAtPeriodEnd: Boolean(input.cancelAtPeriodEnd),
        metadata: {},
        raw: {},
      }),
      resumeSubscription: async (input) => ({
        provider: name,
        subscriptionId: input.subscriptionId,
        status: "active",
        cancelAtPeriodEnd: false,
        metadata: {},
        raw: {},
      }),
      updateSubscription: async (input) => ({
        provider: name,
        subscriptionId: input.subscriptionId,
        status: "active",
        cancelAtPeriodEnd: false,
        metadata: input.metadata ?? {},
        raw: {
          productId: input.productId,
          quantity: input.quantity,
          prorationBehavior: input.prorationBehavior,
        },
      }),
      createPortalSession: async () => ({
        provider: name,
        url: `https://${name}.test/portal`,
        raw: {},
      }),
      verifyAndParseWebhook: async () => ({
        eventId: `evt_${name}_1`,
        provider: name,
        type: "payment.succeeded",
        occurredAt: "2026-12-22T00:00:00.000Z",
        metadata: {},
        raw: {},
      }),
    });

    const stripeStub = makeStubProvider("stripe", true);
    const alipayStub = makeStubProvider("alipay", false);

    // Invalid router configs
    expect(() =>
      createPaymentRouter(null as unknown as Record<string, PaymentProvider>),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() => createPaymentRouter({})).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => createPaymentRouter({ "   ": stripeStub })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createPaymentRouter(
        { stripe: stripeStub, alipay: alipayStub },
        { defaultProvider: "wechat" as unknown as "stripe" },
      ),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    // Single-provider router auto-infers defaultProvider
    const singleRouter = createPaymentRouter({ stripe: stripeStub });
    expect(singleRouter.defaultProvider).toBe("stripe");
    expect(singleRouter.names).toEqual(["stripe"]);
    expect(Object.isFrozen(singleRouter.names)).toBe(true);
    expect(Object.isFrozen(singleRouter.providers)).toBe(true);
    expect((await singleRouter.getOrder("stripe", { orderId: "ord_single" })).provider).toBe(
      "stripe",
    );

    // Multi-provider router without defaultProvider requires explicit provider
    const multiNoDefault = createPaymentRouter({ stripe: stripeStub, alipay: alipayStub });
    expect(multiNoDefault.defaultProvider).toBeUndefined();
    expect(multiNoDefault.has(" alipay ")).toBe(true);
    expect(multiNoDefault.has("   ")).toBe(false);
    expect(multiNoDefault.has("wechat")).toBe(false);
    expect(() => multiNoDefault.resolve()).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => multiNoDefault.get("   ")).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => multiNoDefault.get("wechat")).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );

    // Multi-provider router with defaultProvider delegates all 9 methods cleanly
    const router = createPaymentRouter(
      { stripe: stripeStub, alipay: alipayStub },
      { defaultProvider: "stripe" },
    );
    expect(router.defaultProvider).toBe("stripe");
    expect(router.get().name).toBe("stripe");
    expect(router.capabilities().subscription).toBe(true);
    expect(router.capabilities("alipay").subscription).toBe(false);

    const stripeCheckout = await router.createCheckout("stripe", {
      orderId: "ord_def",
      money: { amount: 1000, currency: "USD" },
      subject: "Pro",
    });
    expect(stripeCheckout.provider).toBe("stripe");

    const routedCheckout = await router.createCheckout("alipay", {
      orderId: "ord_cn",
      money: { amount: 1000, currency: "CNY" },
      subject: "Credits",
      mode: "qrcode",
    });
    expect(routedCheckout.provider).toBe("alipay");

    expect((await router.getOrder("alipay", { orderId: "ord_cn" })).provider).toBe("alipay");
    expect((await router.closeOrder("alipay", { orderId: "ord_cn" })).provider).toBe("alipay");
    expect(
      (
        await router.refund("alipay", {
          refundId: "ref_cn",
          orderId: "ord_cn",
          money: { amount: 500, currency: "CNY" },
        })
      ).provider,
    ).toBe("alipay");
    expect((await router.getRefund("alipay", { refundId: "ref_cn" })).provider).toBe("alipay");
    expect((await router.getSubscription("stripe", { subscriptionId: "sub_1" })).provider).toBe(
      "stripe",
    );
    expect(
      (
        await router.cancelSubscription("stripe", {
          subscriptionId: "sub_1",
          cancelAtPeriodEnd: true,
        })
      ).cancelAtPeriodEnd,
    ).toBe(true);
    expect(
      (
        await router.resumeSubscription("stripe", {
          subscriptionId: "sub_1",
        })
      ).cancelAtPeriodEnd,
    ).toBe(false);
    expect(
      (
        await router.updateSubscription("stripe", {
          subscriptionId: "sub_1",
          productId: "price_pro",
          quantity: 3,
          prorationBehavior: "create_prorations",
          metadata: { seat: "3" },
        })
      ).metadata,
    ).toEqual({ seat: "3" });
    expect(
      (
        await router.createPortalSession("stripe", {
          customerId: "cus_1",
          returnUrl: "https://a.test",
        })
      ).provider,
    ).toBe("stripe");
    expect(
      (await router.verifyAndParseWebhook("alipay", { headers: {}, rawBody: "{}" })).provider,
    ).toBe("alipay");

    // listChannels() returns frozen descriptors in registration order
    const channels = router.listChannels();
    expect(Object.isFrozen(channels)).toBe(true);
    expect(channels).toHaveLength(2);
    expect(Object.isFrozen(channels[0])).toBe(true);
    expect(Object.isFrozen(channels[1])).toBe(true);
    expect(channels[0]).toEqual({
      key: "stripe",
      provider: "stripe",
      capabilities: stripeStub.capabilities,
    });
    expect(channels[1]).toEqual({
      key: "alipay",
      provider: "alipay",
      capabilities: alipayStub.capabilities,
    });

    // compactProviders() strips disabled entries and composes with createPaymentRouter()
    const compacted = compactProviders({
      " stripe ": stripeStub,
      creem: undefined,
      wechat: null,
      alipay: false,
    });
    expect(Object.keys(compacted)).toEqual(["stripe"]);
    const compactedRouter = createPaymentRouter(compacted);
    expect(compactedRouter.defaultProvider).toBe("stripe");
    expect(compactedRouter.listChannels().map((c) => c.key)).toEqual(["stripe"]);

    expect(() => compactProviders(null as unknown as Record<string, PaymentProvider>)).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => compactProviders([] as unknown as Record<string, PaymentProvider>)).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => compactProviders({ "   ": stripeStub })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() => compactProviders({ stripe: undefined, " stripe ": stripeStub })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );

    // listEligibleChannels() filters by paymentType and checkoutMode while preserving order
    const stripeOnlyRedirect: PaymentProvider = {
      ...stripeStub,
      capabilities: freezeCapabilities({
        checkoutModes: ["redirect"],
        oneTimePayment: true,
        subscription: true,
        customerPortal: true,
        refund: true,
        closeOrder: true,
        webhookVerify: "hmac-sha256",
      }),
    };
    const alipayQrRedirect: PaymentProvider = {
      ...alipayStub,
      capabilities: freezeCapabilities({
        checkoutModes: ["qrcode", "redirect"],
        oneTimePayment: true,
        subscription: false,
        customerPortal: false,
        refund: true,
        closeOrder: true,
        webhookVerify: "rsa-sha256",
      }),
    };
    const wechatStub: PaymentProvider = {
      ...makeStubProvider("wechat", false),
      capabilities: freezeCapabilities({
        checkoutModes: ["qrcode", "jsapi", "h5"],
        oneTimePayment: true,
        subscription: false,
        customerPortal: false,
        refund: true,
        closeOrder: true,
        webhookVerify: "rsa-sha256+aes-256-gcm",
      }),
    };

    const eligibilityRouter = createPaymentRouter({
      stripe: stripeOnlyRedirect,
      alipay: alipayQrRedirect,
      wechat: wechatStub,
    });

    const allEligible = eligibilityRouter.listEligibleChannels();
    expect(allEligible).toBe(eligibilityRouter.listChannels());
    expect(allEligible.map((c) => c.key)).toEqual(["stripe", "alipay", "wechat"]);
    expect(eligibilityRouter.listEligibleChannels({}).map((c) => c.key)).toEqual([
      "stripe",
      "alipay",
      "wechat",
    ]);

    const subChannels = eligibilityRouter.listEligibleChannels({ paymentType: "subscription" });
    expect(Object.isFrozen(subChannels)).toBe(true);
    expect(subChannels.map((c) => c.key)).toEqual(["stripe"]);

    const oneTimeChannels = eligibilityRouter.listEligibleChannels({ paymentType: "one_time" });
    expect(oneTimeChannels.map((c) => c.key)).toEqual(["stripe", "alipay", "wechat"]);

    const qrChannels = eligibilityRouter.listEligibleChannels({ checkoutMode: "qrcode" });
    expect(qrChannels.map((c) => c.key)).toEqual(["alipay", "wechat"]);

    const h5Channels = eligibilityRouter.listEligibleChannels({ checkoutMode: "h5" });
    expect(h5Channels.map((c) => c.key)).toEqual(["wechat"]);

    const subQrChannels = eligibilityRouter.listEligibleChannels({
      paymentType: "subscription",
      checkoutMode: "qrcode",
    });
    expect(Object.isFrozen(subQrChannels)).toBe(true);
    expect(subQrChannels).toEqual([]);

    const oneTimeRedirectChannels = eligibilityRouter.listEligibleChannels({
      paymentType: "one_time",
      checkoutMode: "redirect",
    });
    expect(oneTimeRedirectChannels.map((c) => c.key)).toEqual(["stripe", "alipay"]);
  });
});
