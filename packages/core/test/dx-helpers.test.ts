import { beforeAll, describe, expect, it } from "vitest";
import {
  diagnoseAlipayConfig,
  diagnoseCreemConfig,
  diagnoseStripeConfig,
  diagnoseWechatConfig,
  verifyRsaKeyPair,
} from "../src/diagnostics.js";
import { isPaymentError, PaymentError } from "../src/errors.js";
import { bytesToBase64 } from "../src/internal/webcrypto.js";
import { formatMinorUnits, formatMoney, parseMoney } from "../src/money.js";
import type { NormalizedWebhookEvent, WebhookEventType } from "../src/types.js";
import {
  createWebhookEventDispatcher,
  dispatchWebhookEvent,
  isSubscriptionPaymentEvent,
  type WebhookEventHandlers,
} from "../src/webhook-dispatch.js";

const HTTPS_API_URL = "https://api.example.test";
const HTTP_API_URL = HTTPS_API_URL.replace("https:", "http:");
const FTP_API_URL = "ftp://api.example.test";
const HTTPS_WEBHOOK_URL = "https://paykeel.test/webhook";
const HTTP_WEBHOOK_URL = HTTPS_WEBHOOK_URL.replace("https:", "http:");
const HTTP_LOCALHOST_URL = "http://localhost/hook";
const HTTPS_LOCALHOST_URL = HTTP_LOCALHOST_URL.replace("http:", "https:");

interface TestRsaKeyPair {
  privatePem: string;
  publicPem: string;
  privateBase64: string;
  publicBase64: string;
}

async function generateTestRsaKeyPair(): Promise<TestRsaKeyPair> {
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
  const privateBase64 = bytesToBase64(
    new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", keyPair.privateKey)),
  );
  const publicBase64 = bytesToBase64(
    new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", keyPair.publicKey)),
  );
  const privatePem = `-----BEGIN PRIVATE KEY-----\n${privateBase64}\n-----END PRIVATE KEY-----`;
  const publicPem = `-----BEGIN PUBLIC KEY-----\n${publicBase64}\n-----END PUBLIC KEY-----`;
  return { privatePem, publicPem, privateBase64, publicBase64 };
}

function makeEvent(
  type: WebhookEventType,
  overrides: Partial<NormalizedWebhookEvent> = {},
): NormalizedWebhookEvent {
  return {
    eventId: `evt_${type.replace(".", "_")}`,
    provider: "stripe",
    type,
    occurredAt: "2026-12-25T00:00:00.000Z",
    metadata: {},
    raw: { id: "raw_1" },
    ...overrides,
  };
}

describe("@paykeel/core — money parsing & formatting DX helpers", () => {
  it("parses major-unit decimal strings into exact minor units without floating-point drift", () => {
    // Classic IEEE-754 traps: 19.99 * 100 = 1998.9999999999998, 1.15 * 100 = 114.99999999999999
    expect(parseMoney("19.99", "usd")).toEqual({ amount: 1999, currency: "USD" });
    expect(parseMoney("1.15", "USD")).toEqual({ amount: 115, currency: "USD" });
    expect(parseMoney(" 19.5 ", " cny ")).toEqual({ amount: 1950, currency: "CNY" });
    expect(parseMoney("+10", "EUR")).toEqual({ amount: 1000, currency: "EUR" });
    expect(parseMoney("0.05", "USD")).toEqual({ amount: 5, currency: "USD" });

    // Zero-decimal, 3-decimal, and 4-decimal currencies
    expect(parseMoney("1000", "jpy")).toEqual({ amount: 1000, currency: "JPY" });
    expect(parseMoney("500", "KRW")).toEqual({ amount: 500, currency: "KRW" });
    expect(parseMoney("1.25", "KWD")).toEqual({ amount: 1250, currency: "KWD" });
    expect(parseMoney("0.050", "BHD")).toEqual({ amount: 50, currency: "BHD" });
    expect(parseMoney("1.2345", "CLF")).toEqual({ amount: 12345, currency: "CLF" });

    // Zero handling
    expect(parseMoney("0", "USD", { allowZero: true })).toEqual({ amount: 0, currency: "USD" });
    expect(parseMoney("0.00", "USD", { allowZero: true })).toEqual({ amount: 0, currency: "USD" });
    expect(parseMoney("-0.00", "USD", { allowZero: true })).toEqual({ amount: 0, currency: "USD" });

    // Exact MAX_SAFE_INTEGER boundary
    expect(parseMoney("90071992547409.91", "USD")).toEqual({
      amount: Number.MAX_SAFE_INTEGER,
      currency: "USD",
    });
  });

  it("rejects malformed strings, excess precision, negative values, zero by default, and overflow", () => {
    const badInputs: Array<[unknown, string]> = [
      [19.99, "USD"],
      [null, "USD"],
      ["", "USD"],
      ["   ", "USD"],
      ["1,000.00", "USD"],
      ["$10.00", "USD"],
      ["1e2", "USD"],
      ["10.", "USD"],
      [".50", "USD"],
      ["100.5", "JPY"],
      ["1.234", "USD"],
      ["1.2345", "KWD"],
      ["1.23456", "CLF"],
      ["0", "USD"],
      ["0.00", "USD"],
      ["-1.00", "USD"],
      ["-0.01", "USD"],
      ["90071992547409.92", "USD"],
    ];

    for (const [input, currency] of badInputs) {
      expect(() =>
        parseMoney(input as string, currency, { provider: "stripe", fieldName: "price" }),
      ).toThrowError(
        expect.objectContaining({
          code: "validation",
          provider: "stripe",
        }),
      );
    }

    // Negative rejected even when allowZero is true
    expect(() => parseMoney("-0.01", "USD", { allowZero: true })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
  });

  it("formats integer minor units into canonical decimal strings using pure integer string math", () => {
    expect(formatMinorUnits({ amount: 1990, currency: "usd" })).toBe("19.90");
    expect(formatMinorUnits({ amount: 5, currency: "USD" })).toBe("0.05");
    expect(formatMinorUnits({ amount: 0, currency: "USD" }, { allowZero: true })).toBe("0.00");
    expect(formatMinorUnits({ amount: 100, currency: "JPY" })).toBe("100");
    expect(formatMinorUnits({ amount: 50, currency: "KWD" })).toBe("0.050");
    expect(formatMinorUnits({ amount: 5, currency: "CLF" })).toBe("0.0005");
    expect(formatMinorUnits({ amount: Number.MAX_SAFE_INTEGER, currency: "USD" })).toBe(
      "90071992547409.91",
    );

    expect(() => formatMinorUnits({ amount: 19.9, currency: "USD" })).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
  });

  it("formats Money with Intl.NumberFormat preserving exact decimal digits and locales", () => {
    expect(formatMoney({ amount: 1990, currency: "USD" })).toBe("$19.90");
    expect(formatMoney({ amount: 5, currency: "USD" })).toBe("$0.05");
    expect(formatMoney({ amount: 0, currency: "USD" }, { allowZero: true })).toBe("$0.00");
    expect(
      formatMoney({ amount: 1990, currency: "USD" }, { locale: "en-US", currencyDisplay: "code" }),
    ).toContain("USD");
    expect(
      formatMoney({ amount: 1990, currency: "USD" }, { locale: "en-US", currencyDisplay: "code" }),
    ).toContain("19.90");

    const jpy = formatMoney({ amount: 1200, currency: "JPY" }, { locale: "ja-JP" });
    expect(jpy).toContain("1,200");
    expect(jpy).not.toContain(".");

    const kwd = formatMoney(
      { amount: 50, currency: "KWD" },
      { locale: "en-US", currencyDisplay: "code" },
    );
    expect(kwd).toContain("0.050");

    // Exact digits preserved even at Number.MAX_SAFE_INTEGER
    const huge = formatMoney({ amount: Number.MAX_SAFE_INTEGER, currency: "USD" });
    expect(huge).toContain("90,071,992,547,409.91");
  });
});

describe("@paykeel/core — typed webhook event dispatcher", () => {
  it("identifies subscription payment events accurately", () => {
    expect(
      isSubscriptionPaymentEvent(makeEvent("payment.succeeded", { subscriptionId: "sub_123" })),
    ).toBe(true);
    expect(
      isSubscriptionPaymentEvent(makeEvent("payment.failed", { subscriptionId: " sub_456 " })),
    ).toBe(true);
    expect(isSubscriptionPaymentEvent(makeEvent("payment.succeeded"))).toBe(false);
    expect(
      isSubscriptionPaymentEvent(makeEvent("payment.succeeded", { subscriptionId: "   " })),
    ).toBe(false);
    expect(
      isSubscriptionPaymentEvent(makeEvent("subscription.active", { subscriptionId: "sub_123" })),
    ).toBe(false);
    expect(isSubscriptionPaymentEvent(null as unknown as NormalizedWebhookEvent)).toBe(false);
  });

  it("dispatches all 11 webhook event types with narrowed types and context", async () => {
    const allTypes: WebhookEventType[] = [
      "payment.succeeded",
      "payment.failed",
      "payment.closed",
      "refund.succeeded",
      "refund.failed",
      "dispute.created",
      "dispute.closed",
      "fraud.warning",
      "subscription.active",
      "subscription.updated",
      "subscription.canceled",
    ];

    const seen: string[] = [];
    const handlers: WebhookEventHandlers<{ tag: string }> = {
      "payment.succeeded": async (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "payment.failed": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "payment.closed": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "refund.succeeded": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "refund.failed": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "dispute.created": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "dispute.closed": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "fraud.warning": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "subscription.active": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "subscription.updated": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
      "subscription.canceled": (ev, ctx) => {
        seen.push(`${ev.type}:${ctx.tag}`);
      },
    };

    const dispatch = createWebhookEventDispatcher(handlers);
    for (const type of allTypes) {
      await dispatch(makeEvent(type), { tag: "tx1" });
    }
    expect(seen).toEqual(allTypes.map((t) => `${t}:tx1`));
  });

  it("falls back to onUnhandled, blocks prototype keys, and no-ops when unhandled", async () => {
    const unhandled: string[] = [];
    const handlers: WebhookEventHandlers = {
      "payment.succeeded": () => {
        throw new Error("should not be called");
      },
      onUnhandled: async (ev) => {
        unhandled.push(ev.type);
      },
    };

    await dispatchWebhookEvent(makeEvent("refund.failed"), handlers);
    expect(unhandled).toEqual(["refund.failed"]);

    // Prototype keys must not match Object.prototype methods
    const protoEvent = {
      ...makeEvent("payment.succeeded"),
      type: "toString" as unknown as WebhookEventType,
    };
    await dispatchWebhookEvent(protoEvent, handlers);
    expect(unhandled).toEqual(["refund.failed", "toString"]);

    // Silent no-op when neither matching handler nor onUnhandled is defined
    await expect(dispatchWebhookEvent(makeEvent("fraud.warning"), {})).resolves.toBeUndefined();
  });

  it("validates event and handlers eagerly in createWebhookEventDispatcher and on dispatch", async () => {
    expect(() =>
      createWebhookEventDispatcher(null as unknown as WebhookEventHandlers),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() => createWebhookEventDispatcher([] as unknown as WebhookEventHandlers)).toThrowError(
      expect.objectContaining({ code: "validation" }),
    );
    expect(() =>
      createWebhookEventDispatcher({
        "payment.succeeded": "not-a-fn" as unknown as () => void,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createWebhookEventDispatcher({
        onUnhandled: 123 as unknown as () => void,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    // Undefined handler slots are allowed (e.g. conditional spreads)
    const dispatch = createWebhookEventDispatcher({ "payment.succeeded": undefined });
    await expect(dispatch(makeEvent("payment.succeeded"), undefined)).resolves.toBeUndefined();

    // Invalid event rejected at dispatch time
    await expect(
      dispatchWebhookEvent(null as unknown as NormalizedWebhookEvent, {}),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      dispatchWebhookEvent({ type: "   " } as unknown as NormalizedWebhookEvent, {}),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      dispatch(null as unknown as NormalizedWebhookEvent, undefined),
    ).rejects.toMatchObject({ code: "validation" });
  });
});

describe("@paykeel/core — offline config & cryptographic key diagnostics", () => {
  let pairA: TestRsaKeyPair;
  let pairB: TestRsaKeyPair;

  beforeAll(async () => {
    [pairA, pairB] = await Promise.all([generateTestRsaKeyPair(), generateTestRsaKeyPair()]);
  });

  it("verifyRsaKeyPair verifies matching pairs, detects mismatched pairs, and rejects invalid keys", async () => {
    expect(await verifyRsaKeyPair(pairA.privatePem, pairA.publicPem, "alipay")).toBe(true);
    expect(await verifyRsaKeyPair(pairA.privateBase64, pairA.publicBase64, "alipay")).toBe(true);
    expect(await verifyRsaKeyPair(pairA.privatePem, pairB.publicPem, "wechat")).toBe(false);

    await expect(verifyRsaKeyPair("not-a-private-key", pairA.publicPem, "alipay")).rejects.toThrow(
      PaymentError,
    );
    try {
      await verifyRsaKeyPair(pairA.privatePem, "not-a-public-key", "wechat");
      expect.unreachable("should have thrown");
    } catch (err) {
      expect(isPaymentError(err)).toBe(true);
      if (isPaymentError(err)) {
        expect(err.provider).toBe("wechat");
      }
    }
  });

  it("diagnoseStripeConfig validates apiKey prefixes, mode consistency, webhookSecret, baseUrl, and integrationIdentifier", async () => {
    const clean = await diagnoseStripeConfig({
      apiKey: "rk_live_1234567890",
      webhookSecret: ["whsec_current", "whsec_previous"],
      mode: "live",
      baseUrl: HTTPS_API_URL,
      integrationIdentifier: "my-saas_1.0",
    });
    expect(clean.ok).toBe(true);
    expect(clean.provider).toBe("stripe");
    expect(clean.checks.every((c) => c.level === "pass")).toBe(true);

    const invalidCharId = await diagnoseStripeConfig({
      apiKey: "rk_live_1234567890",
      webhookSecret: "whsec_current",
      integrationIdentifier: "my-saas/1.0",
    });
    expect(invalidCharId.ok).toBe(false);
    expect(
      invalidCharId.checks.some(
        (c) => c.id === "integrationIdentifier.invalid" && c.level === "error",
      ),
    ).toBe(true);

    // sk_test_ warns to prefer restricted rk_* keys
    const skWarn = await diagnoseStripeConfig({
      apiKey: "sk_test_1234567890",
      webhookSecret: "raw_secret_without_prefix",
      mode: "test",
    });
    expect(skWarn.ok).toBe(true);
    expect(
      skWarn.checks.some((c) => c.id === "apiKey.restrictedRecommended" && c.level === "warn"),
    ).toBe(true);
    expect(skWarn.checks.some((c) => c.id === "webhookSecret.prefix" && c.level === "warn")).toBe(
      true,
    );

    // Mode mismatch & unknown prefix without mode
    const mismatch = await diagnoseStripeConfig({
      apiKey: "rk_live_1234567890",
      mode: "test",
      webhookSecret: "whsec_123",
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.checks.some((c) => c.id === "mode.mismatch" && c.level === "error")).toBe(true);

    const unknownNoMode = await diagnoseStripeConfig({
      apiKey: "custom_proxy_token",
      webhookSecret: "whsec_123",
    });
    expect(unknownNoMode.ok).toBe(false);
    expect(
      unknownNoMode.checks.some((c) => c.id === "apiKey.prefixUnknown" && c.level === "error"),
    ).toBe(true);

    const unknownWithMode = await diagnoseStripeConfig({
      apiKey: "custom_proxy_token",
      mode: "test",
      webhookSecret: "whsec_123",
      baseUrl: HTTP_API_URL,
    });
    expect(unknownWithMode.ok).toBe(true);
    expect(
      unknownWithMode.checks.some((c) => c.id === "apiKey.prefixUnknown" && c.level === "warn"),
    ).toBe(true);
    expect(unknownWithMode.checks.some((c) => c.id === "baseUrl.valid" && c.level === "pass")).toBe(
      true,
    );

    // Missing required fields, invalid mode, invalid baseUrl, blank integrationIdentifier
    const broken = await diagnoseStripeConfig({
      apiKey: "",
      webhookSecret: [],
      mode: "staging",
      baseUrl: FTP_API_URL,
      integrationIdentifier: "   ",
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.some((c) => c.id === "apiKey.missing" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "webhookSecret.missing" && c.level === "error")).toBe(
      true,
    );
    expect(broken.checks.some((c) => c.id === "mode.invalid" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "baseUrl.invalid" && c.level === "error")).toBe(true);
    expect(
      broken.checks.some((c) => c.id === "integrationIdentifier.invalid" && c.level === "error"),
    ).toBe(true);

    // Non-object config
    const invalidObj = await diagnoseStripeConfig(null as unknown as Record<string, never>);
    expect(invalidObj.ok).toBe(false);
    expect(invalidObj.checks.some((c) => c.id === "config.invalid" && c.level === "error")).toBe(
      true,
    );
  });

  it("diagnoseCreemConfig validates apiKey prefixes, mode, webhookSecret, and baseUrl", async () => {
    const clean = await diagnoseCreemConfig({
      apiKey: "creem_test_abcdef",
      webhookSecret: "creem_wh_secret",
      mode: "test",
      baseUrl: HTTPS_API_URL,
    });
    expect(clean.ok).toBe(true);
    expect(clean.provider).toBe("creem");
    expect(clean.checks.every((c) => c.level === "pass")).toBe(true);

    const liveClean = await diagnoseCreemConfig({
      apiKey: "creem_live_abcdef",
      webhookSecret: ["sec_1", "sec_2"],
    });
    expect(liveClean.ok).toBe(true);

    const mismatch = await diagnoseCreemConfig({
      apiKey: "creem_live_abcdef",
      mode: "test",
      webhookSecret: "sec_1",
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.checks.some((c) => c.id === "mode.mismatch" && c.level === "error")).toBe(true);

    const unknownNoMode = await diagnoseCreemConfig({
      apiKey: "opaque_key",
      webhookSecret: "sec_1",
    });
    expect(unknownNoMode.ok).toBe(false);
    expect(
      unknownNoMode.checks.some((c) => c.id === "apiKey.prefixUnknown" && c.level === "error"),
    ).toBe(true);

    const unknownWithMode = await diagnoseCreemConfig({
      apiKey: "opaque_key",
      mode: "live",
      webhookSecret: "sec_1",
      baseUrl: HTTP_API_URL,
    });
    expect(unknownWithMode.ok).toBe(true);
    expect(
      unknownWithMode.checks.some((c) => c.id === "apiKey.prefixUnknown" && c.level === "warn"),
    ).toBe(true);
    expect(unknownWithMode.checks.some((c) => c.id === "baseUrl.valid" && c.level === "pass")).toBe(
      true,
    );

    const broken = await diagnoseCreemConfig({
      apiKey: "   ",
      webhookSecret: "",
      mode: "dev",
      baseUrl: "not-a-url",
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.some((c) => c.id === "apiKey.missing" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "webhookSecret.missing" && c.level === "error")).toBe(
      true,
    );
    expect(broken.checks.some((c) => c.id === "mode.invalid" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "baseUrl.invalid" && c.level === "error")).toBe(true);

    const invalidObj = await diagnoseCreemConfig(null as unknown as Record<string, never>);
    expect(invalidObj.ok).toBe(false);
    expect(invalidObj.checks.some((c) => c.id === "config.invalid" && c.level === "error")).toBe(
      true,
    );
  });

  it("diagnoseAlipayConfig verifies RSA keys, catches swapped app/platform public keys, and checks URLs & sellerId", async () => {
    const clean = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      privateKey: pairA.privatePem,
      alipayPublicKey: pairB.publicPem,
      sellerId: "2088102146225135",
      sandbox: false,
      defaultNotifyUrl: HTTPS_WEBHOOK_URL,
      baseUrl: HTTPS_API_URL,
    });
    expect(clean.ok).toBe(true);
    expect(clean.provider).toBe("alipay");
    expect(clean.checks.every((c) => c.level === "pass")).toBe(true);

    // CRITICAL: detect swapped keypair (user pasted App Public Key as alipayPublicKey)
    const swapped = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      privateKey: pairA.privatePem,
      alipayPublicKey: [pairB.publicPem, pairA.publicPem],
      sandbox: true,
    });
    expect(swapped.ok).toBe(false);
    expect(swapped.checks.some((c) => c.id === "keypair.swapped" && c.level === "error")).toBe(
      true,
    );

    // Production warnings: missing sellerId, missing/non-HTTPS/localhost defaultNotifyUrl
    const prodWarnings = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      privateKey: pairA.privateBase64,
      alipayPublicKey: pairB.publicBase64,
      defaultNotifyUrl: HTTP_LOCALHOST_URL,
    });
    expect(prodWarnings.ok).toBe(true);
    expect(prodWarnings.checks.some((c) => c.id === "sellerId.missing" && c.level === "warn")).toBe(
      true,
    );
    expect(
      prodWarnings.checks.some((c) => c.id === "defaultNotifyUrl.insecure" && c.level === "warn"),
    ).toBe(true);

    const missingNotify = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      privateKey: pairA.privatePem,
      alipayPublicKey: pairB.publicPem,
      sandbox: true,
    });
    expect(missingNotify.ok).toBe(true);
    expect(
      missingNotify.checks.some((c) => c.id === "defaultNotifyUrl.missing" && c.level === "warn"),
    ).toBe(true);

    const httpsLocalhost = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      privateKey: pairA.privatePem,
      alipayPublicKey: pairB.publicPem,
      sellerId: "2088102146225135",
      defaultNotifyUrl: HTTPS_LOCALHOST_URL,
    });
    expect(httpsLocalhost.ok).toBe(true);
    expect(
      httpsLocalhost.checks.some((c) => c.id === "defaultNotifyUrl.insecure" && c.level === "warn"),
    ).toBe(true);

    // Missing keys & invalid protocol
    const missingKeys = await diagnoseAlipayConfig({
      appId: "2021000123456789",
      defaultNotifyUrl: FTP_API_URL,
    });
    expect(missingKeys.ok).toBe(false);
    expect(
      missingKeys.checks.some((c) => c.id === "privateKey.missing" && c.level === "error"),
    ).toBe(true);
    expect(
      missingKeys.checks.some((c) => c.id === "alipayPublicKey.missing" && c.level === "error"),
    ).toBe(true);
    expect(
      missingKeys.checks.some((c) => c.id === "defaultNotifyUrl.invalid" && c.level === "error"),
    ).toBe(true);

    // Invalid keys, missing appId, invalid URLs
    const broken = await diagnoseAlipayConfig({
      appId: "",
      privateKey: "bad-private-key",
      alipayPublicKey: "bad-public-key",
      defaultNotifyUrl: "not-a-url",
      baseUrl: FTP_API_URL,
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.some((c) => c.id === "appId.missing" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "privateKey.invalid" && c.level === "error")).toBe(
      true,
    );
    expect(
      broken.checks.some((c) => c.id === "alipayPublicKey.invalid" && c.level === "error"),
    ).toBe(true);
    expect(
      broken.checks.some((c) => c.id === "defaultNotifyUrl.invalid" && c.level === "error"),
    ).toBe(true);
    expect(broken.checks.some((c) => c.id === "baseUrl.invalid" && c.level === "error")).toBe(true);

    const invalidObj = await diagnoseAlipayConfig(null as unknown as Record<string, never>);
    expect(invalidObj.ok).toBe(false);
    expect(invalidObj.checks.some((c) => c.id === "config.invalid" && c.level === "error")).toBe(
      true,
    );
  });

  it("diagnoseWechatConfig verifies 32-byte apiV3Key, RSA keys, keypair.swapped, PUB_KEY_ID_, and HTTPS notifyUrl", async () => {
    const clean = await diagnoseWechatConfig({
      appId: "wx1234567890abcdef",
      mchId: "1900000109",
      mchSerialNo: "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C",
      apiV3Key: "0123456789abcdef0123456789abcdef",
      privateKey: pairA.privatePem,
      wechatpayPublicKey: pairB.publicPem,
      wechatpayPublicKeyId: "PUB_KEY_ID_0114232134912410000000000000",
      additionalPublicKeys: {
        PUB_KEY_ID_LEGACY: pairB.publicPem,
      },
      defaultNotifyUrl: HTTPS_WEBHOOK_URL,
      baseUrl: HTTPS_API_URL,
    });
    expect(clean.ok).toBe(true);
    expect(clean.provider).toBe("wechat");
    expect(clean.checks.every((c) => c.level === "pass")).toBe(true);

    // CRITICAL: detect swapped keypair on primary wechatpayPublicKey
    const swappedPrimary = await diagnoseWechatConfig({
      appId: "wx1234567890abcdef",
      mchId: "1900000109",
      mchSerialNo: "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C",
      apiV3Key: "0123456789abcdef0123456789abcdef",
      privateKey: pairA.privatePem,
      wechatpayPublicKey: pairA.publicPem,
      wechatpayPublicKeyId: "PUB_KEY_ID_0114232134912410000000000000",
      defaultNotifyUrl: HTTPS_WEBHOOK_URL,
    });
    expect(swappedPrimary.ok).toBe(false);
    expect(
      swappedPrimary.checks.some((c) => c.id === "keypair.swapped" && c.level === "error"),
    ).toBe(true);

    // CRITICAL: detect swapped keypair inside additionalPublicKeys
    const swappedAdditional = await diagnoseWechatConfig({
      appId: "wx1234567890abcdef",
      mchId: "1900000109",
      mchSerialNo: "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C",
      apiV3Key: "0123456789abcdef0123456789abcdef",
      privateKey: pairA.privatePem,
      wechatpayPublicKey: pairB.publicPem,
      wechatpayPublicKeyId: "PUB_KEY_ID_0114232134912410000000000000",
      additionalPublicKeys: {
        PUB_KEY_ID_WRONG: pairA.publicPem,
      },
      defaultNotifyUrl: HTTPS_WEBHOOK_URL,
    });
    expect(swappedAdditional.ok).toBe(false);
    expect(
      swappedAdditional.checks.some((c) => c.id === "keypair.swapped" && c.level === "error"),
    ).toBe(true);

    // UTF-8 byte length check on apiV3Key: 10 Chinese chars (30 bytes) + "ab" (2 bytes) = 32 bytes OK
    const utf8Exact32 = await diagnoseWechatConfig({
      appId: "wx1234567890abcdef",
      mchId: "1900000109",
      mchSerialNo: "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C",
      apiV3Key: "微信支付密钥测试十个ab",
      privateKey: pairA.privatePem,
      wechatpayPublicKey: pairB.publicPem,
      wechatpayPublicKeyId: "CERT_SERIAL_1234",
      defaultNotifyUrl: HTTPS_LOCALHOST_URL,
    });
    expect(utf8Exact32.ok).toBe(true);
    expect(
      utf8Exact32.checks.some((c) => c.id === "wechatpayPublicKeyId.prefix" && c.level === "warn"),
    ).toBe(true);
    expect(
      utf8Exact32.checks.some((c) => c.id === "defaultNotifyUrl.localhost" && c.level === "warn"),
    ).toBe(true);

    // Non-HTTPS notify URL, wrong byte-length apiV3Key (32 chars with multibyte > 32 bytes), bad keys
    const broken = await diagnoseWechatConfig({
      appId: "",
      mchId: "",
      mchSerialNo: "",
      apiV3Key: "é".repeat(32),
      privateKey: "bad-key",
      wechatpayPublicKey: "bad-pub",
      additionalPublicKeys: { bad_entry: "not-a-pem", empty_entry: "   " },
      defaultNotifyUrl: HTTP_WEBHOOK_URL,
      baseUrl: FTP_API_URL,
    });
    expect(broken.ok).toBe(false);
    expect(broken.checks.some((c) => c.id === "appId.missing" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "mchId.missing" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "mchSerialNo.missing" && c.level === "error")).toBe(
      true,
    );
    expect(broken.checks.some((c) => c.id === "apiV3Key.length" && c.level === "error")).toBe(true);
    expect(broken.checks.some((c) => c.id === "privateKey.invalid" && c.level === "error")).toBe(
      true,
    );
    expect(
      broken.checks.some((c) => c.id === "wechatpayPublicKey.invalid" && c.level === "error"),
    ).toBe(true);
    expect(
      broken.checks.some((c) => c.id === "additionalPublicKeys.invalid" && c.level === "error"),
    ).toBe(true);
    expect(
      broken.checks.some((c) => c.id === "defaultNotifyUrl.httpsRequired" && c.level === "error"),
    ).toBe(true);
    expect(broken.checks.some((c) => c.id === "baseUrl.invalid" && c.level === "error")).toBe(true);

    // Missing keys & invalid additionalPublicKeys container & malformed URL
    const missingWechat = await diagnoseWechatConfig({
      additionalPublicKeys: [] as unknown as Record<string, string>,
      defaultNotifyUrl: "not-a-url",
    });
    expect(missingWechat.ok).toBe(false);
    expect(
      missingWechat.checks.some((c) => c.id === "apiV3Key.missing" && c.level === "error"),
    ).toBe(true);
    expect(
      missingWechat.checks.some((c) => c.id === "privateKey.missing" && c.level === "error"),
    ).toBe(true);
    expect(
      missingWechat.checks.some(
        (c) => c.id === "wechatpayPublicKey.missing" && c.level === "error",
      ),
    ).toBe(true);
    expect(
      missingWechat.checks.some(
        (c) => c.id === "additionalPublicKeys.invalid" && c.level === "error",
      ),
    ).toBe(true);
    expect(
      missingWechat.checks.some((c) => c.id === "defaultNotifyUrl.invalid" && c.level === "error"),
    ).toBe(true);

    // Missing optional wechatpayPublicKeyId and missing defaultNotifyUrl emit warnings
    const warns = await diagnoseWechatConfig({
      appId: "wx1234567890abcdef",
      mchId: "1900000109",
      mchSerialNo: "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C",
      apiV3Key: "0123456789abcdef0123456789abcdef",
      privateKey: pairA.privatePem,
      wechatpayPublicKey: pairB.publicPem,
      baseUrl: HTTP_API_URL,
    });
    expect(warns.ok).toBe(true);
    expect(
      warns.checks.some((c) => c.id === "wechatpayPublicKeyId.missing" && c.level === "warn"),
    ).toBe(true);
    expect(
      warns.checks.some((c) => c.id === "defaultNotifyUrl.missing" && c.level === "warn"),
    ).toBe(true);
    expect(warns.checks.some((c) => c.id === "baseUrl.valid" && c.level === "pass")).toBe(true);

    const invalidObj = await diagnoseWechatConfig(null as unknown as Record<string, never>);
    expect(invalidObj.ok).toBe(false);
    expect(invalidObj.checks.some((c) => c.id === "config.invalid" && c.level === "error")).toBe(
      true,
    );
  });
});
