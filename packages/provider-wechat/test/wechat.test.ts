import { PaymentError } from "@paykeel/core";
import { bytesToBase64, rsaSignSha256, rsaVerifySha256 } from "@paykeel/core/internal";
import { describe, expect, it, vi } from "vitest";
import { createWechatPayProvider, WECHATPAY_CAPABILITIES } from "../src/index.js";

// Deterministic Golden Test vectors generated directly by Go stdlib crypto/rsa + crypto/cipher.NewGCM
const GO_MCH_PRIVATE_KEY_PEM = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQDtRUNwyqMvkgI0
FE8VeOom7vcBTnYC6+URm8ZOp2EBeerNxeVP1OPVobjvDn8OcP5PTv/MktH1BVaV
SEWx4XCPyZqZFiYmR+nFYB4BjHT3bEl8LJG8Xo+RHn9uOZlYTgmBupziQbvb3VwM
3cfIlWDZJbUOq8QMJAbafLq7ZK5Tix/Mi44Kkvi1csO7TE3Yv4+6JM7WTbN/j1NQ
v6U8I9dGR93m4hfZBWEqIJ1JHVCEjYlXiPilxm9UJmvqWO9Xn/RMWKrfezep2Ozm
to6DbMtwvQWgWiiyaaaYLVk9+kRnBnXEgWDjUnCY8mwlqGkZDpQ/o3QwtT8vYz7e
obKCtrnRAgMBAAECggEADD0g4+4H6dnBtFcB100z4ss7wXz/GFp7p+NdoMwAdHeJ
9ZBKKkqEcA4WAHrCcgfBDm04Q6ClJNrgIvYl5i2HRVt0VoYudJYMCGrTUWgh1mtn
BPk1kT5dcHJex1xAPS5VTjRGiGM0ofwyldVQy1dtNfY8dyPECo5HLjj11tm0Jkny
7Wbwg5a1PO6j4qDygfj/mOZZQnMZjuosAZt9xglMEW9vvglkb5D4rSMgAyO86ZkR
wQhl3BFrKrVuRYx2cqoFgjZH1kY8OBTadIJoKx5V9hjCYCyY4g5we7TpN+6gxOQi
GxNVHbzobO9p8K4Y/wJ5kq/BDN9gZ7sYM1nS3avAgwKBgQD6+/Su0Z0CMxH9tEVo
FGdwmVUUJh2JqbOOk+upowN9tW9/HuZdz7wJcELTvM2w34PBcE7A6K283kY1/ntf
ZglrJR30Qa5EUNuVNfltxxI9bVQITS6xHDGFr/w/c36/VPi4w25KUgwNhAvb9NQs
JisJHVMQDL/EXnRsE5rCXYfgpwKBgQDyAyXt6WQpMukF2J47AWGBsko1O2zvVYTp
+Y/82HfFO+pXoHsQ8BNxio0WWsQDqBGXlKwCAwxpTBD7MgxJeAIh/lBn5HzUk/BQ
ga8aygW7m2FhhMYjXXlnSRgnZWWLFuhd1en9r3Nu3oovGYopjd6KBhSV7B1eG1+9
XbYU37soxwKBgCmg3KaaUcZpnhRMcC6hI78DT5816zRIF2YQlsfeJ9gT3dhh0afB
qtiN7CeeaydpCztsW0OX1Ck9XLvb566dB/bjgyJeOn9OQf1vpF1W5WmW1pdB5fqu
SHB6DgagK2ekulQ65fIhxaoAOs9SvlZMRlsOqBZDZxM07251mfee98iFAoGAFNls
lRh8RohaRuSojRDLY68GcZuTAPNvJfEYFIJZnyZQRAhRUd487pUvHnPnWyFJkrN+
NhYpJZEmDV38bP/nvyH3r1uh3XZ5R5ZEjZxF7imutAYKQ9WztdA4QnybyOXKUvsw
02ggG7cUVIZwvq+4Mk/fyiKzTP4yu0+tdhLoPtUCgYA8bij38F3zisxuNPgvMp4j
aoZxPFAWGQu686mwkDWSvnHBJyW8H2Vi8Zsq5IWHEtzNcDOODWcxa/6DHpR2Yvqm
q2ONwO65ymiX4AALTnd5O57ZIwjrM+Y4QtfjK85LyZf9nR57oVKPaivjrtKEMneO
zgJlKnYRx/GYVxTMlLvMVA==
-----END PRIVATE KEY-----`;

const GO_MCH_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA7UVDcMqjL5ICNBRPFXjq
Ju73AU52AuvlEZvGTqdhAXnqzcXlT9Tj1aG47w5/DnD+T07/zJLR9QVWlUhFseFw
j8mamRYmJkfpxWAeAYx092xJfCyRvF6PkR5/bjmZWE4Jgbqc4kG7291cDN3HyJVg
2SW1DqvEDCQG2ny6u2SuU4sfzIuOCpL4tXLDu0xN2L+PuiTO1k2zf49TUL+lPCPX
Rkfd5uIX2QVhKiCdSR1QhI2JV4j4pcZvVCZr6ljvV5/0TFiq33s3qdjs5raOg2zL
cL0FoFoosmmmmC1ZPfpEZwZ1xIFg41JwmPJsJahpGQ6UP6N0MLU/L2M+3qGygra5
0QIDAQAB
-----END PUBLIC KEY-----`;

const GO_PLATFORM_PUBLIC_KEY_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAxa4ukJrq+l5/gh4VBIcL
/QWO9KEgT3jYivCagrfuveoiW7tnwHqyLm65pGj9ar6g77BSAh1e1+QaFbFDKP5K
EdR3GowyXYPQh5kIk+tsrZbl2JLz+eqs2vJ4q2NrRjEu1lS9aUz8lPCRzAjX8E3k
vjtJNk8MsGIlf7Usrqi9Om0kHL/6ijVOJ6MEaS0n4RoRGrg+k0kSglGf6OkcrH+i
LOVMlipJrG6vj9aHDgqBY+87NIVCpopQce5ifCmp+aK9S5oKdcnZHz8qseHyEboJ
wHKHpBn/l9H4ow1DexhuIO+/DXacCZ5ltZfD8bs+Vbb8k+gDbMiMEPOjBac6TCQP
cQIDAQAB
-----END PUBLIC KEY-----`;

const GO_EXPECTED_REQ_SIG =
  "tVNXAETHgHST01YX6z2hRtNC6/3r0itSKYhyR7dbt3P5mum0vJ3C/98R5o6A6RzCYrPwMiWyRmEhGc93gMaeTRRfmpG0/MIRHP7/rOPiMG4Wleb8uQBWRW3SIuH6wAih/XfZHkC4tZPs8wJ6XVWQixFMjx8ckY2NxNxqEucVdLX2ZY+v5LRt9kH9Ynt8JgMBaH5jc1/cfkZ7Pac9NT7gQuYsaLnhSAE13cDgB1ypfZQikIGvOVz5d6MXkvsZZv+w5OgTXgVGIijG3WGBYsCBrgsz/6wsj9Xeevd8Co679rDAAx1ETsvxxwyVV/1LrMYh8d/jPjLuMbq4dO+20Gy6jQ==";

const GO_EXPECTED_JSAPI_SIG =
  "noV/GQWNqccqMsE5QZvf856ARskH+bhOFbyGhsF1/ca+pxpvSK/3kI871aOl/eBZ43UKxRMoRx30hG1f384HhBRHW17mwu+dALoXVXv7c/X0M5pCihzk3ItKacVq/rd1iNOk3k5JSq2oxavjOiihMmgHvpSB03eOZT6oxvunlMOcQ40ioo9q3SvJEHhQOvRD3N6IiGxneQE+DOQz5OOaWSb/xFNrlSqRsqGx9Eiq9HRTA8OApLVXxri1JNREtU5YMGUmtJi1gYiLcNQkBeaq/5C8S1V/f+zq+FS/yCIKqzCC3RQcs/15QFMxvs2uYBfI4AVidHl003ThjVzNQ8rB/w==";

const GO_ENCRYPTED_WEBHOOK_BODY =
  '{"id":"EV-20261217-001","create_time":"2026-12-17T10:00:01+08:00","resource_type":"encrypt-resource","event_type":"TRANSACTION.SUCCESS","summary":"支付成功","resource":{"original_type":"transaction","algorithm":"AEAD_AES_256_GCM","ciphertext":"+P27xOa19u0Ugw42q1rRGFRbGrnOwOU/Dlgk5IEHtaGVNCMa4tjmo8E/ZeWYQAYqbd39Q87IlYZd/lAuX8Zp+ZwIsdDDCGcpE7pqG2nFI+wk4ha7egQrkjFkArypu88q5hJteYNuMGfJnYJ8XyyaxUqH8FaDC6h1UFvQGplmMokTsWHKeOpvMdeQG3rE6eCOAjtZgWlnAnqTKtveEc7sJ/wfqiSlN3H4gNthSxsIPDuPMchx16die5+Zm2PCBup76tiLyOwNfdcA4KijIoeYmYT3CyaMDmvuK++YAKMmR+Lk8AM4qEjTSL4IdCfDX4xhOmBWLMaliyu2LpFEX4d5i4QHcLFpYZS0JuygvU+58tBtuuBfUyoIKuUQd/kUGlWRlk6xwTExZxe5sHkfo3KeauVrch8UgF4AvAyPgg5SFBFEZPOV0ADMne2qXHwpAQ751Pur5fjzeFNE6x9cHE4sLtqbviCvIPdLXp8h747CkbqGTMNIsPWr6RXLXjmnrpG5+XMUCY4m1Q==","associated_data":"transaction","nonce":"61f9c719728a"}}';

const GO_WEBHOOK_SIGNATURE =
  "rGN40bjcaloFk7rkTggct9PbdsdMDSDGmMuVnKHoP+GkzMu/icuvyAutf+4phdY4Y+WZQGGAiemDifzjzH5Et7knEJX9MwwLB60MBZxfqsqoWpso10qcfduaKefETRdEsf7fUxafVhV5hre/KFdhUa6VbqIJe5ZwENzMl6n/50Exmjwpd+v+ukZtvXFp/MpGiglMMO+x9DaeeOWopzyNTxG+QiJreTbURz8+4TNz8Wl62I4Sq4bY9WHfJv+ZbdhElSkMMvvYFNHMNmDGneDgRC0/mmiyO2OluVgTCeQYs8eMkqOokc5dkE2lfXhv0nAOt4eBsqSbiiDNYEDOtamFwA==";

const APP_ID = "wx8888888888888888";
const MCH_ID = "1900000109";
const MCH_SERIAL = "1DDE55AD98ED71D6EDD4A4A16996DE7B47773A8C";
const PUB_KEY_ID = "PUB_KEY_ID_0119000001092026121700000001";
const API_V3_KEY = "0123456789abcdef0123456789abcdef";
const FIXED_NOW_MS = 1_750_000_000_000;
const FIXED_NONCE = "nonce-wx-001";
const LOCAL_BASE = "http://localhost:8787";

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

async function signedWechatResponse(
  body: unknown,
  platformPrivateKeyPem: string,
  serial = PUB_KEY_ID,
  status = 200,
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  const rawBody = status === 204 ? "" : JSON.stringify(body);
  const ts = String(Math.floor(FIXED_NOW_MS / 1000));
  const nonce = "wx-resp-nonce";
  const sig = await rsaSignSha256(platformPrivateKeyPem, `${ts}\n${nonce}\n${rawBody}\n`);
  return new Response(status === 204 ? null : rawBody, {
    status,
    headers: {
      ...(status === 204 ? {} : { "Content-Type": "application/json" }),
      "Wechatpay-Timestamp": ts,
      "Wechatpay-Nonce": nonce,
      "Wechatpay-Signature": sig,
      "Wechatpay-Serial": serial,
      ...extraHeaders,
    },
  });
}

describe("@paykeel/provider-wechat", () => {
  it("freezes capabilities and enforces subscription/portal gating and 32-byte apiV3Key", async () => {
    expect(Object.isFrozen(WECHATPAY_CAPABILITIES)).toBe(true);
    expect(WECHATPAY_CAPABILITIES.checkoutModes).toEqual(["qrcode", "jsapi", "h5"]);
    expect(WECHATPAY_CAPABILITIES.subscription).toBe(false);
    expect(WECHATPAY_CAPABILITIES.customerPortal).toBe(false);
    expect(WECHATPAY_CAPABILITIES.webhookVerify).toBe("rsa-sha256+aes-256-gcm");

    expect(() =>
      createWechatPayProvider({
        appId: APP_ID,
        mchId: MCH_ID,
        mchSerialNo: MCH_SERIAL,
        privateKey: GO_MCH_PRIVATE_KEY_PEM,
        apiV3Key: "too-short",
        wechatpayPublicKey: GO_PLATFORM_PUBLIC_KEY_PEM,
      }),
    ).toThrowError(/32 bytes/);

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: GO_PLATFORM_PUBLIC_KEY_PEM,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
    });

    await expect(
      wx.createCheckout({
        orderId: "ord_sub",
        money: { amount: 1000, currency: "CNY" },
        subject: "Sub",
        paymentType: "subscription",
      }),
    ).rejects.toMatchObject({ code: "unsupported" });

    await expect(wx.getSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
    });
    await expect(wx.resumeSubscription({ subscriptionId: "sub_1" })).rejects.toThrow(PaymentError);
    await expect(wx.resumeSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
      provider: "wechat",
    });
    await expect(wx.updateSubscription({ subscriptionId: "sub_1", quantity: 2 })).rejects.toThrow(
      PaymentError,
    );
    await expect(
      wx.updateSubscription({ subscriptionId: "sub_1", quantity: 2 }),
    ).rejects.toMatchObject({
      code: "unsupported",
      provider: "wechat",
    });
    await expect(
      wx.createPortalSession({ customerId: "cus_1", returnUrl: LOCAL_BASE }),
    ).rejects.toMatchObject({ code: "unsupported" });
  });

  it("matches Go crypto/rsa + crypto/cipher.NewGCM Golden Test vectors byte-for-byte (Native, JSAPI, Webhook)", async () => {
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      const headers = new Headers(init?.headers);
      // Normal outbound requests without encrypted sensitive fields must NOT send Wechatpay-Serial.
      expect(headers.get("Wechatpay-Serial")).toBeNull();

      const auth = headers.get("Authorization") ?? "";
      if (path.endsWith("/native")) {
        expect(auth).toBe(
          `WECHATPAY2-SHA256-RSA2048 mchid="${MCH_ID}",nonce_str="${FIXED_NONCE}",signature="${GO_EXPECTED_REQ_SIG}",timestamp="1750000000",serial_no="${MCH_SERIAL}"`,
        );
        return new Response(JSON.stringify({ code_url: "weixin://wxpay/bizpayurl?pr=ord_wx_1" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (path.endsWith("/jsapi")) {
        return new Response(JSON.stringify({ prepay_id: "wx201410272009395522657a690389285100" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: GO_PLATFORM_PUBLIC_KEY_PEM,
      wechatpayPublicKeyId: PUB_KEY_ID,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    // 1. Native QR code request signature matches Go RSA-SHA256 output byte-for-byte
    const nativeSession = await wx.createCheckout({
      orderId: "ord_wx_1",
      money: { amount: 1990, currency: "CNY" },
      subject: "Pro Plan",
      mode: "qrcode",
    });
    expect(nativeSession.qrCodeUrl).toBe("weixin://wxpay/bizpayurl?pr=ord_wx_1");
    expect(nativeSession.providerOrderId).toBeUndefined();

    // 2. JSAPI clientParams paySign matches Go RSA-SHA256 output byte-for-byte
    const jsapiSession = await wx.createCheckout({
      orderId: "ord_wx_jsapi",
      money: { amount: 1990, currency: "CNY" },
      subject: "JSAPI Plan",
      mode: "jsapi",
      payerOpenId: "oUpF8uMuAJO_M2pxb1Q9zNjWeS6o",
    });
    expect(jsapiSession.clientParams).toEqual({
      appId: APP_ID,
      timeStamp: "1750000000",
      nonceStr: FIXED_NONCE,
      package: "prepay_id=wx201410272009395522657a690389285100",
      signType: "RSA",
      paySign: GO_EXPECTED_JSAPI_SIG,
    });
    expect(jsapiSession.providerOrderId).toBeUndefined();

    // 3. Go-signed + Go-AES-256-GCM-encrypted webhook verifies and decrypts identically
    const event = await wx.verifyAndParseWebhook({
      headers: {
        "Wechatpay-Timestamp": "1750000000",
        "Wechatpay-Nonce": "wx-wh-nonce-1",
        "Wechatpay-Signature": GO_WEBHOOK_SIGNATURE,
        "Wechatpay-Serial": PUB_KEY_ID,
      },
      rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
    });

    expect(event.eventId).toBe("EV-20261217-001");
    expect(event.type).toBe("payment.succeeded");
    expect(event.orderId).toBe("ord_wx_88");
    expect(event.providerOrderId).toBe("4200000000202612170001");
    expect(event.customerId).toBe("oUpF8uMuAJO_M2pxb1Q9zNjWeS6o");
    expect(event.amount).toBe(8800);
    expect(event.currency).toBe("CNY");
    expect(event.metadata).toEqual({ userId: "u_88" });
  });

  it("handles H5 checkout, synchronous response verification, 204 closeOrder, and auto-total refund", async () => {
    const platKeys = await generateRsa2048PemPair();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const parsedUrl = new URL(String(input));
      const pathWithQuery = `${parsedUrl.pathname}${parsedUrl.search}`;
      const headers = new Headers(init?.headers);
      const auth = headers.get("Authorization") ?? "";
      const sigMatch = /signature="([^"]+)"/.exec(auth);
      expect(sigMatch).not.toBeNull();
      const bodyText = String(init?.body ?? "");
      const method = init?.method ?? "GET";
      expect(
        await rsaVerifySha256(
          GO_MCH_PUBLIC_KEY_PEM,
          `${method}\n${pathWithQuery}\n1750000000\n${FIXED_NONCE}\n${bodyText}\n`,
          sigMatch![1]!,
        ),
      ).toBe(true);

      if (parsedUrl.pathname.endsWith("/h5")) {
        const body = JSON.parse(bodyText);
        expect(body.scene_info.payer_client_ip).toBe("203.0.113.10");
        return signedWechatResponse(
          { h5_url: `${LOCAL_BASE}/wx-h5?prepay=1` },
          platKeys.privateKeyPem,
        );
      }
      if (parsedUrl.pathname.includes("/transactions/out-trade-no/ord_wx_1") && method === "GET") {
        return signedWechatResponse(
          {
            out_trade_no: "ord_wx_1",
            transaction_id: "4200001",
            trade_state: "SUCCESS",
            success_time: "2026-12-17T10:00:00+08:00",
            amount: { total: 3000, currency: "CNY" },
            attach: '{"plan":"team"}',
          },
          platKeys.privateKeyPem,
        );
      }
      if (parsedUrl.pathname.endsWith("/close")) {
        return signedWechatResponse(null, platKeys.privateKeyPem, PUB_KEY_ID, 204);
      }
      if (parsedUrl.pathname.endsWith("/v3/refund/domestic/refunds")) {
        const body = JSON.parse(bodyText);
        expect(body.out_refund_no).toBe("ref_wx_1");
        // Total order amount (3000) was automatically resolved via getOrder()!
        expect(body.amount).toEqual({ refund: 1000, total: 3000, currency: "CNY" });
        return signedWechatResponse(
          {
            refund_id: "5000001",
            out_refund_no: "ref_wx_1",
            out_trade_no: "ord_wx_1",
            transaction_id: "4200001",
            status: "PROCESSING",
            amount: { refund: 1000, total: 3000, currency: "CNY" },
          },
          platKeys.privateKeyPem,
        );
      }
      throw new Error(`Unexpected path: ${pathWithQuery}`);
    });

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      requireResponseSignature: true,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    const h5 = await wx.createCheckout({
      orderId: "ord_h5_1",
      money: { amount: 3000, currency: "CNY" },
      subject: "H5 Plan",
      mode: "h5",
      clientIp: "203.0.113.10",
      successUrl: `${LOCAL_BASE}/done`,
    });
    expect(h5.checkoutUrl).toBe(
      `${LOCAL_BASE}/wx-h5?prepay=1&redirect_url=${encodeURIComponent(`${LOCAL_BASE}/done`)}`,
    );

    const order = await wx.getOrder({ orderId: "ord_wx_1" });
    expect(order.status).toBe("succeeded");
    expect(order.money).toEqual({ amount: 3000, currency: "CNY" });
    expect(order.metadata).toEqual({ plan: "team" });

    const closed = await wx.closeOrder({ orderId: "ord_wx_1" });
    expect(closed.closed).toBe(true);

    const refund = await wx.refund({
      refundId: "ref_wx_1",
      orderId: "ord_wx_1",
      money: { amount: 1000, currency: "CNY" },
    });
    expect(refund.status).toBe("pending");
    expect(refund.providerRefundId).toBe("5000001");
  });

  it("rejects SIGNTEST probes, mismatched Wechatpay-Serial, stale timestamps, and supports key rotation", async () => {
    const rotatedKeys = await generateRsa2048PemPair();

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: rotatedKeys.publicKeyPem,
      wechatpayPublicKeyId: "PUB_KEY_ID_NEW",
      additionalPublicKeys: {
        [PUB_KEY_ID]: GO_PLATFORM_PUBLIC_KEY_PEM,
      },
      now: () => FIXED_NOW_MS,
    });

    // Gray-rollout rotation: old PUB_KEY_ID in additionalPublicKeys still verifies cleanly
    const rotatedOk = await wx.verifyAndParseWebhook({
      headers: {
        "Wechatpay-Timestamp": "1750000000",
        "Wechatpay-Nonce": "wx-wh-nonce-1",
        "Wechatpay-Signature": GO_WEBHOOK_SIGNATURE,
        "Wechatpay-Serial": PUB_KEY_ID,
      },
      rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
    });
    expect(rotatedOk.orderId).toBe("ord_wx_88");

    // Reject SIGNTEST probe
    await expect(
      wx.verifyAndParseWebhook({
        headers: {
          "Wechatpay-Timestamp": "1750000000",
          "Wechatpay-Nonce": "wx-wh-nonce-1",
          "Wechatpay-Signature": "WECHATPAY/SIGNTEST/invalid_probe",
          "Wechatpay-Serial": "PUB_KEY_ID_NEW",
        },
        rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Reject unknown serial
    await expect(
      wx.verifyAndParseWebhook({
        headers: {
          "Wechatpay-Timestamp": "1750000000",
          "Wechatpay-Nonce": "wx-wh-nonce-1",
          "Wechatpay-Signature": GO_WEBHOOK_SIGNATURE,
          "Wechatpay-Serial": "UNKNOWN_SERIAL",
        },
        rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Reject stale replay timestamp
    await expect(
      wx.verifyAndParseWebhook({
        headers: {
          "Wechatpay-Timestamp": "1740000000",
          "Wechatpay-Nonce": "wx-wh-nonce-1",
          "Wechatpay-Signature": GO_WEBHOOK_SIGNATURE,
          "Wechatpay-Serial": PUB_KEY_ID,
        },
        rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });

    // Reject prototype-chain serial lookup ("constructor" / "toString")
    await expect(
      wx.verifyAndParseWebhook({
        headers: {
          "Wechatpay-Timestamp": "1750000000",
          "Wechatpay-Nonce": "wx-wh-nonce-1",
          "Wechatpay-Signature": GO_WEBHOOK_SIGNATURE,
          "Wechatpay-Serial": "constructor",
        },
        rawBody: GO_ENCRYPTED_WEBHOOK_BODY,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
  });

  it("formats time_expire without ms, supports getRefund, rejects >128-byte attach, validates tenant/state on decrypted webhooks, and accepts X.509 platform certs", async () => {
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

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      if (path.endsWith("/native")) {
        const body = JSON.parse(String(init?.body));
        expect(body.time_expire).toBe("2026-12-17T10:30:00+08:00");
        return signedWechatResponse({ code_url: "weixin://wxpay/qr" }, certPrivateKey);
      }
      if (path.includes("/transactions/out-trade-no/ord_1")) {
        return signedWechatResponse(
          {
            out_trade_no: "ord_1",
            transaction_id: "4200009",
            trade_state: "SUCCESS",
            amount: { total: 2000, currency: "CNY" },
          },
          certPrivateKey,
        );
      }
      if (path.endsWith("/v3/refund/domestic/refunds/ref_wx_99")) {
        return signedWechatResponse(
          {
            refund_id: "5000099",
            out_refund_no: "ref_wx_99",
            out_trade_no: "ord_1",
            transaction_id: "4200009",
            status: "SUCCESS",
            amount: { refund: 800, total: 2000, currency: "CNY" },
          },
          certPrivateKey,
        );
      }
      if (path.endsWith("/h5")) {
        return signedWechatResponse({ h5_url: `${LOCAL_BASE}/wx-h5` }, certPrivateKey);
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: certPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      requireResponseSignature: true,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    // time_expire formatted cleanly without fractional seconds
    await wx.createCheckout({
      orderId: "ord_exp",
      money: { amount: 100, currency: "CNY" },
      subject: "Expiry",
      expiresAt: new Date("2026-12-17T02:30:00.999Z"),
    });

    // H5 also leaves providerOrderId undefined
    const h5 = await wx.createCheckout({
      orderId: "ord_h5_u",
      money: { amount: 100, currency: "CNY" },
      subject: "H5",
      mode: "h5",
      clientIp: "198.51.100.1",
    });
    expect(h5.providerOrderId).toBeUndefined();

    // attach > 128 UTF-8 bytes rejected before HTTP call
    await expect(
      wx.createCheckout({
        orderId: "ord_big_attach",
        money: { amount: 100, currency: "CNY" },
        subject: "Attach",
        metadata: { note: "中".repeat(50) },
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // getOrder leaves refundedAmount undefined
    const order = await wx.getOrder({ orderId: "ord_1" });
    expect(order.refundedAmount).toBeUndefined();

    // getRefund succeeds
    const refund = await wx.getRefund({ refundId: "ref_wx_99" });
    expect(refund.status).toBe("succeeded");
    expect(refund.money).toEqual({ amount: 800, currency: "CNY" });

    // Helper to build signed + AES-256-GCM encrypted webhook signed by certPrivateKey
    async function makeWebhook(
      eventType: string,
      plaintext: Record<string, unknown>,
      aad = "refund",
    ) {
      const nonce = "nonce12bytes";
      const enc = new TextEncoder();
      const aesKey = await globalThis.crypto.subtle.importKey(
        "raw",
        enc.encode(API_V3_KEY),
        { name: "AES-GCM" },
        false,
        ["encrypt"],
      );
      const encrypted = new Uint8Array(
        await globalThis.crypto.subtle.encrypt(
          { name: "AES-GCM", iv: enc.encode(nonce), additionalData: enc.encode(aad) },
          aesKey,
          enc.encode(JSON.stringify(plaintext)),
        ),
      );
      const rawBody = JSON.stringify({
        id: `EV-${eventType}`,
        create_time: "2026-12-17T10:00:00+08:00",
        resource_type: "encrypt-resource",
        event_type: eventType,
        resource: {
          original_type: aad,
          algorithm: "AEAD_AES_256_GCM",
          ciphertext: bytesToBase64(encrypted),
          associated_data: aad,
          nonce,
        },
      });
      const ts = String(Math.floor(FIXED_NOW_MS / 1000));
      const whNonce = "wh-nonce-cert";
      const sig = await rsaSignSha256(certPrivateKey, `${ts}\n${whNonce}\n${rawBody}\n`);
      return {
        headers: {
          "Wechatpay-Timestamp": ts,
          "Wechatpay-Nonce": whNonce,
          "Wechatpay-Signature": sig,
          "Wechatpay-Serial": PUB_KEY_ID,
        },
        rawBody,
      };
    }

    // REFUND.SUCCESS, REFUND.ABNORMAL, REFUND.CLOSED
    const refOk = await wx.verifyAndParseWebhook(
      await makeWebhook("REFUND.SUCCESS", {
        mchid: MCH_ID,
        out_trade_no: "ord_1",
        transaction_id: "4200009",
        out_refund_no: "ref_wx_99",
        refund_id: "5000099",
        refund_status: "SUCCESS",
        amount: { refund: 800, total: 2000, currency: "CNY" },
      }),
    );
    expect(refOk.type).toBe("refund.succeeded");
    expect(refOk.refundId).toBe("ref_wx_99");
    expect(refOk.amount).toBe(800);

    for (const failEvt of ["REFUND.ABNORMAL", "REFUND.CLOSED"]) {
      const parsed = await wx.verifyAndParseWebhook(
        await makeWebhook(failEvt, {
          mchid: MCH_ID,
          out_trade_no: "ord_1",
          out_refund_no: "ref_fail",
          refund_status: failEvt.split(".")[1],
          amount: { refund: 100, total: 2000, currency: "CNY" },
        }),
      );
      expect(parsed.type).toBe("refund.failed");
    }

    // Reject missing mchid
    await expect(
      wx.verifyAndParseWebhook(
        await makeWebhook(
          "TRANSACTION.SUCCESS",
          { appid: APP_ID, trade_state: "SUCCESS", amount: { total: 100 } },
          "transaction",
        ),
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Reject mismatched mchid
    await expect(
      wx.verifyAndParseWebhook(
        await makeWebhook(
          "TRANSACTION.SUCCESS",
          { mchid: "9999999999", appid: APP_ID, trade_state: "SUCCESS", amount: { total: 100 } },
          "transaction",
        ),
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Reject missing / mismatched appid on TRANSACTION.SUCCESS
    await expect(
      wx.verifyAndParseWebhook(
        await makeWebhook(
          "TRANSACTION.SUCCESS",
          { mchid: MCH_ID, appid: "wx_other", trade_state: "SUCCESS", amount: { total: 100 } },
          "transaction",
        ),
      ),
    ).rejects.toMatchObject({ code: "validation" });

    // Reject non-SUCCESS trade_state on TRANSACTION.SUCCESS
    await expect(
      wx.verifyAndParseWebhook(
        await makeWebhook(
          "TRANSACTION.SUCCESS",
          { mchid: MCH_ID, appid: APP_ID, trade_state: "NOTPAY", amount: { total: 100 } },
          "transaction",
        ),
      ),
    ).rejects.toMatchObject({ code: "validation" });
  });

  it("sends only transaction_id (never both) in refund(), preserves paidAt on REFUND orders, and maps WeChat business error codes", async () => {
    const platKeys = await generateRsa2048PemPair();

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/v3/refund/domestic/refunds")) {
        const body = JSON.parse(String(init?.body));
        expect(body.transaction_id).toBe("420000999");
        expect(body.out_trade_no).toBeUndefined();
        return signedWechatResponse(
          {
            refund_id: "50000999",
            out_refund_no: "ref_both_ids",
            out_trade_no: "ord_both_ids",
            transaction_id: "420000999",
            status: "SUCCESS",
            amount: { refund: 500, total: 1000, currency: "CNY" },
          },
          platKeys.privateKeyPem,
        );
      }
      if (url.pathname.includes("/transactions/out-trade-no/ord_refunded")) {
        return signedWechatResponse(
          {
            out_trade_no: "ord_refunded",
            transaction_id: "420000888",
            trade_state: "REFUND",
            success_time: "2026-12-18T10:00:00+08:00",
            amount: { total: 1000, currency: "CNY" },
          },
          platKeys.privateKeyPem,
        );
      }
      if (url.pathname.includes("/transactions/out-trade-no/ord_missing")) {
        return new Response(JSON.stringify({ code: "ORDERNOTEXIST", message: "订单不存在" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.pathname.includes("/transactions/out-trade-no/ord_paid_conflict")) {
        return new Response(JSON.stringify({ code: "ORDERPAID", message: "订单已支付" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      throw new Error(`Unexpected path: ${url.pathname}`);
    });

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      requireResponseSignature: true,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    const ref = await wx.refund({
      refundId: "ref_both_ids",
      orderId: "ord_both_ids",
      providerOrderId: "420000999",
      money: { amount: 500, currency: "CNY" },
      totalOrderAmount: 1000,
    });
    expect(ref.status).toBe("succeeded");

    const refundedOrder = await wx.getOrder({ orderId: "ord_refunded" });
    expect(refundedOrder.status).toBe("refunded");
    expect(refundedOrder.paidAt).toBe("2026-12-18T02:00:00.000Z");

    await expect(wx.getOrder({ orderId: "ord_missing" })).rejects.toMatchObject({
      code: "not_found",
      providerCode: "ORDERNOTEXIST",
    });

    await expect(wx.getOrder({ orderId: "ord_paid_conflict" })).rejects.toMatchObject({
      code: "conflict",
      providerCode: "ORDERPAID",
    });
  });

  it("validates config, checkout/refund/getRefund/closeOrder inputs, error mappings, and refund/unsupported webhook branches", async () => {
    const platformKeys = await generateRsa2048PemPair();

    // Config validation
    for (const badCfg of [
      { appId: "" },
      { mchId: "" },
      { mchSerialNo: "" },
      { privateKey: "" },
      { wechatpayPublicKey: "" },
      { timeoutMs: 0 },
      { webhookToleranceSeconds: -1 },
    ]) {
      expect(() =>
        createWechatPayProvider({
          appId: APP_ID,
          mchId: MCH_ID,
          mchSerialNo: MCH_SERIAL,
          privateKey: GO_MCH_PRIVATE_KEY_PEM,
          apiV3Key: API_V3_KEY,
          wechatpayPublicKey: platformKeys.publicKeyPem,
          ...badCfg,
        }),
      ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    }

    const fetchMock = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("/transactions/out-trade-no/ord_sign_err")) {
        return signedWechatResponse(
          { code: "SIGN_ERROR", message: "bad sign" },
          platformKeys.privateKeyPem,
          PUB_KEY_ID,
          401,
        );
      }
      if (url.includes("/transactions/out-trade-no/ord_rate_limit")) {
        return signedWechatResponse(
          { code: "FREQUENCY_LIMITED", message: "too fast" },
          platformKeys.privateKeyPem,
          PUB_KEY_ID,
          429,
        );
      }
      if (url.includes("/transactions/out-trade-no/ord_payerror")) {
        return signedWechatResponse(
          {
            out_trade_no: "ord_payerror",
            transaction_id: "420000_err",
            trade_state: "PAYERROR",
            amount: { total: 500, currency: "CNY" },
          },
          platformKeys.privateKeyPem,
        );
      }
      if (url.includes("/transactions/out-trade-no/ord_not_json")) {
        return new Response("<html>502</html>", { status: 502 });
      }
      if (url.includes("/transactions/native")) {
        return signedWechatResponse({}, platformKeys.privateKeyPem);
      }
      throw new Error(`Unexpected WeChat URL: ${url}`);
    });

    const wx = createWechatPayProvider({
      appId: APP_ID,
      mchId: MCH_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platformKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    // cancelSubscription is unsupported
    await expect(wx.cancelSubscription({ subscriptionId: "sub_1" })).rejects.toMatchObject({
      code: "unsupported",
      provider: "wechat",
    });

    // Validation edges across checkout, closeOrder, refund, getRefund, getOrder
    await expect(wx.createCheckout({ orderId: "o1", subject: "S" })).rejects.toMatchObject({
      code: "validation",
    });
    await expect(
      wx.createCheckout({ orderId: "o1", money: { amount: 100, currency: "USD" }, subject: "S" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({ orderId: " ", money: { amount: 100, currency: "CNY" }, subject: "S" }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({ orderId: "o1", money: { amount: 100, currency: "CNY" }, subject: " " }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        mode: "jsapi",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        mode: "h5",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({
        orderId: "o1",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        expiresAt: "not-a-date",
      }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.createCheckout({
        orderId: "ord_missing_code_url",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        mode: "qrcode",
      }),
    ).rejects.toMatchObject({ code: "provider_error" });

    await expect(wx.getOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(wx.closeOrder({})).rejects.toMatchObject({ code: "validation" });
    await expect(wx.getRefund({})).rejects.toMatchObject({ code: "validation" });

    // refund() with missing money throws PaymentError("validation"), not TypeError
    await expect(
      wx.refund({
        refundId: "ref_no_money",
        orderId: "o1",
        money: undefined as unknown as { amount: number; currency: string },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.refund({ refundId: " ", orderId: "o1", money: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.refund({ refundId: "r1", orderId: "o1", money: { amount: 100, currency: "USD" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.refund({ refundId: "r1", money: { amount: 100, currency: "CNY" } }),
    ).rejects.toMatchObject({ code: "validation" });
    await expect(
      wx.refund({
        refundId: "r1",
        orderId: "o1",
        money: { amount: 200, currency: "CNY" },
        totalOrderAmount: 100,
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Error code mapping + PAYERROR + non-JSON
    await expect(wx.getOrder({ orderId: "ord_sign_err" })).rejects.toMatchObject({
      code: "signature_invalid",
    });
    await expect(wx.getOrder({ orderId: "ord_rate_limit" })).rejects.toMatchObject({
      code: "rate_limited",
    });
    const payErrOrder = await wx.getOrder({ orderId: "ord_payerror" });
    expect(payErrOrder.status).toBe("failed");
    await expect(wx.getOrder({ orderId: "ord_not_json" })).rejects.toMatchObject({
      code: "provider_error",
      statusCode: 502,
    });

    // Helper to encrypt + sign WeChat webhook envelopes
    const encoder = new TextEncoder();
    const aesKey = await globalThis.crypto.subtle.importKey(
      "raw",
      encoder.encode(API_V3_KEY),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    async function sendEncryptedWebhook(
      eventType: string,
      decryptedPayload: Record<string, unknown>,
      overrideHeaders?: Record<string, string>,
    ) {
      const nonce = "123456789012";
      const aad = "refund";
      const cipherBuf = await globalThis.crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: encoder.encode(nonce),
          additionalData: encoder.encode(aad),
          tagLength: 128,
        },
        aesKey,
        encoder.encode(JSON.stringify(decryptedPayload)),
      );
      const rawBody = JSON.stringify({
        id: `evt_${eventType}`,
        create_time: "2026-12-18T10:00:00+08:00",
        event_type: eventType,
        resource: {
          original_type: eventType.startsWith("TRANSACTION.") ? "transaction" : "refund",
          algorithm: "AEAD_AES_256_GCM",
          ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
          nonce,
          associated_data: aad,
        },
      });
      const ts = String(Math.floor(FIXED_NOW_MS / 1000));
      const hdrNonce = "wx-hook-nonce";
      const sig = await rsaSignSha256(
        platformKeys.privateKeyPem,
        `${ts}\n${hdrNonce}\n${rawBody}\n`,
      );
      return wx.verifyAndParseWebhook({
        headers: {
          "wechatpay-timestamp": ts,
          "wechatpay-nonce": hdrNonce,
          "wechatpay-signature": sig,
          "wechatpay-serial": PUB_KEY_ID,
          ...overrideHeaders,
        },
        rawBody,
      });
    }

    // REFUND.ABNORMAL & REFUND.CLOSED -> refund.failed
    const abnormalEvt = await sendEncryptedWebhook("REFUND.ABNORMAL", {
      mchid: MCH_ID,
      out_trade_no: "ord_ref_1",
      transaction_id: "420000_1",
      out_refund_no: "ref_abn_1",
      refund_id: "503000_1",
      refund_status: "ABNORMAL",
      amount: { refund: 300, total: 500, currency: "CNY" },
    });
    expect(abnormalEvt.type).toBe("refund.failed");
    expect(abnormalEvt.refundId).toBe("ref_abn_1");
    expect(abnormalEvt.amount).toBe(300);

    // REFUND.SUCCESS with mismatched refund_status -> validation
    await expect(
      sendEncryptedWebhook("REFUND.SUCCESS", {
        mchid: MCH_ID,
        out_trade_no: "ord_ref_2",
        out_refund_no: "ref_bad_status",
        refund_status: "ABNORMAL",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Unknown event_type -> unsupported
    await expect(sendEncryptedWebhook("COUPON.SEND", { mchid: MCH_ID })).rejects.toMatchObject({
      code: "unsupported",
    });

    // Mismatched appid -> validation
    await expect(
      sendEncryptedWebhook("TRANSACTION.SUCCESS", {
        mchid: MCH_ID,
        appid: "wx_wrong_app",
        trade_state: "SUCCESS",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Missing appid on TRANSACTION.SUCCESS -> validation
    await expect(
      sendEncryptedWebhook("TRANSACTION.SUCCESS", {
        mchid: MCH_ID,
        trade_state: "SUCCESS",
      }),
    ).rejects.toMatchObject({ code: "validation" });

    // Missing required signature headers / malformed timestamp / invalid signature
    await expect(wx.verifyAndParseWebhook({ headers: {}, rawBody: "{}" })).rejects.toMatchObject({
      code: "signature_invalid",
    });
    await expect(
      sendEncryptedWebhook("REFUND.CLOSED", { mchid: MCH_ID }, { "wechatpay-timestamp": "abc" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
    await expect(
      sendEncryptedWebhook("REFUND.CLOSED", { mchid: MCH_ID }, { "wechatpay-signature": "AAAA" }),
    ).rejects.toMatchObject({ code: "signature_invalid" });
  });

  it("guards non-string apiV3Key, validates paymentType/maxWebhookBodyBytes, trims Wechatpay-Serial and refund reason, and omits currency when webhook amount is absent", async () => {
    const platformKeys = await generateRsa2048PemPair();

    expect(() =>
      createWechatPayProvider({
        mchId: MCH_ID,
        appId: APP_ID,
        mchSerialNo: MCH_SERIAL,
        privateKey: GO_MCH_PRIVATE_KEY_PEM,
        apiV3Key: 12345 as unknown as string,
        wechatpayPublicKey: platformKeys.publicKeyPem,
        wechatpayPublicKeyId: PUB_KEY_ID,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    expect(() =>
      createWechatPayProvider({
        mchId: MCH_ID,
        appId: APP_ID,
        mchSerialNo: MCH_SERIAL,
        privateKey: GO_MCH_PRIVATE_KEY_PEM,
        apiV3Key: API_V3_KEY,
        wechatpayPublicKey: platformKeys.publicKeyPem,
        wechatpayPublicKeyId: PUB_KEY_ID,
        maxWebhookBodyBytes: -1,
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    let capturedRefundBody: Record<string, unknown> | undefined;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v3/refund/domestic/refunds")) {
        capturedRefundBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return signedWechatResponse(
          {
            refund_id: "503000_trim",
            out_refund_no: "ref_trim_wx",
            out_trade_no: "ord_trim_wx",
            transaction_id: "420000_trim",
            status: "SUCCESS",
            amount: { refund: 200, total: 500, currency: "cny" },
          },
          platformKeys.privateKeyPem,
        );
      }
      throw new Error(`Unexpected WeChat URL: ${url}`);
    });

    const wx = createWechatPayProvider({
      mchId: MCH_ID,
      appId: APP_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platformKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    await expect(
      wx.createCheckout({
        orderId: "ord_bad_pt",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        paymentType: "recurring" as unknown as "one_time",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });

    // Whitespace-only reason omitted and lowercase currency normalized
    const refRes = await wx.refund({
      refundId: "ref_trim_wx",
      orderId: "ord_trim_wx",
      money: { amount: 200, currency: "CNY" },
      totalOrderAmount: 500,
      reason: "   ",
    });
    expect(refRes.money.currency).toBe("CNY");
    expect(capturedRefundBody?.reason).toBeUndefined();

    // Padded Wechatpay-Serial matches key AND missing amount leaves currency undefined
    const encoder = new TextEncoder();
    const aesKey = await globalThis.crypto.subtle.importKey(
      "raw",
      encoder.encode(API_V3_KEY),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const nonce = "123456789012";
    const aad = "refund";
    const cipherBuf = await globalThis.crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: encoder.encode(nonce),
        additionalData: encoder.encode(aad),
        tagLength: 128,
      },
      aesKey,
      encoder.encode(
        JSON.stringify({
          mchid: MCH_ID,
          out_trade_no: "ord_no_amt",
          out_refund_no: "ref_no_amt",
          refund_id: "503000_no_amt",
          refund_status: "CLOSED",
          amount: { currency: "CNY" },
        }),
      ),
    );
    const rawBody = JSON.stringify({
      id: "evt_wx_no_amt",
      create_time: "2026-12-18T10:00:00+08:00",
      event_type: "REFUND.CLOSED",
      resource: {
        original_type: "refund",
        algorithm: "AEAD_AES_256_GCM",
        ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
        nonce,
        associated_data: aad,
      },
    });
    const ts = String(Math.floor(FIXED_NOW_MS / 1000));
    const hdrNonce = "wx-pad-nonce";
    const sig = await rsaSignSha256(platformKeys.privateKeyPem, `${ts}\n${hdrNonce}\n${rawBody}\n`);
    const evt = await wx.verifyAndParseWebhook({
      headers: {
        "wechatpay-timestamp": ts,
        "wechatpay-nonce": hdrNonce,
        "wechatpay-signature": sig,
        "wechatpay-serial": `  ${PUB_KEY_ID}  `,
      },
      rawBody,
    });
    expect(evt.type).toBe("refund.failed");
    expect(evt.amount).toBeUndefined();
    expect(evt.currency).toBeUndefined();

    // Provider-level maxWebhookBodyBytes
    const smallWx = createWechatPayProvider({
      mchId: MCH_ID,
      appId: APP_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platformKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      maxWebhookBodyBytes: 64,
    });
    await expect(
      smallWx.verifyAndParseWebhook({
        headers: {
          "wechatpay-timestamp": ts,
          "wechatpay-nonce": hdrNonce,
          "wechatpay-signature": sig,
          "wechatpay-serial": PUB_KEY_ID,
        },
        rawBody,
      }),
    ).rejects.toMatchObject({ code: "validation", statusCode: 413, provider: "wechat" });

    // Invalid baseUrl & runtime metadata validation
    expect(() =>
      createWechatPayProvider({
        mchId: MCH_ID,
        appId: APP_ID,
        mchSerialNo: MCH_SERIAL,
        privateKey: GO_MCH_PRIVATE_KEY_PEM,
        apiV3Key: API_V3_KEY,
        wechatpayPublicKey: platformKeys.publicKeyPem,
        baseUrl: "   ",
      }),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    await expect(
      wx.createCheckout({
        orderId: "ord_bad_meta",
        money: { amount: 100, currency: "CNY" },
        subject: "S",
        notifyUrl: "https://notify.test/wx",
        metadata: "bad" as unknown as Record<string, string>,
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });

    // Upstream refund / getRefund missing refund_id throws provider_error
    const wxNoRefundId = createWechatPayProvider({
      mchId: MCH_ID,
      appId: APP_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platformKeys.publicKeyPem,
      baseUrl: LOCAL_BASE,
      fetch: async () =>
        new Response(JSON.stringify({ out_refund_no: "ref_no_id", status: "SUCCESS" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    await expect(
      wxNoRefundId.refund({
        refundId: "ref_no_id",
        orderId: "ord_1",
        money: { amount: 100, currency: "CNY" },
        totalOrderAmount: 100,
      }),
    ).rejects.toMatchObject({ code: "provider_error", provider: "wechat" });
    await expect(wxNoRefundId.getRefund({ refundId: "ref_no_id" })).rejects.toMatchObject({
      code: "provider_error",
      provider: "wechat",
    });
  });

  it("supports typed wechat h5Info, rejects quantity>1/bad options, propagates requestId, trims all signature headers, and enforces original_type/refund_status", async () => {
    const platformKeys = await generateRsa2048PemPair();
    let h5Body: Record<string, unknown> | undefined;
    let h5Count = 0;

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/v3/pay/transactions/h5")) {
        h5Count += 1;
        h5Body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return signedWechatResponse(
          { h5_url: "https://h5.test/pay?prepay=1" },
          platformKeys.privateKeyPem,
          PUB_KEY_ID,
          200,
          { "Wechatpay-Request-Id": " req_wx_h5_1 " },
        );
      }
      if (url.includes("/v3/pay/transactions/out-trade-no/ord_err")) {
        return new Response(
          JSON.stringify({
            code: "ORDERNOTEXIST",
            message: "order not found",
            upstream_secret: "SECRET_WX_RAW",
          }),
          {
            status: 404,
            headers: {
              "Content-Type": "application/json",
              "Wechatpay-Request-Id": "req_wx_err_1",
            },
          },
        );
      }
      if (url.includes("/v3/pay/transactions/out-trade-no/ord_partial_refund")) {
        return signedWechatResponse(
          {
            out_trade_no: "ord_partial_refund",
            transaction_id: "420000_partial",
            trade_state: "REFUND",
            amount: { total: 1000, currency: "CNY" },
            payer: { openid: "openid_partial" },
          },
          platformKeys.privateKeyPem,
          PUB_KEY_ID,
          200,
          { "Wechatpay-Request-Id": "req_wx_partial" },
        );
      }
      throw new Error(`Unexpected WeChat URL: ${url}`);
    });

    const wx = createWechatPayProvider({
      mchId: MCH_ID,
      appId: APP_ID,
      mchSerialNo: MCH_SERIAL,
      privateKey: GO_MCH_PRIVATE_KEY_PEM,
      apiV3Key: API_V3_KEY,
      wechatpayPublicKey: platformKeys.publicKeyPem,
      wechatpayPublicKeyId: PUB_KEY_ID,
      defaultNotifyUrl: `${LOCAL_BASE}/webhooks/wechat`,
      baseUrl: LOCAL_BASE,
      fetch: fetchMock,
      now: () => FIXED_NOW_MS,
      nonce: () => FIXED_NONCE,
    });

    const baseCheckout = {
      orderId: "ord_wx_h5",
      money: { amount: 100, currency: "CNY" as const },
      subject: "H5 Payment",
      clientIp: "203.0.113.7",
    };

    // Quantity / providerOptions validation
    await expect(wx.createCheckout({ ...baseCheckout, quantity: 2 })).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });
    await expect(wx.createCheckout({ ...baseCheckout, quantity: 0 })).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { wechat: { foo: 1 } as unknown as { h5Info: { type: string } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { alipay: { target: "page" } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { wechat: { h5Info: "bad" as unknown as { type: string } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { wechat: { h5Info: [] as unknown as { type: string } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { wechat: { h5Info: { type: "  " } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: {
          wechat: {
            h5Info: {
              type: "iOS",
              bogus: "x",
            } as unknown as { type: string },
          },
        },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "h5",
        providerOptions: { wechat: { h5Info: { type: "iOS", wapUrl: "   " } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      wx.createCheckout({
        ...baseCheckout,
        mode: "qrcode",
        providerOptions: { wechat: { h5Info: { type: "iOS" } } },
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });

    // Custom h5Info maps camelCase -> WeChat snake_case payload and exposes requestId
    const customH5 = await wx.createCheckout({
      ...baseCheckout,
      mode: "h5",
      quantity: 1,
      successUrl: `${LOCAL_BASE}/done?a=b`,
      providerOptions: {
        wechat: {
          h5Info: {
            type: "iOS",
            wapUrl: " https://wap.test ",
            wapName: "Paykeel Wap",
            appName: "Paykeel App",
            appUrl: "https://app.test",
            packageName: "com.paykeel.app",
          },
        },
      },
    });
    expect(customH5.requestId).toBe("req_wx_h5_1");
    expect(customH5.checkoutUrl).toBe(
      `https://h5.test/pay?prepay=1&redirect_url=${encodeURIComponent(`${LOCAL_BASE}/done?a=b`)}`,
    );
    expect(h5Body?.scene_info).toEqual({
      payer_client_ip: "203.0.113.7",
      h5_info: {
        type: "iOS",
        wap_url: "https://wap.test",
        wap_name: "Paykeel Wap",
        app_name: "Paykeel App",
        app_url: "https://app.test",
        package_name: "com.paykeel.app",
      },
    });

    // Default H5 info remains { type: "Wap" }
    await wx.createCheckout({ ...baseCheckout, orderId: "ord_wx_h5_default", mode: "h5" });
    expect(h5Count).toBe(2);
    expect(h5Body?.scene_info).toEqual({
      payer_client_ip: "203.0.113.7",
      h5_info: { type: "Wap" },
    });

    // Error response keeps requestId and toJSON() strips raw body
    let orderErr: unknown;
    try {
      await wx.getOrder({ orderId: "ord_err" });
    } catch (err) {
      orderErr = err;
    }
    expect(orderErr).toMatchObject({
      code: "not_found",
      provider: "wechat",
      providerCode: "ORDERNOTEXIST",
      requestId: "req_wx_err_1",
    });
    expect(JSON.stringify(orderErr)).not.toContain("SECRET_WX_RAW");
    expect((orderErr as { raw?: unknown }).raw).toEqual({
      code: "ORDERNOTEXIST",
      message: "order not found",
      upstream_secret: "SECRET_WX_RAW",
    });

    // trade_state="REFUND" maps to status "refunded" with refundedAmount left undefined
    // because WeChat query does not report cumulative refunded totals (may be partial refund).
    const partialRefundOrder = await wx.getOrder({ orderId: "ord_partial_refund" });
    expect(partialRefundOrder.status).toBe("refunded");
    expect(partialRefundOrder.refundedAmount).toBeUndefined();
    expect(partialRefundOrder.requestId).toBe("req_wx_partial");

    // Encrypted webhook builder for header-trim / original_type / refund_status edge cases
    const encoder = new TextEncoder();
    const aesKey = await globalThis.crypto.subtle.importKey(
      "raw",
      encoder.encode(API_V3_KEY),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    async function buildEncryptedWebhook(
      eventType: string,
      decrypted: Record<string, unknown>,
      originalType: string | undefined,
      headerOverrides: Record<string, string> = {},
    ) {
      const nonce = "123456789012";
      const aad = "transaction";
      const cipherBuf = await globalThis.crypto.subtle.encrypt(
        {
          name: "AES-GCM",
          iv: encoder.encode(nonce),
          additionalData: encoder.encode(aad),
          tagLength: 128,
        },
        aesKey,
        encoder.encode(JSON.stringify(decrypted)),
      );
      const rawBody = JSON.stringify({
        id: "evt_wx_edge_1",
        create_time: "2026-12-18T10:00:00+08:00",
        event_type: eventType,
        resource: {
          ...(originalType !== undefined ? { original_type: originalType } : {}),
          algorithm: "AEAD_AES_256_GCM",
          ciphertext: bytesToBase64(new Uint8Array(cipherBuf)),
          nonce,
          associated_data: aad,
        },
      });
      const ts = String(Math.floor(FIXED_NOW_MS / 1000));
      const hdrNonce = "wx-edge-nonce";
      const sig = await rsaSignSha256(
        platformKeys.privateKeyPem,
        `${ts}\n${hdrNonce}\n${rawBody}\n`,
      );
      return {
        rawBody,
        headers: {
          "wechatpay-timestamp": ts,
          "wechatpay-nonce": hdrNonce,
          "wechatpay-signature": sig,
          "wechatpay-serial": PUB_KEY_ID,
          ...headerOverrides,
        },
      };
    }

    // All Wechatpay-* headers are trimmed before use and signature verification
    const validEncrypted = await buildEncryptedWebhook(
      "TRANSACTION.SUCCESS",
      {
        mchid: MCH_ID,
        appid: APP_ID,
        out_trade_no: "ord_trim_headers",
        transaction_id: "420000_trim_hdr",
        trade_state: "SUCCESS",
        amount: { total: 100, currency: "CNY" },
      },
      "transaction",
    );
    const trimmedEvt = await wx.verifyAndParseWebhook({
      headers: {
        "wechatpay-timestamp": `  ${validEncrypted.headers["wechatpay-timestamp"]}  `,
        "wechatpay-nonce": `  ${validEncrypted.headers["wechatpay-nonce"]}  `,
        "wechatpay-signature": `  ${validEncrypted.headers["wechatpay-signature"]}  `,
        "wechatpay-serial": `  ${PUB_KEY_ID}  `,
      },
      rawBody: validEncrypted.rawBody,
    });
    expect(trimmedEvt.type).toBe("payment.succeeded");
    expect(trimmedEvt.orderId).toBe("ord_trim_headers");

    // SIGNTEST probe with surrounding whitespace is still rejected
    await expect(
      wx.verifyAndParseWebhook({
        headers: {
          ...validEncrypted.headers,
          "wechatpay-signature": "  WECHATPAY/SIGNTEST/abc  ",
        },
        rawBody: validEncrypted.rawBody,
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "wechat" });

    // resource.original_type checks for transaction and refund webhooks
    const mismatchedTransaction = await buildEncryptedWebhook(
      "TRANSACTION.SUCCESS",
      {
        mchid: MCH_ID,
        appid: APP_ID,
        trade_state: "SUCCESS",
        amount: { total: 100 },
      },
      "refund",
    );
    await expect(wx.verifyAndParseWebhook(mismatchedTransaction)).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });

    const missingTransactionType = await buildEncryptedWebhook(
      "TRANSACTION.SUCCESS",
      {
        mchid: MCH_ID,
        appid: APP_ID,
        trade_state: "SUCCESS",
        amount: { total: 100 },
      },
      undefined,
    );
    await expect(wx.verifyAndParseWebhook(missingTransactionType)).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });

    const mismatchedRefund = await buildEncryptedWebhook(
      "REFUND.SUCCESS",
      {
        mchid: MCH_ID,
        out_trade_no: "ord_ref_orig_type",
        out_refund_no: "ref_orig_type",
        refund_id: "503000_orig_type",
        refund_status: "SUCCESS",
        amount: { refund: 100, total: 200, currency: "CNY" },
      },
      "transaction",
    );
    await expect(wx.verifyAndParseWebhook(mismatchedRefund)).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });

    // Missing refund_status is strictly rejected (not silently treated as success)
    const missingRefundStatus = await buildEncryptedWebhook(
      "REFUND.SUCCESS",
      {
        mchid: MCH_ID,
        out_trade_no: "ord_ref_missing_status",
        out_refund_no: "ref_missing_status",
        refund_id: "503000_missing_status",
        amount: { refund: 100, total: 200, currency: "CNY" },
      },
      "refund",
    );
    await expect(wx.verifyAndParseWebhook(missingRefundStatus)).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });

    // REFUND.ABNORMAL requires refund_status="ABNORMAL", not "SUCCESS"
    const mismatchedAbnormal = await buildEncryptedWebhook(
      "REFUND.ABNORMAL",
      {
        mchid: MCH_ID,
        out_trade_no: "ord_ref_abn_mismatch",
        out_refund_no: "ref_abn_mismatch",
        refund_id: "503000_abn_mismatch",
        refund_status: "SUCCESS",
        amount: { refund: 100, total: 200, currency: "CNY" },
      },
      "refund",
    );
    await expect(wx.verifyAndParseWebhook(mismatchedAbnormal)).rejects.toMatchObject({
      code: "validation",
      provider: "wechat",
    });
  });
});
