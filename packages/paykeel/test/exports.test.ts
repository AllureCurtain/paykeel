import * as paykeelRoot from "paykeel";
import * as paykeelAdapters from "paykeel/adapters";
import * as paykeelAlipay from "paykeel/alipay";
import * as paykeelCore from "paykeel/core";
import * as paykeelCreem from "paykeel/creem";
import * as paykeelStripe from "paykeel/stripe";
import * as paykeelTesting from "paykeel/testing";
import * as paykeelWechat from "paykeel/wechat";
import { describe, expect, it } from "vitest";

describe("paykeel — aggregator exports & encapsulation", () => {
  it("exposes typed client factory and public contracts without leaking internal WebCrypto primitives", async () => {
    expect(typeof paykeelRoot.createPaymentClient).toBe("function");
    expect(typeof paykeelCore.createPaymentClient).toBe("function");
    expect(paykeelRoot.createPaymentClient).toBe(paykeelCore.createPaymentClient);
    expect(typeof paykeelRoot.createPaymentRouter).toBe("function");
    expect(paykeelRoot.createPaymentRouter).toBe(paykeelCore.createPaymentRouter);
    expect(typeof paykeelRoot.PaymentError).toBe("function");
    expect(typeof paykeelRoot.isPaymentError).toBe("function");
    expect(Array.isArray(paykeelRoot.PAYMENT_ERROR_CODES)).toBe(true);
    expect(typeof paykeelCore.normalizeMoney).toBe("function");
    expect(typeof paykeelCore.assertMinorUnitAmount).toBe("function");
    expect(typeof paykeelCore.normalizeCurrency).toBe("function");
    expect(typeof paykeelCore.extractRawWebhook).toBe("function");
    expect(typeof paykeelCore.edgeFetch).toBe("function");
    expect(typeof paykeelCore.edgeFetchRaw).toBe("function");

    // Internal WebCrypto glue must remain encapsulated inside @paykeel/core/internal
    expect("rsaSignSha256" in paykeelRoot).toBe(false);
    expect("aes256GcmDecrypt" in paykeelRoot).toBe(false);
    expect("rsaSignSha256" in paykeelCore).toBe(false);
    expect("aes256GcmDecrypt" in paykeelCore).toBe(false);

    const client = paykeelRoot.createPaymentClient(new paykeelTesting.MockProvider());
    const session = await client.createCheckout({
      orderId: "ord_agg_1",
      money: { amount: 990, currency: "CNY" },
      subject: "Paykeel Subpath Test",
      mode: "qrcode",
    });
    expect(session.qrCodeUrl).toContain(session.providerOrderId);
  });

  it("exposes all 4 official provider subpaths, testing helpers, and framework adapters", () => {
    expect(typeof paykeelStripe.createStripeProvider).toBe("function");
    expect(Object.isFrozen(paykeelStripe.STRIPE_CAPABILITIES)).toBe(true);

    expect(typeof paykeelCreem.createCreemProvider).toBe("function");
    expect(Object.isFrozen(paykeelCreem.CREEM_CAPABILITIES)).toBe(true);

    expect(typeof paykeelAlipay.createAlipayProvider).toBe("function");
    expect(Object.isFrozen(paykeelAlipay.ALIPAY_CAPABILITIES)).toBe(true);
    expect(typeof paykeelAlipay.fenToYuan).toBe("function");
    expect(typeof paykeelAlipay.yuanToFen).toBe("function");
    expect(typeof paykeelAlipay.formatAlipayCstTimestamp).toBe("function");

    expect(typeof paykeelWechat.createWechatPayProvider).toBe("function");
    expect(Object.isFrozen(paykeelWechat.WECHATPAY_CAPABILITIES)).toBe(true);

    expect(typeof paykeelAdapters.createWebhookHandler).toBe("function");
    expect(typeof paykeelAdapters.createHonoWebhookHandler).toBe("function");
    expect(typeof paykeelAdapters.createTanStackWebhookHandler).toBe("function");
    expect(typeof paykeelAdapters.createNextWebhookHandler).toBe("function");
    expect(typeof paykeelAdapters.createWebhookRouter).toBe("function");
    expect(typeof paykeelAdapters.createHonoWebhookRouter).toBe("function");
    expect(typeof paykeelAdapters.createTanStackWebhookRouter).toBe("function");
    expect(typeof paykeelAdapters.createNextWebhookRouter).toBe("function");

    expect(typeof paykeelTesting.MockProvider).toBe("function");
    expect(typeof paykeelTesting.signMockWebhook).toBe("function");
    expect(typeof paykeelTesting.createMockWebhookRequest).toBe("function");
  });
});
