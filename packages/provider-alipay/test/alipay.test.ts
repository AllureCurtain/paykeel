import { PaymentError } from "@paykeel/core";
import { bytesToBase64, rsaSignSha256, rsaVerifySha256 } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import {
  ALIPAY_CAPABILITIES,
  createAlipayProvider,
  fenToYuan,
  formatAlipayCstTimestamp,
  yuanToFen,
} from "../src/index.js";

const APP_ID = "2021000000000001";
const FIXED_NOW_MS = Date.UTC(2026, 5, 15, 4, 30, 0); // 2026-06-15 12:30:00 CST (UTC+8)
const FIXED_NONCE = "nonce-fixed-001";
const LOCAL_BASE = "http://localhost:8787";

async function signedJsonResponse(
  body: unknown,
  platformPrivateKeyPem: string,
  status = 200,
): Promise<Response> {
  const rawBody = JSON.stringify(body);
  const timestamp = String(FIXED_NOW_MS);
  const nonce = "resp-nonce-001";
  const sig = await rsaSignSha256(platformPrivateKeyPem, `${timestamp}\n${nonce}\n${rawBody}\n`);
  return new Response(rawBody, {
    status,
    headers: {
      "Content-Type": "application/json",
      "alipay-timestamp": timestamp,
      "alipay-nonce": nonce,
      "alipay-signature": sig,
    },
  });
}

async function generateRsa2048PemPair(): Promise<{ privateKeyPem: string; publicKeyPem: string }> {
  const pair = await globalThis.crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(await globalThis.crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await globalThis.crypto.subtle.exportKey("spki", pair.publicKey));
  return {
    privateKeyPem: `-----BEGIN PRIVATE KEY-----\n${bytesToBase64(pkcs8)}\n-----END PRIVATE KEY-----`,
    publicKeyPem: `-----BEGIN PUBLIC KEY-----\n${bytesToBase64(spki)}\n-----END PUBLIC KEY-----`,
  };
}

describe("@paykeel/provider-alipay", () => {
  it("converts integer fen/yuan and formats UTC+8 timestamps deterministically", () => {
    expect(fenToYuan(1)).toBe("0.01");
    expect(fenToYuan(10)).toBe("0.10");
    expect(fenToYuan(1999)).toBe("19.99");
    expect(fenToYuan(100000)).toBe("1000.00");

    expect(yuanToFen("0.01")).toBe(1);
    expect(yuanToFen("0.1")).toBe(10);
    expect(yuanToFen("19.99")).toBe(1999);
    expect(yuanToFen("1000")).toBe(100000);

    expect(formatAlipayCstTimestamp(FIXED_NOW_MS)).toBe("2026-06-15 12:30:00");
  });

  it("freezes capabilities and gates subscription checkout as well as subscription/portal methods", async () => {
    const keys = await generateRsa2048PemPair();
    expect(Object.isFrozen(ALIPAY_CAPABILITIES)).toBe(true);
    expect(ALIPAY_CAPABILITIES.subscription).toBe(false);
    expect(ALIPAY_CAPABILITIES.customerPortal).toBe(false);
    expect(ALIPAY_CAPABILITIES.webhookVerify).toBe("rsa-sha256");

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: keys.privateKeyPem,
      alipayPublicKey: keys.publicKeyPem,
      sandbox: true,
    });

    await expect(
      alipay.createCheckout({
        orderId: "ord_sub_1",
        money: { amount: 1999, currency: "CNY" },
        subject: "Monthly Plan",
        paymentType: "subscription",
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    await expect(alipay.getSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(alipay.cancelSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(alipay.resumeSubscription({ subscriptionId: "sub_1" })).rejects.toThrow(
      PaymentError,
    );
    await expect(alipay.resumeSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
      provider: "alipay",
    });
    await expect(
      alipay.updateSubscription({ subscriptionId: "sub_1", quantity: 2 }),
    ).rejects.toThrow(PaymentError);
    await expect(
      alipay.updateSubscription({ subscriptionId: "sub_1", quantity: 2 }),
    ).rejects.toMatchObject({
      code: "unsupported",
      provider: "alipay",
    });
    await expect(
      alipay.createPortalSession({ customerId: "cus_1", returnUrl: LOCAL_BASE }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("builds RSA2-signed gateway.do redirect URLs for PC page.pay and mobile wap.pay", async () => {
    const appKeys = await generateRsa2048PemPair();
    const fetchMock = vi.fn();

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: appKeys.publicKeyPem,
      sandbox: true,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
    });

    const redirectSession = await alipay.createCheckout({
      orderId: "ord_page_1",
      money: { amount: 9900, currency: "CNY" },
      subject: "Desktop VIP",
      mode: "redirect",
      successUrl: `${LOCAL_BASE}/return`,
      notifyUrl: `${LOCAL_BASE}/notify`,
      metadata: { userId: "u_123" },
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(redirectSession.mode).toBe("redirect");
    expect(redirectSession.checkoutUrl).toBeDefined();

    const parsed = new URL(redirectSession.checkoutUrl!);
    expect(parsed.pathname).toBe("/gateway.do");
    expect(parsed.searchParams.get("method")).toBe("alipay.trade.page.pay");
    expect(parsed.searchParams.get("timestamp")).toBe("2026-06-15 12:30:00");

    const sign = parsed.searchParams.get("sign")!;
    const entries = [...parsed.searchParams.entries()]
      .filter(([k, v]) => k !== "sign" && v.length > 0)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const expectedSignContent = entries.map(([k, v]) => `${k}=${v}`).join("&");
    expect(await rsaVerifySha256(appKeys.publicKeyPem, expectedSignContent, sign)).toBe(true);
  });

  it("signs V3 requests, verifies synchronous response signatures, and preserves single refund delta", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsedUrl = new URL(String(input));
      expect(parsedUrl.hostname).toContain("openapi-sandbox");
      expect(parsedUrl.pathname.startsWith("/v3/alipay/trade/")).toBe(true);

      const headers = new Headers(init?.headers);
      expect(headers.get("Alipay-Request-Id")).toBe(FIXED_NONCE);
      const auth = headers.get("Authorization") ?? "";
      const match =
        /^ALIPAY-SHA256withRSA (app_id=[^,]+,timestamp=[^,]+,nonce=[^,]+),sign=(.+)$/.exec(auth);
      expect(match).not.toBeNull();
      const path = parsedUrl.pathname;
      const bodyText = String(init?.body ?? "");
      const signingContent = `${match![1]}\nPOST\n${path}\n${bodyText}\n`;
      expect(await rsaVerifySha256(appKeys.publicKeyPem, signingContent, match![2]!)).toBe(true);

      if (path.endsWith("/precreate")) {
        const body = JSON.parse(bodyText);
        expect(body.total_amount).toBe("19.99");
        expect(body.passback_params).toBe(encodeURIComponent(JSON.stringify({ userId: "u_9" })));
        return signedJsonResponse(
          {
            out_trade_no: "ord_ali_1",
            qr_code: `${LOCAL_BASE}/qr/ord_ali_1`,
          },
          platformKeys.privateKeyPem,
        );
      }
      if (path.endsWith("/query")) {
        return signedJsonResponse(
          {
            out_trade_no: "ord_ali_1",
            trade_no: "2025061500001",
            trade_status: "TRADE_SUCCESS",
            total_amount: "19.99",
            send_pay_date: "2025-06-15 12:30:00",
          },
          platformKeys.privateKeyPem,
        );
      }
      if (path.endsWith("/close")) {
        return signedJsonResponse(
          {
            out_trade_no: "ord_ali_1",
            trade_no: "2025061500001",
          },
          platformKeys.privateKeyPem,
        );
      }
      if (path.endsWith("/refund")) {
        const body = JSON.parse(bodyText);
        expect(body.out_request_no).toBe("ref_ali_2");
        expect(body.refund_amount).toBe("5.00");
        // Simulate cumulative refund_fee (15.00 = prior 10.00 + current 5.00)
        return signedJsonResponse(
          {
            out_trade_no: "ord_ali_1",
            trade_no: "2025061500001",
            fund_change: "Y",
            refund_fee: "15.00",
          },
          platformKeys.privateKeyPem,
        );
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      sandbox: true,
      requireResponseSignature: true,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    const checkout = await alipay.createCheckout({
      orderId: "ord_ali_1",
      money: { amount: 1999, currency: "CNY" },
      subject: "VIP Plan",
      metadata: { userId: "u_9" },
    });
    expect(checkout.mode).toBe("qrcode");
    expect(checkout.qrCodeUrl).toBe(`${LOCAL_BASE}/qr/ord_ali_1`);

    const order = await alipay.getOrder({ orderId: "ord_ali_1" });
    expect(order.status).toBe("succeeded");
    expect(order.providerOrderId).toBe("2025061500001");
    expect(order.money).toEqual({ amount: 1999, currency: "CNY" });

    const closed = await alipay.closeOrder({ orderId: "ord_ali_1" });
    expect(closed.closed).toBe(true);

    const refund = await alipay.refund({
      refundId: "ref_ali_2",
      orderId: "ord_ali_1",
      money: { amount: 500, currency: "CNY" },
    });
    expect(refund.status).toBe("succeeded");
    // Must report this single refund's delta (500 fen), NOT Alipay's cumulative 1500 fen!
    expect(refund.money).toEqual({ amount: 500, currency: "CNY" });

    // Tampered synchronous V3 response signature must be rejected
    const tamperedAlipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      fetch: async () =>
        new Response(
          '{"out_trade_no":"ord_tampered","trade_status":"TRADE_SUCCESS","total_amount":"99.00"}',
          {
            status: 200,
            headers: {
              "Content-Type": "application/json",
              "alipay-timestamp": String(FIXED_NOW_MS),
              "alipay-nonce": "nonce",
              "alipay-signature": "aW52YWxpZF9zaWc=",
            },
          },
        ),
    });
    await expect(tamperedAlipay.getOrder({ orderId: "ord_tampered" })).rejects.toMatchObject({
      code: "signature_invalid",
    });
  });

  it("verifies RSA2 payment & partial-refund async notifications and decodes passback_params metadata", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
    });

    async function signNotifyParams(rawParams: Record<string, string>): Promise<string> {
      const params = new URLSearchParams(rawParams);
      const sorted = [...params.entries()]
        .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const signContent = sorted.map(([k, v]) => `${k}=${v}`).join("&");
      const sign = await rsaSignSha256(platformKeys.privateKeyPem, signContent);
      params.set("sign", sign);
      return params.toString();
    }

    const paidBody = await signNotifyParams({
      app_id: APP_ID,
      notify_id: "notify_001",
      notify_time: "2025-06-15 12:30:05",
      out_trade_no: "ord_ali_88",
      trade_no: "2025061588888",
      trade_status: "TRADE_SUCCESS",
      total_amount: "88.50",
      passback_params: encodeURIComponent(JSON.stringify({ userId: "usr_88" })),
      sign_type: "RSA2",
    });

    const paidEvent = await alipay.verifyAndParseWebhook({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: paidBody,
    });
    expect(paidEvent.type).toBe("payment.succeeded");
    expect(paidEvent.amount).toBe(8850);
    expect(paidEvent.metadata).toEqual({ userId: "usr_88" });

    // Partial refund notification still carries trade_status=TRADE_SUCCESS + gmt_refund/out_biz_no
    const partialRefundBody = await signNotifyParams({
      app_id: APP_ID,
      notify_id: "notify_refund_001",
      notify_time: "2025-06-15 13:00:00",
      gmt_refund: "2025-06-15 12:59:58",
      out_trade_no: "ord_ali_88",
      trade_no: "2025061588888",
      out_biz_no: "ref_partial_1",
      trade_status: "TRADE_SUCCESS",
      total_amount: "88.50",
      refund_fee: "20.00",
      send_back_fee: "20.00",
      sign_type: "RSA2",
    });

    const refundEvent = await alipay.verifyAndParseWebhook({
      headers: { "content-type": "application/x-www-form-urlencoded" },
      rawBody: partialRefundBody,
    });
    expect(refundEvent.type).toBe("refund.succeeded");
    expect(refundEvent.refundId).toBe("ref_partial_1");
    expect(refundEvent.amount).toBe(2000);
    expect(refundEvent.currency).toBe("CNY");
  });

  it("leaves providerOrderId undefined on checkout, honors redirectTarget override & quit_url, signs ISV appAuthToken, supports getRefund, and validates webhook tenant fields + X.509 certs", async () => {
    const appKeys = await generateRsa2048PemPair();
    const certPrivateKey = `-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDi2tUn4RbNRbmH
fHj2kdzDAXjBbiSWZDJtsZOo8l2OxEYKQj0yd8IUClxvIefMyjq894YHbQAehTDr
gEDWAXbzZa1ZgDpkFCxAkBBXyKiCcrbLfn0KYxNq3BTHdDSxbhBzcNk40SmnfMxN
FCW6jsqKpDV5+xZncmBsbxa6hLchYUjzoctQKQ8u/2sX5c16RjUxInJQfpkCbep0
M/iAt8QnrzEK7SPux7orcjeTzm/u9ZmyUGNYRft1Yk/c9SrrhheolUzP12RpPU7H
UFE58JP092Ykz/2cRZu/Nw5F4dBytkXA0QYXBGfQ+g/NJVxi3HI4DVqBoUsGTPjf
SCCfdJqrAgMBAAECggEAE3Vs4kJS9+Gas+3v3EqPsqRuLL1bYxEOKE2amlvLvaLF
VTzwTeNq4NgwrJGudekE18+tjfaCE5weIZ07MoAmqWMX1v0CRTJbx1/0HuuF1Mat
OlBLvnfYIwrkt2UW3f9QZu6Pm2mJlqXESnpHcDSuV+0U7zUj61Sqw7JVs0MOCE1M
IQtbFPpxyVVW/AnM/FAqxUe7VhNUhMiJCX5UpsoAdXGb7A5g3vPBx8x4ugYRFLQq
9t9SjzFqmVcMeFy32Et8nx/re1mhkA3e+OEQOpzajp+3ZL1t3z6ij6PRI8iGFrcX
kCuX5RQCYJqRs/DW30r+Y0Lj17o1Mn9dOyvbdw+gUQKBgQD0/O/H0axFw5reUh58
6ScsnIM3Jx8kY+3j3aw0x5u62N+FB7oSwn1tAADe/d59TJf7HrluM5hcvVwRaaCS
8mxvcEbq4iZVyjKphbYronhG+c4qnGx20+MUVPHYBAAiv9z5C3JN7dZ3tTN84foq
YcJOKnV+0vgHaK53hZ93/RuEsQKBgQDtDTzy4Tc8aq5grFTw+XH1AEEeWAsREJLu
ytah2+rdgFrkYf+5hG0PammOwUzdw82X4WF5gMKT3mhMjIz8HRtYiynPO881TG+g
yDE95tdm8Im1AuAMjAWjKK0kmzMhsxF7jn61NzuUOj53Hcit42qforMQLxSDUOe4
6B/9Fz5cGwKBgHErTpCdmNj5TNcaVB8bjQ8clbiqh8ZFqySxx9TxyEx91nMbaKc1
1L6/W6em2lpDQYmtXbc8ekuM5bTdeGGpPtITqY7jPRYwO0r4C3kIqksPJl+ktq4F
n0ZLHxTMdEuZGbipwvmgvou51rj/opJlal61WmVli1HQ15c60Lma4FVhAoGBAJsM
l5r9eFWKKbiNv5lGbyUjH3SrfcGRp6mM/sorv/lVZR4Qg2VimrsEjTqUcKR019rJ
zinc8Ggrhuja3bRhjWtiytwDcMqZzkHJ73tfq/Bm0IuW79kFFQLdLjLNWKpoJ707
POFm2Q9g8U6UKpiiMTFtB9ZEFRS3LHmjSpkORPmVAoGAAR8aXkvj26MXnpUaQDwG
qlBkjSx6g1MYGWq/cpZHRBwgZ2XJsUUkPpdA3Yun+HTzfBRqBdguswkKolpEsZmX
cPE+rL5C+xmHzt11/0uaQ21ghfJRhqfqk5KKvL/9Tvay3vb/pRfhrpn/HoSuAgze
fOo71hmjbeYAl5AzGPAhF94=
-----END PRIVATE KEY-----`;
    const certPem = `-----BEGIN CERTIFICATE-----
MIIDHDCCAgSgAwIBAgIUMdVWjCA/TvU3GT5Et4oh/O5sqLYwDQYJKoZIhvcNAQEL
BQAwLjEaMBgGA1UEAwwRUGF5a2VlbCBUZXN0IENlcnQxEDAOBgNVBAoMB1BheWtl
ZWwwHhcNMjYxMjE3MDkzODAzWhcNMzYxMjE0MDkzODAzWjAuMRowGAYDVQQDDBFQ
YXlrZWVsIFRlc3QgQ2VydDEQMA4GA1UECgwHUGF5a2VlbDCCASIwDQYJKoZIhvcN
AQEBBQADggEPADCCAQoCggEBAOLa1SfhFs1FuYd8ePaR3MMBeMFuJJZkMm2xk6jy
XY7ERgpCPTJ3whQKXG8h58zKOrz3hgdtAB6FMOuAQNYBdvNlrVmAOmQULECQEFfI
qIJytst+fQpjE2rcFMd0NLFuEHNw2TjRKad8zE0UJbqOyoqkNXn7FmdyYGxvFrqE
tyFhSPOhy1ApDy7/axflzXpGNTEiclB+mQJt6nQz+IC3xCevMQrtI+7HuityN5PO
b+71mbJQY1hF+3ViT9z1KuuGF6iVTM/XZGk9TsdQUTnwk/T3ZiTP/ZxFm783DkXh
0HK2RcDRBhcEZ9D6D80lXGLccjgNWoGhSwZM+N9IIJ90mqsCAwEAAaMyMDAwHQYD
VR0OBBYEFKL0C8a6eF7o8PS/wT2aq3R6lTocMA8GA1UdEwEB/wQFMAMBAf8wDQYJ
KoZIhvcNAQELBQADggEBAC3RSxibJU2Ukn69cgHLvtQuYjpWOUeymMZs5sOgCfud
GpLTk/DtosImTkDIFRGzkTGp/BNCr6wEUryN+WEsS7cr8mbqE4+x2pcC57AJpW9Y
8X1lz9Q+FdqrW9gvo8wDe6CPLwj1w1NQm3a5Fpr4Mt9Pq0SCzFeLKoePFSMFh+wJ
V/BSmZ5CdnLeZYdQ64pIFQatz5+2wu674ubGHtjAnmNqC51HWhXc3lGpxZyjohxo
1IMwWud7TmXcVJYnSTDozx6Z+W2wxe+NhiNWx85Z7Fn7e5EXLZ2RqcqltXg2ffy3
PQvNrbw+IJlaIIu70+1fwUKhpWVxydsFjAEXIfdXQSo=
-----END CERTIFICATE-----`;

    const isvToken = "202606BB_isv_token";
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      expect(headers.get("alipay-app-auth-token")).toBe(isvToken);
      const auth = headers.get("Authorization") ?? "";
      const match =
        /^ALIPAY-SHA256withRSA (app_id=[^,]+,timestamp=[^,]+,nonce=[^,]+),sign=(.+)$/.exec(auth);
      expect(match).not.toBeNull();
      const bodyText = String(init?.body ?? "");
      const signingContent = `${match![1]}\nPOST\n${path}\n${bodyText}\n${isvToken}\n`;
      expect(await rsaVerifySha256(appKeys.publicKeyPem, signingContent, match![2]!)).toBe(true);

      if (path.endsWith("/precreate")) {
        return signedJsonResponse(
          { out_trade_no: "ord_qr_1", qr_code: "https://qr.alipay.com/1" },
          certPrivateKey,
        );
      }
      if (path === "/v3/alipay/trade/query") {
        const body = JSON.parse(bodyText);
        if (body.out_trade_no === "ord_missing") {
          return signedJsonResponse(
            { code: "ACQ.TRADE_NOT_EXIST", message: "交易不存在" },
            certPrivateKey,
            400,
          );
        }
        if (body.out_trade_no === "ord_closed_unpaid") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_closed_unpaid",
              trade_no: "20260002",
              trade_status: "TRADE_CLOSED",
              total_amount: "5.00",
            },
            certPrivateKey,
          );
        }
        if (body.out_trade_no === "ord_closed_refunded") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_closed_refunded",
              trade_no: "20260003",
              trade_status: "TRADE_CLOSED",
              total_amount: "10.00",
              send_pay_date: "2026-06-15 12:30:00",
            },
            certPrivateKey,
          );
        }
        return signedJsonResponse(
          {
            out_trade_no: "ord_qr_1",
            trade_no: "20260001",
            trade_status: "TRADE_SUCCESS",
            total_amount: "10.00",
          },
          certPrivateKey,
        );
      }
      if (path.endsWith("/fastpay/refund/query")) {
        const body = JSON.parse(bodyText);
        if (body.out_request_no === "ref_missing") {
          return signedJsonResponse({}, certPrivateKey);
        }
        return signedJsonResponse(
          {
            out_trade_no: "ord_qr_1",
            trade_no: "20260001",
            out_request_no: "ref_ok_1",
            refund_amount: "3.50",
            refund_status: "REFUND_SUCCESS",
          },
          certPrivateKey,
        );
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const alipay = createAlipayProvider({
      appId: APP_ID,
      sellerId: "2088101122334455",
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: certPem,
      appAuthToken: isvToken,
      redirectTarget: "wap",
      requireResponseSignature: true,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    // Default wap target includes quit_url
    const wap = await alipay.createCheckout({
      orderId: "ord_wap_1",
      money: { amount: 1000, currency: "CNY" },
      subject: "Wap",
      mode: "redirect",
      cancelUrl: `${LOCAL_BASE}/quit`,
    });
    expect(wap.providerOrderId).toBeUndefined();
    const wapUrl = new URL(wap.checkoutUrl!);
    expect(wapUrl.searchParams.get("method")).toBe("alipay.trade.wap.pay");
    expect(JSON.parse(wapUrl.searchParams.get("biz_content")!).quit_url).toBe(`${LOCAL_BASE}/quit`);

    // Explicit metadata.alipay_target = "page" overrides redirectTarget = "wap"
    const pageOverride = await alipay.createCheckout({
      orderId: "ord_page_override",
      money: { amount: 1000, currency: "CNY" },
      subject: "Page",
      mode: "redirect",
      metadata: { alipay_target: "page" },
    });
    expect(new URL(pageOverride.checkoutUrl!).searchParams.get("method")).toBe(
      "alipay.trade.page.pay",
    );
    expect(pageOverride.providerOrderId).toBeUndefined();

    // QR precreate leaves providerOrderId undefined & verifies X.509 cert-signed response
    const qr = await alipay.createCheckout({
      orderId: "ord_qr_1",
      money: { amount: 1000, currency: "CNY" },
      subject: "QR",
    });
    expect(qr.providerOrderId).toBeUndefined();

    // getOrder leaves refundedAmount undefined when absent
    const order = await alipay.getOrder({ orderId: "ord_qr_1" });
    expect(order.refundedAmount).toBeUndefined();

    // Unpaid TRADE_CLOSED (no send_pay_date) -> status: "closed", paidAt: undefined
    const unpaidClosed = await alipay.getOrder({ orderId: "ord_closed_unpaid" });
    expect(unpaidClosed.status).toBe("closed");
    expect(unpaidClosed.paidAt).toBeUndefined();
    expect(unpaidClosed.refundedAmount).toBeUndefined();

    // Paid TRADE_CLOSED (with send_pay_date, no refund_amount) -> status: "refunded", paidAt + full refundedAmount
    const fullyRefunded = await alipay.getOrder({ orderId: "ord_closed_refunded" });
    expect(fullyRefunded.status).toBe("refunded");
    expect(fullyRefunded.paidAt).toBe("2026-06-15T04:30:00.000Z");
    expect(fullyRefunded.refundedAmount).toBe(1000);

    // Alipay V3 returns HTTP 400 with ACQ.TRADE_NOT_EXIST — must normalize to code: "not_found"
    await expect(alipay.getOrder({ orderId: "ord_missing" })).rejects.toMatchObject({
      code: "not_found",
      providerCode: "ACQ.TRADE_NOT_EXIST",
      statusCode: 400,
    });

    // getRefund success and not_found
    const refund = await alipay.getRefund({ orderId: "ord_qr_1", refundId: "ref_ok_1" });
    expect(refund.status).toBe("succeeded");
    expect(refund.money).toEqual({ amount: 350, currency: "CNY" });
    await expect(
      alipay.getRefund({ orderId: "ord_qr_1", refundId: "ref_missing" }),
    ).rejects.toMatchObject({
      code: "not_found",
    });

    async function signWithCertKey(rawParams: Record<string, string>): Promise<string> {
      const params = new URLSearchParams(rawParams);
      const sorted = [...params.entries()]
        .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      const sign = await rsaSignSha256(
        certPrivateKey,
        sorted.map(([k, v]) => `${k}=${v}`).join("&"),
      );
      params.set("sign", sign);
      return params.toString();
    }

    // Missing app_id rejected
    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: await signWithCertKey({
          seller_id: "2088101122334455",
          trade_status: "TRADE_SUCCESS",
          total_amount: "10.00",
          sign_type: "RSA2",
        }),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Mismatched seller_id rejected
    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: await signWithCertKey({
          app_id: APP_ID,
          seller_id: "2088999999999999",
          trade_status: "TRADE_SUCCESS",
          total_amount: "10.00",
          sign_type: "RSA2",
        }),
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // WAIT_BUYER_PAY -> unsupported (ACKed as 200 by adapter)
    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: await signWithCertKey({
          app_id: APP_ID,
          seller_id: "2088101122334455",
          trade_status: "WAIT_BUYER_PAY",
          total_amount: "10.00",
          sign_type: "RSA2",
        }),
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    // Refund webhook prefers send_back_fee over cumulative refund_fee, and falls back to refund_fee when send_back_fee is "0.00"
    const partialRefundEvt = await alipay.verifyAndParseWebhook({
      headers: {},
      rawBody: await signWithCertKey({
        app_id: APP_ID,
        seller_id: "2088101122334455",
        notify_id: "n_ref_delta",
        gmt_refund: "2026-06-15 12:30:00",
        out_trade_no: "ord_qr_1",
        trade_no: "20260001",
        out_biz_no: "ref_ok_1",
        trade_status: "TRADE_SUCCESS",
        refund_fee: "8.00",
        send_back_fee: "3.50",
        sign_type: "RSA2",
      }),
    });
    expect(partialRefundEvt.amount).toBe(350);

    const zeroSendBackRefundEvt = await alipay.verifyAndParseWebhook({
      headers: {},
      rawBody: await signWithCertKey({
        app_id: APP_ID,
        seller_id: "2088101122334455",
        notify_id: "n_ref_zero_sendback",
        gmt_refund: "2026-06-15 12:35:00",
        out_trade_no: "ord_qr_1",
        trade_no: "20260001",
        out_biz_no: "ref_ok_2",
        trade_status: "TRADE_SUCCESS",
        refund_fee: "3.00",
        send_back_fee: "0.00",
        sign_type: "RSA2",
      }),
    });
    expect(zeroSendBackRefundEvt.type).toBe("refund.succeeded");
    expect(zeroSendBackRefundEvt.amount).toBe(300);

    // Non-JSON HTTP 200 response (e.g. proxy/WAF HTML page) throws provider_error
    const htmlProvider = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: certPem,
      fetch: async () => new Response("<html>502 gateway</html>", { status: 200 }),
    });
    await expect(htmlProvider.getOrder({ orderId: "ord_html" })).rejects.toMatchObject({
      code: "provider_error",
      provider: "alipay",
    });

    // Out-of-range timestamps and unsafe integer yuan strings fail with PaymentError("validation")
    expect(() => formatAlipayCstTimestamp(1e20)).toThrowError(
      expect.objectContaining({ code: "validation", provider: "alipay" }),
    );
    expect(() => yuanToFen("99999999999999999.00")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "alipay" }),
    );
  });

  it("enforces passback_params 512-byte limit, validates alipay_target / config / inputs, maps error codes, and covers webhook failure paths", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();

    // Config validation
    expect(() =>
      createAlipayProvider({
        appId: "",
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: "",
        alipayPublicKey: platformKeys.publicKeyPem,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: "",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
        redirectTarget: "mobile" as unknown as "page",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
        timeoutMs: -1,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation" }));

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (path === "/v3/alipay/trade/query") {
        if (body.out_trade_no === "ord_explicit_partial") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_explicit_partial",
              trade_no: "2026_ep",
              trade_status: "TRADE_SUCCESS",
              total_amount: "10.00",
              refund_amount: "3.50",
              send_pay_date: "2026-06-15 12:30:00",
            },
            platformKeys.privateKeyPem,
          );
        }
        if (body.out_trade_no === "ord_explicit_full_closed") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_explicit_full_closed",
              trade_no: "2026_ef",
              trade_status: "TRADE_CLOSED",
              total_amount: "10.00",
              refund_amount: "10.00",
              send_pay_date: "2026-06-15 12:30:00",
            },
            platformKeys.privateKeyPem,
          );
        }
        if (body.out_trade_no === "ord_wait") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_wait",
              trade_no: "2026_wait",
              trade_status: "WAIT_BUYER_PAY",
              total_amount: "10.00",
              passback_params: "plain-non-json",
            },
            platformKeys.privateKeyPem,
          );
        }
        if (body.out_trade_no === "ord_conflict") {
          return signedJsonResponse(
            { code: "ACQ.TRADE_HAS_CLOSE", message: "trade closed" },
            platformKeys.privateKeyPem,
            400,
          );
        }
        if (body.out_trade_no === "ord_bad_sig") {
          return signedJsonResponse(
            { code: "isv.invalid-signature", message: "bad sig" },
            platformKeys.privateKeyPem,
            400,
          );
        }
        if (body.out_trade_no === "ord_forbidden") {
          return signedJsonResponse(
            { code: "isv.insufficient-isv-permissions", message: "no perm" },
            platformKeys.privateKeyPem,
            403,
          );
        }
        if (body.out_trade_no === "ord_unknown_err") {
          return signedJsonResponse(
            { code: "isp.unknow-error", message: "isp failure" },
            platformKeys.privateKeyPem,
            400,
          );
        }
        if (body.out_trade_no === "ord_http_429") {
          return signedJsonResponse(
            { code: "CUSTOM_LIMIT", message: "rate limited" },
            platformKeys.privateKeyPem,
            429,
          );
        }
      }
      if (path === "/v3/alipay/trade/fastpay/refund/query") {
        if (body.out_request_no === "ref_failed") {
          return signedJsonResponse(
            {
              out_trade_no: "ord_1",
              trade_no: "2026_1",
              out_request_no: "ref_failed",
              refund_amount: "1.00",
              refund_status: "REFUND_FAILED",
            },
            platformKeys.privateKeyPem,
          );
        }
      }
      if (path === "/v3/alipay/trade/precreate") {
        return signedJsonResponse({ out_trade_no: "ord_no_qr" }, platformKeys.privateKeyPem);
      }
      throw new Error(`Unexpected Alipay request: ${path}`);
    });

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    // Reject oversized passback_params (> 512 bytes encoded) and invalid alipay_target
    await expect(
      alipay.createCheckout({
        orderId: "ord_huge_meta",
        money: { amount: 100, currency: "CNY" },
        subject: "Test",
        mode: "redirect",
        metadata: { payload: "x".repeat(600) },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_target",
        money: { amount: 100, currency: "CNY" },
        subject: "Test",
        mode: "redirect",
        metadata: { alipay_target: "wapp" },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    // Missing money / orderId / subject / non-CNY / missing qr_code
    await expect(alipay.createCheckout({ orderId: "o1", subject: "S" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      alipay.createCheckout({
        orderId: " ",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      alipay.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "CNY" },
        subject: " ",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_no_qr",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        mode: "qrcode",
      }),
    ).rejects.toMatchObject({ code: "provider_error" });

    // refund() with missing money throws PaymentError("validation"), not TypeError
    await expect(
      alipay.refund({
        refundId: "ref_no_money",
        orderId: "o1",
        money: undefined as unknown as { amount: number; currency: string },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.refund({ refundId: " ", orderId: "o1", money: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      alipay.refund({ refundId: "r1", orderId: "o1", money: { amount: 100, currency: "USD" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      alipay.refund({ refundId: "r1", money: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(alipay.getOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(alipay.closeOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(alipay.getRefund({ orderId: "o1" })).rejects.toMatchObject({ code: "validation" });
    await expect(alipay.getRefund({ refundId: "r1" })).rejects.toMatchObject({
      code: "validation",
    });

    // Explicit refund_amount + WAIT_BUYER_PAY + REFUND_FAILED + Alipay error code mappings
    const partial = await alipay.getOrder({ orderId: "ord_explicit_partial" });
    expect(partial.status).toBe("partially_refunded");
    expect(partial.refundedAmount).toBe(350);

    const fullClosed = await alipay.getOrder({ orderId: "ord_explicit_full_closed" });
    expect(fullClosed.status).toBe("refunded");
    expect(fullClosed.refundedAmount).toBe(1000);

    const waiting = await alipay.getOrder({ orderId: "ord_wait" });
    expect(waiting.status).toBe("pending");
    expect(waiting.metadata).toEqual({ passback_params: "plain-non-json" });

    const failedRef = await alipay.getRefund({ orderId: "ord_1", refundId: "ref_failed" });
    expect(failedRef.status).toBe("failed");

    await expect(alipay.getOrder({ orderId: "ord_conflict" })).rejects.toMatchObject({
      code: "conflict",
    });
    await expect(alipay.getOrder({ orderId: "ord_bad_sig" })).rejects.toMatchObject({
      code: "signature_invalid",
    });
    await expect(alipay.getOrder({ orderId: "ord_forbidden" })).rejects.toMatchObject({
      code: "forbidden",
    });
    await expect(alipay.getOrder({ orderId: "ord_unknown_err" })).rejects.toMatchObject({
      code: "provider_error",
    });
    await expect(alipay.getOrder({ orderId: "ord_http_429" })).rejects.toMatchObject({
      code: "rate_limited",
    });

    // Webhook: missing sign, non-RSA2 sign_type, invalid RSA2 signature, TRADE_CLOSED -> payment.closed
    await expect(
      alipay.verifyAndParseWebhook({ headers: {}, rawBody: "app_id=2021000000000001" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: "app_id=2021000000000001&sign_type=RSA&sign=abc",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: "app_id=2021000000000001&sign_type=RSA2&sign=AAAA",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    const closedParams: Record<string, string> = {
      app_id: APP_ID,
      notify_id: "n_closed_1",
      out_trade_no: "ord_closed_1",
      trade_no: "2026_closed_1",
      trade_status: "TRADE_CLOSED",
      total_amount: "5.00",
      sign_type: "RSA2",
    };
    const canonical = Object.entries(closedParams)
      .filter(([k]) => k !== "sign_type")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const closedSign = await rsaSignSha256(platformKeys.privateKeyPem, canonical);
    const closedForm = new URLSearchParams({ ...closedParams, sign: closedSign }).toString();
    const closedEvt = await alipay.verifyAndParseWebhook({ headers: {}, rawBody: closedForm });
    expect(closedEvt.type).toBe("payment.closed");
    expect(closedEvt.amount).toBe(500);
  });

  it("handles empty-string URLSearchParams fallbacks, trims refund reason, validates paymentType, and enforces maxWebhookBodyBytes", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();

    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
        maxWebhookBodyBytes: -1,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "alipay" }));

    let capturedRefundBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      capturedRefundBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return signedJsonResponse(
        {
          out_trade_no: "ord_ref_trim",
          trade_no: "2026_trim",
          refund_fee: "2.50",
          fund_change: "Y",
        },
        platformKeys.privateKeyPem,
      );
    });

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_pt",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        paymentType: "recurring" as unknown as "one_time",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    // Whitespace-only refund reason must be omitted cleanly
    const refundRes = await alipay.refund({
      refundId: "ref_trim_1",
      orderId: "ord_ref_trim",
      money: { amount: 250, currency: "CNY" },
      reason: "   ",
    });
    expect(refundRes.status).toBe("succeeded");
    expect(capturedRefundBody?.refund_reason).toBeUndefined();

    // Webhook with empty buyer_open_id=&buyer_id=2088... and empty gmt_payment=&notify_time=...
    const emptyFallbackParams: Record<string, string> = {
      app_id: APP_ID,
      notify_id: "n_empty_fallback_1",
      out_trade_no: "ord_fallback_1",
      trade_no: "2026_fallback_1",
      trade_status: "TRADE_SUCCESS",
      total_amount: "9.90",
      buyer_open_id: "",
      buyer_id: "2088102146225135",
      gmt_payment: "",
      notify_time: "2026-12-18 11:22:33",
      sign_type: "RSA2",
    };
    const canonical = Object.entries(emptyFallbackParams)
      .filter(([k, v]) => k !== "sign_type" && v !== "")
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${k}=${v}`)
      .join("&");
    const sig = await rsaSignSha256(platformKeys.privateKeyPem, canonical);
    const formBody = new URLSearchParams({ ...emptyFallbackParams, sign: sig }).toString();
    const evt = await alipay.verifyAndParseWebhook({ headers: {}, rawBody: formBody });
    expect(evt.type).toBe("payment.succeeded");
    expect(evt.customerId).toBe("2088102146225135");
    expect(evt.occurredAt).toBe("2026-12-18T03:22:33.000Z");

    // Provider-level maxWebhookBodyBytes
    const smallAlipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      maxWebhookBodyBytes: 32,
    });
    await expect(
      smallAlipay.verifyAndParseWebhook({ headers: {}, rawBody: formBody }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "alipay" });

    // Invalid baseUrl & runtime metadata validation
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
        baseUrl: "",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "alipay" }));
    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_meta",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        metadata: "bad" as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.refund({
        refundId: "ref_bad_meta",
        orderId: "ord_1",
        money: { amount: 100, currency: "CNY" },
        metadata: { count: 1 } as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
  });

  it("supports providerOptions/quantity, propagates Alipay-Trace-Id, handles fund_change=N, and validates notify_time replay windows", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();
    let capturedPrecreate: Record<string, unknown> | undefined;
    let capturedRefund: Record<string, unknown> | undefined;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (path.endsWith("/precreate")) {
        capturedPrecreate = body;
        return new Response(
          JSON.stringify({ out_trade_no: "ord_opt_qr", qr_code: "https://qr.test/ord_opt_qr" }),
          {
            status: 200,
            headers: { "Content-Type": "application/json", "Alipay-Trace-Id": " trace_precreate " },
          },
        );
      }
      if (path.endsWith("/refund")) {
        capturedRefund = body;
        const requestNo = String(body.out_request_no);
        if (requestNo === "ref_fund_n_no_gmt") {
          return new Response(JSON.stringify({ trade_no: "2026_opt", fund_change: "N" }), {
            status: 200,
            headers: { "Content-Type": "application/json", "alipay-trace-id": "trace_ref_n" },
          });
        }
        if (requestNo === "ref_fund_n_with_gmt") {
          return new Response(
            JSON.stringify({
              trade_no: "2026_opt",
              fund_change: "N",
              gmt_refund_pay: "2026-06-15 12:30:00",
            }),
            {
              status: 200,
              headers: { "Content-Type": "application/json", "alipay-trace-id": "trace_ref_gmt" },
            },
          );
        }
        return new Response(JSON.stringify({ trade_no: "2026_opt", refund_fee: "10.00" }), {
          status: 200,
          headers: { "Content-Type": "application/json", "alipay-trace-id": "trace_ref_none" },
        });
      }
      if (path.endsWith("/close")) {
        return new Response(
          JSON.stringify({
            code: "ACQ.TRADE_NOT_EXIST",
            message: "trade missing",
            upstream_detail: "secret_raw_payload",
          }),
          {
            status: 404,
            headers: { "Content-Type": "application/json", "alipay-trace-id": "trace_err_close" },
          },
        );
      }
      throw new Error(`Unexpected Alipay path: ${path}`);
    });

    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
      webhookToleranceSeconds: 60,
    });

    // Invalid webhookToleranceSeconds config
    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: platformKeys.publicKeyPem,
        webhookToleranceSeconds: -1,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "alipay" }));

    // Quantity > 1 and invalid providerOptions are rejected
    await expect(
      alipay.createCheckout({
        orderId: "ord_qty_bad",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        quantity: 2,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_qty_zero",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        quantity: 0,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_opt",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        providerOptions: { alipay: { foo: "bar" } as unknown as { target?: "page" } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_target",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        mode: "redirect",
        providerOptions: { alipay: { target: "app" as unknown as "page" } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_bad_channels",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        providerOptions: { alipay: { disablePayChannels: "   " } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });
    await expect(
      alipay.createCheckout({
        orderId: "ord_wrong_provider_opt",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        providerOptions: { wechat: { h5Info: { type: "iOS" } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    // QR checkout: typed disablePayChannels + deprecated metadata.alipay_target stripped from passback
    const qrSession = await alipay.createCheckout({
      orderId: "ord_opt_qr",
      money: { amount: 100, currency: "CNY" },
      subject: "S",
      quantity: 1,
      providerOptions: { alipay: { disablePayChannels: " pcredit,debit ", target: "page" } },
      metadata: { alipay_target: "wap", userId: "u_1" },
    });
    expect(qrSession.requestId).toBe("trace_precreate");
    expect(capturedPrecreate?.disable_pay_channels).toBe("pcredit,debit");
    expect(capturedPrecreate?.passback_params).toBe(
      encodeURIComponent(JSON.stringify({ userId: "u_1" })),
    );
    expect(String(capturedPrecreate?.passback_params)).not.toContain("alipay_target");

    // Redirect: typed providerOptions.alipay.target wins over deprecated metadata key; passback stripped
    const typedRedirect = await alipay.createCheckout({
      orderId: "ord_opt_redir",
      money: { amount: 100, currency: "CNY" },
      subject: "S",
      mode: "redirect",
      successUrl: `${LOCAL_BASE}/return`,
      cancelUrl: `${LOCAL_BASE}/cancel`,
      providerOptions: { alipay: { target: "wap", disablePayChannels: "credit" } },
      metadata: { alipay_target: "page", plan: "pro" },
    });
    const typedUrl = new URL(typedRedirect.checkoutUrl ?? "https://invalid.test");
    expect(typedUrl.searchParams.get("method")).toBe("alipay.trade.wap.pay");
    const typedBiz = JSON.parse(typedUrl.searchParams.get("biz_content") ?? "{}");
    expect(typedBiz.disable_pay_channels).toBe("credit");
    expect(typedBiz.quit_url).toBe(`${LOCAL_BASE}/cancel`);
    expect(typedBiz.passback_params).toBe(encodeURIComponent(JSON.stringify({ plan: "pro" })));

    const legacyRedirect = await alipay.createCheckout({
      orderId: "ord_legacy_redir",
      money: { amount: 100, currency: "CNY" },
      subject: "S",
      mode: "redirect",
      metadata: { alipay_target: "wap", plan: "legacy" },
    });
    const legacyUrl = new URL(legacyRedirect.checkoutUrl ?? "https://invalid.test");
    expect(legacyUrl.searchParams.get("method")).toBe("alipay.trade.wap.pay");
    const legacyBiz = JSON.parse(legacyUrl.searchParams.get("biz_content") ?? "{}");
    expect(legacyBiz.passback_params).toBe(encodeURIComponent(JSON.stringify({ plan: "legacy" })));

    // fund_change="N" is only succeeded with gmt_refund_pay; otherwise pending
    const pendingNoGmt = await alipay.refund({
      refundId: "ref_fund_n_no_gmt",
      orderId: "ord_ref",
      money: { amount: 100, currency: "CNY" },
    });
    expect(pendingNoGmt.status).toBe("pending");
    expect(pendingNoGmt.requestId).toBe("trace_ref_n");
    expect(capturedRefund?.out_request_no).toBe("ref_fund_n_no_gmt");

    const succeededWithGmt = await alipay.refund({
      refundId: "ref_fund_n_with_gmt",
      orderId: "ord_ref",
      money: { amount: 100, currency: "CNY" },
    });
    expect(succeededWithGmt.status).toBe("succeeded");
    expect(succeededWithGmt.requestId).toBe("trace_ref_gmt");

    const pendingNoFundChange = await alipay.refund({
      refundId: "ref_fund_none",
      orderId: "ord_ref",
      money: { amount: 100, currency: "CNY" },
    });
    expect(pendingNoFundChange.status).toBe("pending");
    expect(pendingNoFundChange.requestId).toBe("trace_ref_none");

    // Error response carries requestId and toJSON() omits raw body
    let closeErr: unknown;
    try {
      await alipay.closeOrder({ orderId: "ord_missing" });
    } catch (err) {
      closeErr = err;
    }
    expect(closeErr).toMatchObject({
      code: "not_found",
      provider: "alipay",
      providerCode: "ACQ.TRADE_NOT_EXIST",
      requestId: "trace_err_close",
    });
    expect(JSON.stringify(closeErr)).not.toContain("secret_raw_payload");
    expect((closeErr as { raw?: unknown }).raw).toEqual({
      code: "ACQ.TRADE_NOT_EXIST",
      message: "trade missing",
      upstream_detail: "secret_raw_payload",
    });

    // Webhook replay tolerance based on signed notify_time (UTC+8)
    async function signedNotify(params: Record<string, string>): Promise<string> {
      const canonical = Object.entries(params)
        .filter(([k, v]) => k !== "sign" && k !== "sign_type" && v.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      const signature = await rsaSignSha256(platformKeys.privateKeyPem, canonical);
      return new URLSearchParams({ ...params, sign: signature }).toString();
    }
    const baseNotify: Record<string, string> = {
      app_id: APP_ID,
      notify_id: "n_replay_1",
      out_trade_no: "ord_replay",
      trade_no: "2026_replay",
      trade_status: "TRADE_SUCCESS",
      total_amount: "1.00",
      gmt_payment: "2026-06-15 12:30:00",
      notify_time: "2026-06-15 12:30:30",
      sign_type: "RSA2",
    };
    const withinWindow = await alipay.verifyAndParseWebhook({
      headers: {},
      rawBody: await signedNotify(baseNotify),
    });
    expect(withinWindow.type).toBe("payment.succeeded");

    const outsideWindow = await signedNotify({
      ...baseNotify,
      notify_id: "n_replay_2",
      notify_time: "2026-06-15 12:20:00",
    });
    await expect(
      alipay.verifyAndParseWebhook({ headers: {}, rawBody: outsideWindow }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "alipay" });

    const missingTime = { ...baseNotify, notify_id: "n_replay_3" };
    delete (missingTime as Record<string, string>).notify_time;
    await expect(
      alipay.verifyAndParseWebhook({ headers: {}, rawBody: await signedNotify(missingTime) }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "alipay" });

    const malformedTime = await signedNotify({
      ...baseNotify,
      notify_id: "n_replay_4",
      notify_time: "not-a-cst-time",
    });
    await expect(
      alipay.verifyAndParseWebhook({ headers: {}, rawBody: malformedTime }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "alipay" });
  });

  it("supports zero-downtime alipayPublicKey rotation across synchronous V3 responses and async RSA2 webhooks", async () => {
    const appKeys = await generateRsa2048PemPair();
    const currentPlatformKeys = await generateRsa2048PemPair();
    const previousPlatformKeys = await generateRsa2048PemPair();
    const untrustedKeys = await generateRsa2048PemPair();

    expect(() =>
      createAlipayProvider({
        appId: APP_ID,
        privateKey: appKeys.privateKeyPem,
        alipayPublicKey: [],
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "alipay" }));

    let responseKeyToUse = previousPlatformKeys.privateKeyPem;
    const alipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: [currentPlatformKeys.publicKeyPem, previousPlatformKeys.publicKeyPem],
      requireResponseSignature: true,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
      fetch: async () =>
        signedJsonResponse(
          {
            out_trade_no: "ord_rot_1",
            trade_no: "2026_rot_1",
            trade_status: "TRADE_SUCCESS",
            total_amount: "12.00",
          },
          responseKeyToUse,
        ),
    });

    // Synchronous response signed with previous platform key passes verification
    const fromPrevResp = await alipay.getOrder({ orderId: "ord_rot_1" });
    expect(fromPrevResp.status).toBe("succeeded");

    // Synchronous response signed with current platform key passes verification
    responseKeyToUse = currentPlatformKeys.privateKeyPem;
    const fromCurrResp = await alipay.getOrder({ orderId: "ord_rot_1" });
    expect(fromCurrResp.status).toBe("succeeded");

    // Synchronous response signed with untrusted key fails with signature_invalid
    responseKeyToUse = untrustedKeys.privateKeyPem;
    await expect(alipay.getOrder({ orderId: "ord_rot_1" })).rejects.toMatchObject({
      code: "signature_invalid",
      provider: "alipay",
    });

    async function buildWebhookBody(signingPrivateKey: string): Promise<string> {
      const params: Record<string, string> = {
        app_id: APP_ID,
        notify_id: "n_rot_1",
        out_trade_no: "ord_rot_1",
        trade_no: "2026_rot_1",
        trade_status: "TRADE_SUCCESS",
        total_amount: "12.00",
        sign_type: "RSA2",
      };
      const canonical = Object.entries(params)
        .filter(([k, v]) => k !== "sign_type" && v.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      const sign = await rsaSignSha256(signingPrivateKey, canonical);
      return new URLSearchParams({ ...params, sign }).toString();
    }

    const currEvt = await alipay.verifyAndParseWebhook({
      headers: {},
      rawBody: await buildWebhookBody(currentPlatformKeys.privateKeyPem),
    });
    expect(currEvt.orderId).toBe("ord_rot_1");

    const prevEvt = await alipay.verifyAndParseWebhook({
      headers: {},
      rawBody: await buildWebhookBody(previousPlatformKeys.privateKeyPem),
    });
    expect(prevEvt.orderId).toBe("ord_rot_1");

    await expect(
      alipay.verifyAndParseWebhook({
        headers: {},
        rawBody: await buildWebhookBody(untrustedKeys.privateKeyPem),
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "alipay" });
  });

  it("ignores TRADE_FINISHED webhooks by default, accepts when acceptTradeFinished=true, keeps getOrder succeeded, and trims V3 response signature headers", async () => {
    const appKeys = await generateRsa2048PemPair();
    const platformKeys = await generateRsa2048PemPair();

    async function signTradeFinishedWebhook(): Promise<string> {
      const params: Record<string, string> = {
        app_id: APP_ID,
        notify_id: "n_trade_finished_3m",
        notify_time: "2026-09-15 12:30:00",
        out_trade_no: "ord_finished_1",
        trade_no: "2026_finished_1",
        trade_status: "TRADE_FINISHED",
        total_amount: "49.90",
        sign_type: "RSA2",
      };
      const canonical = Object.entries(params)
        .filter(([k, v]) => k !== "sign_type" && v.length > 0)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
      const sign = await rsaSignSha256(platformKeys.privateKeyPem, canonical);
      return new URLSearchParams({ ...params, sign }).toString();
    }

    const paddedSignatureFetch = vi.fn(async () => {
      const rawBody = JSON.stringify({
        out_trade_no: "ord_finished_1",
        trade_no: "2026_finished_1",
        trade_status: "TRADE_FINISHED",
        total_amount: "49.90",
        send_pay_date: "2026-06-15 12:30:00",
      });
      const timestamp = String(FIXED_NOW_MS);
      const nonce = "resp-nonce-padded";
      const sig = await rsaSignSha256(
        platformKeys.privateKeyPem,
        `${timestamp}\n${nonce}\n${rawBody}\n`,
      );
      return new Response(rawBody, {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "alipay-timestamp": `  ${timestamp}  `,
          "alipay-nonce": `  ${nonce}  `,
          "alipay-signature": `  ${sig}  `,
        },
      });
    });

    const defaultAlipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      requireResponseSignature: true,
      fetch: paddedSignatureFetch,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    const finishedBody = await signTradeFinishedWebhook();

    // Default: TRADE_FINISHED webhook throws unsupported so adapter ACKs 200 without double-crediting
    await expect(
      defaultAlipay.verifyAndParseWebhook({ headers: {}, rawBody: finishedBody }),
    ).rejects.toMatchObject({ code: "unsupported", provider: "alipay" });

    // getOrder still maps TRADE_FINISHED -> "succeeded", and padded V3 response signature headers verify cleanly
    const finishedOrder = await defaultAlipay.getOrder({ orderId: "ord_finished_1" });
    expect(finishedOrder.status).toBe("succeeded");
    expect(finishedOrder.money).toEqual({ amount: 4990, currency: "CNY" });

    // Opt-in: acceptTradeFinished: true emits payment.succeeded
    const optInAlipay = createAlipayProvider({
      appId: APP_ID,
      privateKey: appKeys.privateKeyPem,
      alipayPublicKey: platformKeys.publicKeyPem,
      acceptTradeFinished: true,
    });
    const acceptedEvt = await optInAlipay.verifyAndParseWebhook({
      headers: {},
      rawBody: finishedBody,
    });
    expect(acceptedEvt.type).toBe("payment.succeeded");
    expect(acceptedEvt.orderId).toBe("ord_finished_1");
    expect(acceptedEvt.amount).toBe(4990);
  });
});
