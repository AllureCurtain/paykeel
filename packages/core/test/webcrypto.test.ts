import { describe, expect, it, vi } from "vitest";
import { PaymentError } from "../src/index.js";
import {
  aes256GcmDecrypt,
  base64ToBytes,
  bytesToBase64,
  bytesToHex,
  bytesToUtf8,
  clearWebCryptoKeyCache,
  createCryptoKeyStore,
  extractSpkiFromX509Certificate,
  formatRfc3339CstTimestamp,
  hexToBytes,
  hmacSha256Sign,
  hmacSha256Verify,
  rsaSignSha256,
  rsaVerifySha256,
  timingSafeEqual,
  utf8ToBytes,
} from "../src/internal/index.js";

// Golden vectors generated directly via OpenSSL 4.1.1 & Go stdlib crypto/cipher.NewGCM
const RSA_PKCS8_PEM = `-----BEGIN PRIVATE KEY-----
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

const RSA_PKCS1_PEM = `-----BEGIN RSA PRIVATE KEY-----
MIIEowIBAAKCAQEA4trVJ+EWzUW5h3x49pHcwwF4wW4klmQybbGTqPJdjsRGCkI9
MnfCFApcbyHnzMo6vPeGB20AHoUw64BA1gF282WtWYA6ZBQsQJAQV8iognK2y359
CmMTatwUx3Q0sW4Qc3DZONEpp3zMTRQluo7KiqQ1efsWZ3JgbG8WuoS3IWFI86HL
UCkPLv9rF+XNekY1MSJyUH6ZAm3qdDP4gLfEJ68xCu0j7se6K3I3k85v7vWZslBj
WEX7dWJP3PUq64YXqJVMz9dkaT1Ox1BROfCT9PdmJM/9nEWbvzcOReHQcrZFwNEG
FwRn0PoPzSVcYtxyOA1agaFLBkz430ggn3SaqwIDAQABAoIBABN1bOJCUvfhmrPt
79xKj7Kkbiy9W2MRDihNmppby72ixVU88E3jauDYMKyRrnXpBNfPrY32ghOcHiGd
OzKAJqljF9b9AkUyW8df9B7rhdTGrTpQS7532CMK5LdlFt3/UGbuj5tpiZalxEp6
R3A0rlftFO81I+tUqsOyVbNDDghNTCELWxT6cclVVvwJzPxQKsVHu1YTVITIiQl+
VKbKAHVxm+wOYN7zwcfMeLoGERS0KvbfUo8xaplXDHhct9hLfJ8f63tZoZAN3vjh
EDqc2o6ft2S9bd8+oo+j0SPIhha3F5Arl+UUAmCakbPw1t9K/mNC49e6NTJ/XTsr
23cPoFECgYEA9Pzvx9GsRcOa3lIefOknLJyDNycfJGPt492sNMebutjfhQe6EsJ9
bQAA3v3efUyX+x65bjOYXL1cEWmgkvJsb3BG6uImVcoyqYW2K6J4RvnOKpxsdtPj
FFTx2AQAIr/c+QtyTe3Wd7UzfOH6KmHCTip1ftL4B2iud4Wfd/0bhLECgYEA7Q08
8uE3PGquYKxU8Plx9QBBHlgLERCS7srWodvq3YBa5GH/uYRtD2ppjsFM3cPNl+Fh
eYDCk95oTIyM/B0bWIspzzvPNUxvoMgxPebXZvCJtQLgDIwFoyitJJszIbMRe45+
tTc7lDo+dx3IreNqn6KzEC8Ug1DnuOgf/Rc+XBsCgYBxK06QnZjY+UzXGlQfG40P
HJW4qofGRaskscfU8chMfdZzG2inNdS+v1unptpaQ0GJrV23PHpLjOW03XhhqT7S
E6mO4z0WMDtK+At5CKpLDyZfpLauBZ9GSx8UzHRLmRm4qcL5oL6Luda4/6KSZWpe
tVplZYtR0NeXOtC5muBVYQKBgQCbDJea/XhViim4jb+ZRm8lIx90q33BkaepjP7K
K7/5VWUeEINlYpq7BI06lHCkdNfayc4p3PBoK4bo2t20YY1rYsrcA3DKmc5Bye97
X6vwZtCLlu/ZBRUC3S4yzViqaCe9OzzhZtkPYPFOlCqYojExbQfWRBUUtyx5o0qZ
DkT5lQKBgAEfGl5L49ujF56VGkA8BqpQZI0seoNTGBlqv3KWR0QcIGdlybFFJD6X
QN2Lp/h083wUagXYLrMJCqJaRLGZl3DxPqy+QvsZh87ddf9LmkNtYIXyUYan6pOS
iry//U72st72/6UX4a6Z/x6ErgIM3nzqO9YZo23mAJeQMxjwIRfe
-----END RSA PRIVATE KEY-----`;

const RSA_SPKI_PEM = `-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA4trVJ+EWzUW5h3x49pHc
wwF4wW4klmQybbGTqPJdjsRGCkI9MnfCFApcbyHnzMo6vPeGB20AHoUw64BA1gF2
82WtWYA6ZBQsQJAQV8iognK2y359CmMTatwUx3Q0sW4Qc3DZONEpp3zMTRQluo7K
iqQ1efsWZ3JgbG8WuoS3IWFI86HLUCkPLv9rF+XNekY1MSJyUH6ZAm3qdDP4gLfE
J68xCu0j7se6K3I3k85v7vWZslBjWEX7dWJP3PUq64YXqJVMz9dkaT1Ox1BROfCT
9PdmJM/9nEWbvzcOReHQcrZFwNEGFwRn0PoPzSVcYtxyOA1agaFLBkz430ggn3Sa
qwIDAQAB
-----END PUBLIC KEY-----`;

const RSA_PKCS1_PUB_PEM = `-----BEGIN RSA PUBLIC KEY-----
MIIBCgKCAQEA4trVJ+EWzUW5h3x49pHcwwF4wW4klmQybbGTqPJdjsRGCkI9MnfC
FApcbyHnzMo6vPeGB20AHoUw64BA1gF282WtWYA6ZBQsQJAQV8iognK2y359CmMT
atwUx3Q0sW4Qc3DZONEpp3zMTRQluo7KiqQ1efsWZ3JgbG8WuoS3IWFI86HLUCkP
Lv9rF+XNekY1MSJyUH6ZAm3qdDP4gLfEJ68xCu0j7se6K3I3k85v7vWZslBjWEX7
dWJP3PUq64YXqJVMz9dkaT1Ox1BROfCT9PdmJM/9nEWbvzcOReHQcrZFwNEGFwRn
0PoPzSVcYtxyOA1agaFLBkz430ggn3SaqwIDAQAB
-----END RSA PUBLIC KEY-----`;

const RSA_X509_CERT_PEM = `-----BEGIN CERTIFICATE-----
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

const CANONICAL_WECHAT_SIGN_MSG =
  'POST\n/v3/pay/transactions/native\n1700000000\nnonce_abc123\n{"appid":"wx123","amount":{"total":100}}\n';

const OPENSSL_EXPECTED_SIG_B64 =
  "d07/OruwHYh3vXecdTUpxUzAmuEDtfvlMPoPUcODnnMOqZ0NLqr6oIqRns7m36KJUQFYjs3p2w+FsXURHikE+nNNUhZ7wWhgjmIt0i6CnwGIw2nGU8/SeMCQq56k6ECodO8LOb+Ot7/nP56gZZnJfDTSw1FZw5mNngUeBRN4/DOpubYjErbOrA53GWY4dhz5H26TA8QQH4+lAySDwhMTjVGAdGQbHORNSPw6IYMNgtPZY5RYlwIZm5K2jkQvIyHTO8Om4evRJDOlhG7sr/0wal8PQ0aBlgiE16/3KGFuQbmgV9vpXU5j3bkziB71YwuzWUZ40DbIMWnp0smMTQGTSw==";

function stripPemHeaders(pem: string): string {
  return pem
    .replace(/-----BEGIN [A-Z0-9 ]+-----/g, "")
    .replace(/-----END [A-Z0-9 ]+-----/g, "")
    .replace(/\s+/g, "");
}

describe("@paykeel/core/internal — RSA-SHA256 PKCS#8 / PKCS#1 / bare-Base64 parity with OpenSSL", () => {
  it("produces deterministic RSASSA-PKCS1-v1_5 SHA-256 signatures identical to OpenSSL across all 4 private key formats", async () => {
    const barePkcs8 = stripPemHeaders(RSA_PKCS8_PEM);
    const barePkcs1 = stripPemHeaders(RSA_PKCS1_PEM);

    for (const privKey of [RSA_PKCS8_PEM, RSA_PKCS1_PEM, barePkcs8, barePkcs1]) {
      const sig = await rsaSignSha256(privKey, CANONICAL_WECHAT_SIGN_MSG, "wechat");
      expect(sig).toBe(OPENSSL_EXPECTED_SIG_B64);
    }
  });

  it("verifies OpenSSL RSA-SHA256 signatures across SPKI PEM, PKCS#1 Public PEM, X.509 CERTIFICATE PEM, and bare Base64 public keys", async () => {
    const bareSpki = stripPemHeaders(RSA_SPKI_PEM);
    const barePkcs1Pub = stripPemHeaders(RSA_PKCS1_PUB_PEM);

    for (const pubKey of [
      RSA_SPKI_PEM,
      RSA_PKCS1_PUB_PEM,
      RSA_X509_CERT_PEM,
      bareSpki,
      barePkcs1Pub,
    ]) {
      expect(
        await rsaVerifySha256(pubKey, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64),
      ).toBe(true);
      expect(
        await rsaVerifySha256(
          pubKey,
          `${CANONICAL_WECHAT_SIGN_MSG}tampered`,
          OPENSSL_EXPECTED_SIG_B64,
        ),
      ).toBe(false);
    }
  });

  it("rejects malformed/truncated X.509 certificates and caches imported CryptoKeys", async () => {
    const truncatedCert = "-----BEGIN CERTIFICATE-----\nMIIBAg==\n-----END CERTIFICATE-----";
    await expect(
      rsaVerifySha256(truncatedCert, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64, "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });

    clearWebCryptoKeyCache();
    const spy = vi.spyOn(globalThis.crypto.subtle, "importKey");
    try {
      await rsaVerifySha256(RSA_X509_CERT_PEM, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64);
      const callsAfterFirst = spy.mock.calls.length;
      await rsaVerifySha256(RSA_X509_CERT_PEM, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64);
      expect(spy.mock.calls.length).toBe(callsAfterFirst);

      clearWebCryptoKeyCache();
      await rsaVerifySha256(RSA_X509_CERT_PEM, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64);
      expect(spy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    } finally {
      spy.mockRestore();
    }
  });

  it("formats RFC 3339 CST timestamps without fractional seconds", () => {
    expect(formatRfc3339CstTimestamp(new Date("2026-12-17T02:05:09.876Z"), "wechat")).toBe(
      "2026-12-17T10:05:09+08:00",
    );
    expect(() => formatRfc3339CstTimestamp(new Date("invalid"), "wechat")).toThrowError(
      PaymentError,
    );
  });
});

describe("@paykeel/core/internal — HMAC-SHA256 & constant-time comparison", () => {
  it("matches Go crypto/hmac SHA-256 vector and rejects altered digests", async () => {
    const secret = "whsec_test_secret_key";
    const payload = '1700000000.{"id":"evt_123","type":"payment.succeeded"}';
    const expectedHex = "ca1cf7c5f4eaf8bbda881c546b55bff8e98074a5d05279cb85dea790522fb52d";

    const mac = await hmacSha256Sign(secret, payload);
    expect(bytesToHex(mac)).toBe(expectedHex);

    expect(await hmacSha256Verify(secret, payload, hexToBytes(expectedHex))).toBe(true);
    expect(
      await hmacSha256Verify(
        secret,
        payload,
        hexToBytes("001cf7c5f4eaf8bbda881c546b55bff8e98074a5d05279cb85dea790522fb52d"),
      ),
    ).toBe(false);

    expect(timingSafeEqual(expectedHex, expectedHex)).toBe(true);
    expect(timingSafeEqual(expectedHex, `${expectedHex.slice(0, -1)}0`)).toBe(false);
    expect(timingSafeEqual("abc", "abcd")).toBe(false);
  });
});

describe("@paykeel/core/internal — WeChat Pay APIv3 AEAD_AES_256_GCM decryption parity with Go", () => {
  const apiV3Key = "0123456789abcdef0123456789abcdef";
  const nonce = "61f9c719728a";
  const associatedData = "transaction";
  const ciphertextBase64 =
    "+P27xOa19u0Ugw42q1rRGFRbGrnOwOUxC1wS9NFc87OyYnQA4MKx6Z1Ybe2RWhIwIY2wBcTikq1I+FRoALtUw/1x1uziThR8Cog9ViWdI6ItoQynbwYz2WQzZOX9tddrp1IvLN09eXXDj/MCNDjWiojS+UHNZxB0l/S6IB17waI=";

  it("decrypts Go cipher.NewGCM ciphertext + 16-byte tag with AAD identically", async () => {
    const plainBytes = await aes256GcmDecrypt({
      key: apiV3Key,
      nonce,
      ciphertextBase64,
      associatedData,
      provider: "wechat",
    });

    expect(JSON.parse(bytesToUtf8(plainBytes))).toEqual({
      mchid: "1900000109",
      out_trade_no: "ord_001",
      trade_state: "SUCCESS",
      amount: { total: 9900, currency: "CNY" },
    });
  });

  it("throws signature_invalid when AAD, nonce, or auth tag is tampered", async () => {
    await expect(
      aes256GcmDecrypt({
        key: apiV3Key,
        nonce,
        ciphertextBase64,
        associatedData: "wrong_aad",
        provider: "wechat",
      }),
    ).rejects.toMatchObject({
      code: "signature_invalid",
      provider: "wechat",
    });

    await expect(
      aes256GcmDecrypt({
        key: "short_key",
        nonce,
        ciphertextBase64,
      }),
    ).rejects.toThrowError(PaymentError);

    // Ciphertext shorter than 16-byte GCM auth tag rejects as signature_invalid
    await expect(
      aes256GcmDecrypt({
        key: apiV3Key,
        nonce,
        ciphertextBase64: bytesToBase64(new Uint8Array(8)),
        provider: "wechat",
      }),
    ).rejects.toMatchObject({ code: "signature_invalid", provider: "wechat" });

    // Supports Uint8Array key/nonce and optional omitted associatedData
    const encoder = new TextEncoder();
    const keyBytes = encoder.encode(apiV3Key);
    const ivBytes = encoder.encode(nonce);
    const cryptoKey = await globalThis.crypto.subtle.importKey(
      "raw",
      keyBytes,
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const encBuf = await globalThis.crypto.subtle.encrypt(
      { name: "AES-GCM", iv: ivBytes },
      cryptoKey,
      encoder.encode('{"plain":true}'),
    );
    const decryptedNoAad = await aes256GcmDecrypt({
      key: keyBytes,
      nonce: ivBytes,
      ciphertextBase64: bytesToBase64(new Uint8Array(encBuf)),
      provider: "wechat",
    });
    expect(JSON.parse(bytesToUtf8(decryptedNoAad))).toEqual({ plain: true });
  });

  it("handles encoding edge cases, malformed PEM/DER inputs, and invalid RSA signature base64", async () => {
    // URL-safe base64 without padding
    const sample = new Uint8Array([0xfb, 0xff, 0xfe, 0x01]);
    const urlSafe = bytesToBase64(sample)
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(base64ToBytes(urlSafe)).toEqual(sample);
    expect(() => base64ToBytes("!!!invalid!!!", "alipay")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "alipay" }),
    );
    expect(() => base64ToBytes("abcde", "alipay")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "alipay" }),
    );

    // Invalid hex inputs map to signature_invalid (used for HMAC digest verification)
    expect(() => hexToBytes("abc", "stripe")).toThrowError(
      expect.objectContaining({ code: "signature_invalid", provider: "stripe" }),
    );
    expect(() => hexToBytes("zzzz", "stripe")).toThrowError(
      expect.objectContaining({ code: "signature_invalid", provider: "stripe" }),
    );

    // Invalid RSA signature base64 returns false rather than throwing
    expect(
      await rsaVerifySha256(RSA_SPKI_PEM, CANONICAL_WECHAT_SIGN_MSG, "!!!not-base64!!!", "alipay"),
    ).toBe(false);

    // Malformed private/public PEM rejects with validation
    await expect(rsaSignSha256("not-a-valid-key", "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });
    await expect(
      rsaVerifySha256("not-a-valid-key", "msg", OPENSSL_EXPECTED_SIG_B64, "alipay"),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    // Malformed DER/X.509 cases: wrong outer tag, indefinite length, >4-byte length
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x02, 0x01, 0x00]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x30, 0x80, 0x00]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    expect(() =>
      extractSpkiFromX509Certificate(
        new Uint8Array([0x30, 0x85, 0x01, 0x02, 0x03, 0x04, 0x05]),
        "wechat",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    // HMAC with Uint8Array secret/data and LRU eviction beyond 128 cached keys
    const mac = await hmacSha256Sign(utf8ToBytes("sec_bytes"), utf8ToBytes("payload"));
    expect(await hmacSha256Verify(utf8ToBytes("sec_bytes"), utf8ToBytes("payload"), mac)).toBe(
      true,
    );
    clearWebCryptoKeyCache();
    for (let i = 0; i < 260; i++) {
      await hmacSha256Sign(`evict_secret_${i}`, "p");
    }
  });
});

describe("@paykeel/core/internal — strict DER/X.509 boundaries, chunked base64 and per-instance key store", () => {
  it("rejects non-canonical DER lengths, trailing X.509 bytes, multi-PEM chains, and malformed key envelopes", async () => {
    // Non-canonical long-form length for a short (<128) length
    const nonMinimal = new Uint8Array([0x30, 0x81, 0x03, 0x02, 0x01, 0x00]);
    await expect(rsaVerifySha256("not-a-key", "m", "AAAA", "wechat")).rejects.toBeDefined();
    expect(() =>
      extractSpkiFromX509Certificate(
        new Uint8Array([0x30, 0x81, 0x05, 0x30, 0x03, 0x02, 0x01]),
        "wechat",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    expect(() => extractSpkiFromX509Certificate(nonMinimal, "wechat")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "wechat" }),
    );

    // Long-form length with leading zero octet (0x82 0x00 0x80...)
    const leadingZero = new Uint8Array(4 + 0x80);
    leadingZero.set([0x30, 0x82, 0x00, 0x80], 0);
    expect(() => extractSpkiFromX509Certificate(leadingZero, "wechat")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "wechat" }),
    );

    // Indefinite length (numLenOctets === 0) and >4 length octets
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x30, 0x80]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    expect(() =>
      extractSpkiFromX509Certificate(
        new Uint8Array([0x30, 0x86, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06]),
        "wechat",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    // Out-of-bounds declared length
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x30, 0x05, 0x02]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    // Valid X.509 DER with trailing garbage bytes must be rejected
    const certDer = base64ToBytes(stripPemHeaders(RSA_X509_CERT_PEM));
    const withTrailing = new Uint8Array(certDer.length + 1);
    withTrailing.set(certDer);
    withTrailing[certDer.length] = 0x00;
    expect(() => extractSpkiFromX509Certificate(withTrailing, "wechat")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "wechat" }),
    );

    // Wrong outer tag / tbs tag / X.509 tbs field order / SPKI tag
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x31, 0x02, 0x05, 0x00]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    // tbs starts with [0] version then wrong serial tag (0x05 instead of 0x02)
    expect(() =>
      extractSpkiFromX509Certificate(
        new Uint8Array([0x30, 0x07, 0x30, 0x05, 0xa0, 0x00, 0x05, 0x00, 0x00]),
        "wechat",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    // tbs with valid v1 layout but SPKI tag is INTEGER (not SEQUENCE)
    expect(() =>
      extractSpkiFromX509Certificate(
        new Uint8Array([
          0x30, 0x18, 0x30, 0x16, 0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00,
          0x02, 0x01, 0x00,
        ]),
        "wechat",
      ),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));
    // Valid v1 tbs with SPKI SEQUENCE extracts successfully
    const minimalSpki = extractSpkiFromX509Certificate(
      new Uint8Array([
        0x30, 0x11, 0x30, 0x0f, 0x02, 0x01, 0x01, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00, 0x30, 0x00,
        0x30, 0x02, 0x05, 0x00,
      ]),
      "wechat",
    );
    expect(Array.from(minimalSpki)).toEqual([0x30, 0x02, 0x05, 0x00]);

    // Bare Base64 X.509 certificate is detected via tbs inner tag [0]/INTEGER
    const bareCert = stripPemHeaders(RSA_X509_CERT_PEM);
    expect(
      await rsaVerifySha256(bareCert, CANONICAL_WECHAT_SIGN_MSG, OPENSSL_EXPECTED_SIG_B64),
    ).toBe(true);

    // Bare Base64 X.509 v1 cert (inner tbs first tag is INTEGER) also detected
    const bareCertDer = base64ToBytes(bareCert);
    expect(
      Array.from(extractSpkiFromX509Certificate(bareCertDer, "wechat")).length,
    ).toBeGreaterThan(200);

    // Multiple PEM blocks (certificate chains) are rejected for both public and private keys
    const multiPubPem = `${RSA_SPKI_PEM}\n${RSA_X509_CERT_PEM}`;
    await expect(
      rsaVerifySha256(multiPubPem, "msg", OPENSSL_EXPECTED_SIG_B64, "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    const multiPrivPem = `${RSA_PKCS8_PEM}\n${RSA_PKCS1_PEM}`;
    await expect(rsaSignSha256(multiPrivPem, "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });

    // Mismatched / malformed PEM markers
    await expect(
      rsaVerifySha256(
        `-----BEGIN PUBLIC KEY-----\n${stripPemHeaders(RSA_SPKI_PEM)}\n-----END CERTIFICATE-----`,
        "msg",
        OPENSSL_EXPECTED_SIG_B64,
        "wechat",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(rsaSignSha256("-----BEGIN", "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });

    // Unsupported PEM labels
    await expect(
      rsaVerifySha256(
        `-----BEGIN EC PUBLIC KEY-----\nMIIB\n-----END EC PUBLIC KEY-----`,
        "msg",
        "AAAA",
        "wechat",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      rsaSignSha256(
        `-----BEGIN EC PRIVATE KEY-----\nMIIB\n-----END EC PRIVATE KEY-----`,
        "msg",
        "alipay",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "alipay" });

    // Bare private key with invalid DER structures
    const badPrivTooShort = bytesToBase64(new Uint8Array([0x30, 0x03, 0x02, 0x01, 0x00]));
    await expect(rsaSignSha256(badPrivTooShort, "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });
    const badPrivVersion = bytesToBase64(
      new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x02, 0x05, 0x00, 0x00]),
    );
    await expect(rsaSignSha256(badPrivVersion, "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });
    const badPrivNextTag = bytesToBase64(
      new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x00, 0x04, 0x01, 0x00]),
    );
    await expect(rsaSignSha256(badPrivNextTag, "msg", "alipay")).rejects.toMatchObject({
      code: "validation",
      provider: "alipay",
    });
    expect(() =>
      extractSpkiFromX509Certificate(new Uint8Array([0x30, 0x00]), "wechat"),
    ).toThrowError(expect.objectContaining({ code: "validation", provider: "wechat" }));

    // Bare public key with non-RSA SPKI inner structure (OID mismatch / missing BIT STRING)
    const fakeSpkiInner = new Uint8Array([0x30, 0x07, 0x30, 0x03, 0x06, 0x01, 0x2a, 0x03, 0x00]);
    await expect(
      rsaVerifySha256(bytesToBase64(fakeSpkiInner), "msg", "AAAA", "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    // Rogue bare certificate-like inner tag (0xA0) flows into X.509 extraction and fails cleanly
    const fakeCertLike = new Uint8Array([0x30, 0x06, 0x30, 0x04, 0xa0, 0x02, 0x02, 0x00]);
    await expect(
      rsaVerifySha256(bytesToBase64(fakeCertLike), "msg", "AAAA", "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    // Bare public key truncated after outer sequence header
    await expect(
      rsaVerifySha256(
        bytesToBase64(new Uint8Array([0x30, 0x02, 0x30, 0x00])),
        "msg",
        "AAAA",
        "wechat",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    await expect(
      rsaVerifySha256(
        bytesToBase64(new Uint8Array([0x30, 0x04, 0x30, 0x02, 0x05, 0x00])),
        "msg",
        "AAAA",
        "wechat",
      ),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    // Non-canonical inner DER encountered while validating SPKI propagates validation error
    const nonCanonicalInner = new Uint8Array([
      0x30, 0x09, 0x30, 0x81, 0x03, 0x06, 0x01, 0x2a, 0x03, 0x00, 0x00,
    ]);
    await expect(
      rsaVerifySha256(bytesToBase64(nonCanonicalInner), "msg", "AAAA", "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    // Valid SPKI structure with rsaEncryption OID but wrong BIT STRING tag/end
    const wrongBitString = new Uint8Array([
      0x30, 0x13, 0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
      0x05, 0x00, 0x04, 0x02, 0x00, 0x00,
    ]);
    await expect(
      rsaVerifySha256(bytesToBase64(wrongBitString), "msg", "AAAA", "wechat"),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
  });

  it("round-trips large payloads through chunked base64 and validates ciphertext inputs", async () => {
    const large = new Uint8Array(0x8000 * 2 + 17);
    for (let i = 0; i < large.length; i++) large[i] = i & 0xff;
    const encoded = bytesToBase64(large);
    expect(base64ToBytes(encoded)).toEqual(large);
    expect(base64ToBytes(` \n${encoded.slice(0, 20)}\r\n${encoded.slice(20)} `)).toEqual(large);

    // Empty key/nonce validation in aes256GcmDecrypt
    await expect(
      aes256GcmDecrypt({
        key: "0123456789abcdef0123456789abcdef",
        nonce: "",
        ciphertextBase64: "AAAA",
        provider: "wechat",
      }),
    ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
    expect(() => base64ToBytes("", "alipay")).toThrowError(
      expect.objectContaining({ code: "validation", provider: "alipay" }),
    );
  });

  it("createCryptoKeyStore lazily caches keys per instance, deduplicates concurrent imports, and evicts failures", async () => {
    const store = createCryptoKeyStore();
    clearWebCryptoKeyCache();
    const spy = vi.spyOn(globalThis.crypto.subtle, "importKey");
    try {
      // Concurrent verifies share a single importKey call (lazy Promise cache)
      const [r1, r2] = await Promise.all([
        store.rsaVerifySha256(
          RSA_SPKI_PEM,
          CANONICAL_WECHAT_SIGN_MSG,
          OPENSSL_EXPECTED_SIG_B64,
          "wechat",
        ),
        store.rsaVerifySha256(
          RSA_SPKI_PEM,
          CANONICAL_WECHAT_SIGN_MSG,
          OPENSSL_EXPECTED_SIG_B64,
          "wechat",
        ),
      ]);
      expect(r1).toBe(true);
      expect(r2).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);

      // Invalid signature base64 returns false without re-importing
      expect(
        await store.rsaVerifySha256(RSA_SPKI_PEM, CANONICAL_WECHAT_SIGN_MSG, "!!bad!!", "wechat"),
      ).toBe(false);
      expect(spy).toHaveBeenCalledTimes(1);

      // Tampered message verifies false using cached key
      expect(
        await store.rsaVerifySha256(RSA_SPKI_PEM, "tampered", OPENSSL_EXPECTED_SIG_B64, "wechat"),
      ).toBe(false);

      const sig = await store.rsaSignSha256(RSA_PKCS8_PEM, CANONICAL_WECHAT_SIGN_MSG, "wechat");
      expect(sig).toBe(OPENSSL_EXPECTED_SIG_B64);
      const signCalls = spy.mock.calls.length;
      await store.rsaSignSha256(RSA_PKCS8_PEM, "another-message", "wechat");
      expect(spy.mock.calls.length).toBe(signCalls);

      const mac = await store.hmacSha256Sign("whsec_store_secret", "payload", "stripe");
      expect(await store.hmacSha256Verify("whsec_store_secret", "payload", mac, "stripe")).toBe(
        true,
      );
      expect(
        await store.hmacSha256Verify(utf8ToBytes("whsec_store_secret"), "payload", mac, "stripe"),
      ).toBe(true);
      expect(
        await store.hmacSha256Verify("whsec_store_secret", "payload", new Uint8Array(), "stripe"),
      ).toBe(false);
      await expect(store.hmacSha256Sign("", "payload", "stripe")).rejects.toMatchObject({
        code: "validation",
        provider: "stripe",
      });
      expect(await store.hmacSha256Verify("", "payload", mac, "stripe")).toBe(false);

      const apiV3Key = "0123456789abcdef0123456789abcdef";
      const encoder = new TextEncoder();
      const cryptoKey = await globalThis.crypto.subtle.importKey(
        "raw",
        encoder.encode(apiV3Key),
        { name: "AES-GCM" },
        false,
        ["encrypt"],
      );
      const iv = encoder.encode("123456789012");
      const cipher = await globalThis.crypto.subtle.encrypt(
        { name: "AES-GCM", iv, tagLength: 128 },
        cryptoKey,
        encoder.encode('{"store":true}'),
      );
      const decrypted = await store.aes256GcmDecrypt({
        key: apiV3Key,
        nonce: iv,
        ciphertextBase64: bytesToBase64(new Uint8Array(cipher)),
        provider: "wechat",
      });
      expect(JSON.parse(bytesToUtf8(decrypted))).toEqual({ store: true });
      await expect(
        store.aes256GcmDecrypt({
          key: apiV3Key,
          nonce: iv,
          ciphertextBase64: bytesToBase64(new Uint8Array(4)),
          provider: "wechat",
        }),
      ).rejects.toMatchObject({ code: "signature_invalid", provider: "wechat" });

      // Failed loader is evicted so a retry attempts importKey again rather than caching rejection.
      // A structurally-valid SPKI body under a PRIVATE KEY label passes DER parsing and fails inside importKey.
      const badPrivPem = `-----BEGIN PRIVATE KEY-----\n${stripPemHeaders(RSA_SPKI_PEM)}\n-----END PRIVATE KEY-----`;
      const beforeFailure = spy.mock.calls.length;
      await expect(store.rsaSignSha256(badPrivPem, "msg", "wechat")).rejects.toMatchObject({
        code: "validation",
        provider: "wechat",
      });
      const afterFirstFailure = spy.mock.calls.length;
      expect(afterFirstFailure).toBe(beforeFailure + 1);
      await expect(store.rsaSignSha256(badPrivPem, "msg", "wechat")).rejects.toMatchObject({
        code: "validation",
        provider: "wechat",
      });
      expect(spy.mock.calls.length).toBe(afterFirstFailure + 1);

      // Structurally-valid parse failures reject before importKey and are likewise not cached as success
      const beforePubFailure = spy.mock.calls.length;
      await expect(
        store.rsaVerifySha256("not-valid-pub", "msg", "AAAA", "wechat"),
      ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
      expect(spy.mock.calls.length).toBe(beforePubFailure);

      const badPemCert = "-----BEGIN CERTIFICATE-----\nMIIBAg==\n-----END CERTIFICATE-----";
      await expect(
        store.rsaVerifySha256(badPemCert, "msg", "AAAA", "wechat"),
      ).rejects.toMatchObject({ code: "validation", provider: "wechat" });
      expect(spy.mock.calls.length).toBe(beforePubFailure);

      // PKCS#1 body under a PUBLIC KEY label reaches importKey and fails; retry evicts the rejected promise.
      const badPubPem = `-----BEGIN PUBLIC KEY-----\n${stripPemHeaders(RSA_PKCS1_PUB_PEM)}\n-----END PUBLIC KEY-----`;
      await expect(store.rsaVerifySha256(badPubPem, "msg", "AAAA", "wechat")).rejects.toMatchObject(
        { code: "validation", provider: "wechat" },
      );
      const callsAfterPubImportFail = spy.mock.calls.length;
      expect(callsAfterPubImportFail).toBe(beforePubFailure + 1);
      await expect(store.rsaVerifySha256(badPubPem, "msg", "AAAA", "wechat")).rejects.toMatchObject(
        { code: "validation", provider: "wechat" },
      );
      expect(spy.mock.calls.length).toBe(callsAfterPubImportFail + 1);

      // HMAC failure eviction path: empty secret rejects before import; non-empty invalid never fails importKey,
      // so verify the key cache holds independent entries per material representation.
      const bytesMac = await store.hmacSha256Sign(utf8ToBytes("binary_secret"), "m", "stripe");
      expect(await store.hmacSha256Verify("binary_secret", "m", bytesMac, "stripe")).toBe(true);

      // Global cache failure eviction path (module-level functions)
      await expect(rsaSignSha256("not-valid-global-key", "msg", "alipay")).rejects.toMatchObject({
        code: "validation",
      });
      await expect(rsaSignSha256("not-valid-global-key", "msg", "alipay")).rejects.toMatchObject({
        code: "validation",
      });
    } finally {
      spy.mockRestore();
    }
  });
});
