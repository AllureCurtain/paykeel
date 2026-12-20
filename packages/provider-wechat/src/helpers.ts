import {
  mapHttpStatusToErrorCode,
  type OrderStatus,
  PaymentError,
  type PaymentErrorCode,
  type RefundStatus,
} from "@paykeel/core";
import {
  type CryptoKeyStore,
  concatBytes,
  isRecord,
  rsaSignSha256,
  rsaVerifySha256,
  utf8ToBytes,
} from "@paykeel/core/internal";

export const WECHAT_PROVIDER_NAME = "wechat";
const MAX_ATTACH_BYTES = 128;

export function encodeWechatAttachMetadata(
  metadata: Record<string, string> | undefined,
): string | undefined {
  if (!metadata || Object.keys(metadata).length === 0) return undefined;
  const serialized = JSON.stringify(metadata);
  const byteLen = utf8ToBytes(serialized).length;
  if (byteLen > MAX_ATTACH_BYTES) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: `WeChat Pay attach metadata exceeds ${MAX_ATTACH_BYTES}-byte limit (${byteLen} bytes).`,
    });
  }
  return serialized;
}

export function decodeWechatAttachMetadata(attach: string | undefined): Record<string, string> {
  if (!attach) return {};
  try {
    const parsed = JSON.parse(attach);
    if (isRecord(parsed)) {
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string") out[k] = v;
        else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
      }
      return out;
    }
  } catch {
    // Non-JSON attach string
  }
  return { attach };
}

/**
 * Maps WeChat Pay APIv3 `trade_state` to normalized `OrderStatus`.
 *
 * IMPORTANT: WeChat returns `trade_state: "REFUND"` (transferred to refund) whenever the order has
 * ANY refund — including a 1-cent partial refund — and its transaction query API does not return
 * cumulative refunded totals. `"REFUND"` is therefore mapped to `"refunded"` for compatibility,
 * but callers MUST NOT assume a full refund: reconcile exact refunded amounts via local refund
 * ledger + `getRefund()` + refund webhooks.
 */
export function mapWechatTradeState(tradeState: string | undefined): OrderStatus {
  switch (tradeState) {
    case "SUCCESS":
      return "succeeded";
    case "CLOSED":
    case "REVOKED":
      return "closed";
    case "REFUND":
      return "refunded";
    case "PAYERROR":
      return "failed";
    default:
      return "pending";
  }
}

export function mapWechatRefundStatus(rawStatus: string | undefined): RefundStatus {
  switch (rawStatus) {
    case "SUCCESS":
      return "succeeded";
    case "CLOSED":
    case "ABNORMAL":
      return "failed";
    default:
      return "pending";
  }
}

export function mapWechatErrorCode(
  statusCode: number,
  providerCode: string | undefined,
): PaymentErrorCode {
  switch (providerCode) {
    case "ORDERNOTEXIST":
    case "RESOURCE_NOT_EXISTS":
    case "REFUND_NOT_EXISTS":
      return "not_found";
    case "ORDER_CLOSED":
    case "ORDERPAID":
    case "OUT_TRADE_NO_USED":
    case "TRADE_ERROR":
      return "conflict";
    case "SIGN_ERROR":
      return "signature_invalid";
    case "FREQUENCY_LIMITED":
    case "RATELIMIT_EXCEEDED":
      return "rate_limited";
    default:
      return mapHttpStatusToErrorCode(statusCode);
  }
}

export interface WechatSignatureVerifierOptions {
  primaryPublicKey: string;
  primaryPublicKeyId?: string;
  additionalKeys: ReadonlyMap<string, string>;
  webhookToleranceSeconds: number;
  nowFn: () => number;
  /** Optional per-provider-instance lazy key cache. */
  cryptoStore?: CryptoKeyStore;
}

export function resolveWechatVerificationPublicKey(
  serial: string | null | undefined,
  options: Pick<
    WechatSignatureVerifierOptions,
    "primaryPublicKey" | "primaryPublicKeyId" | "additionalKeys"
  >,
): string {
  const trimmedSerial = serial?.trim() || undefined;
  if (trimmedSerial) {
    const rotatedKey = options.additionalKeys.get(trimmedSerial);
    if (rotatedKey !== undefined) {
      return rotatedKey;
    }
  }
  if (options.primaryPublicKeyId) {
    if (!trimmedSerial || trimmedSerial !== options.primaryPublicKeyId) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: WECHAT_PROVIDER_NAME,
        message: "WeChat Pay signature serial does not match any configured public key.",
      });
    }
  }
  return options.primaryPublicKey;
}

export async function buildWechatAuthHeader(options: {
  method: "GET" | "POST";
  pathWithQuery: string;
  bodyText: string;
  mchId: string;
  mchSerialNo: string;
  privateKey: string;
  nowFn: () => number;
  nonceFn: () => string;
  cryptoStore?: CryptoKeyStore;
}): Promise<string> {
  const timestampSec = String(Math.floor(options.nowFn() / 1000));
  const nonce = options.nonceFn();
  const signingMessage = `${options.method}\n${options.pathWithQuery}\n${timestampSec}\n${nonce}\n${options.bodyText}\n`;
  const signature = options.cryptoStore
    ? await options.cryptoStore.rsaSignSha256(
        options.privateKey,
        signingMessage,
        WECHAT_PROVIDER_NAME,
      )
    : await rsaSignSha256(options.privateKey, signingMessage, WECHAT_PROVIDER_NAME);
  return (
    `WECHATPAY2-SHA256-RSA2048 ` +
    `mchid="${options.mchId}",nonce_str="${nonce}",signature="${signature}",timestamp="${timestampSec}",serial_no="${options.mchSerialNo}"`
  );
}

export async function verifyWechatSignatureHeaders(
  headers: Headers,
  rawBodyBytes: Uint8Array,
  enforceReplayWindow: boolean,
  options: WechatSignatureVerifierOptions,
): Promise<void> {
  // HTTP header field-values may carry optional whitespace (OWS). Trim once and use the trimmed
  // values for every check and for the signed message; raw body bytes remain untouched.
  const signature = headers.get("wechatpay-signature")?.trim();
  const timestamp = headers.get("wechatpay-timestamp")?.trim();
  const nonce = headers.get("wechatpay-nonce")?.trim();
  const serial = headers.get("wechatpay-serial")?.trim();

  if (!signature || !timestamp || !nonce) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: WECHAT_PROVIDER_NAME,
      message: "Missing Wechatpay-Signature, Wechatpay-Timestamp, or Wechatpay-Nonce header.",
    });
  }

  // WeChat Pay periodically sends deliberate invalid probe signatures prefixed with WECHATPAY/SIGNTEST/
  if (signature.startsWith("WECHATPAY/SIGNTEST/")) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: WECHAT_PROVIDER_NAME,
      message: "Rejected WeChat Pay SIGNTEST signature probe.",
    });
  }

  const parsedTs = /^\d+$/.test(timestamp) ? Number.parseInt(timestamp, 10) : Number.NaN;
  if (!Number.isSafeInteger(parsedTs) || parsedTs <= 0) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: WECHAT_PROVIDER_NAME,
      message: "Malformed Wechatpay-Timestamp header.",
    });
  }

  if (enforceReplayWindow && options.webhookToleranceSeconds > 0) {
    const nowSeconds = Math.floor(options.nowFn() / 1000);
    if (Math.abs(nowSeconds - parsedTs) > options.webhookToleranceSeconds) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: WECHAT_PROVIDER_NAME,
        message: `WeChat Pay timestamp (${parsedTs}) is outside the ${options.webhookToleranceSeconds}s replay tolerance window.`,
      });
    }
  }

  const pubKey = resolveWechatVerificationPublicKey(serial, options);
  const signedBytes = concatBytes(
    utf8ToBytes(`${timestamp}\n${nonce}\n`),
    rawBodyBytes,
    utf8ToBytes("\n"),
  );

  const valid = options.cryptoStore
    ? await options.cryptoStore.rsaVerifySha256(
        pubKey,
        signedBytes,
        signature,
        WECHAT_PROVIDER_NAME,
      )
    : await rsaVerifySha256(pubKey, signedBytes, signature, WECHAT_PROVIDER_NAME);
  if (!valid) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay RSA-SHA256 signature verification failed.",
    });
  }
}
