import {
  extractRawWebhook,
  type NormalizedWebhookEvent,
  PaymentError,
  type WebhookEventType,
  type WebhookInput,
} from "@paykeel/core";
import {
  aes256GcmDecrypt,
  asNumber,
  asString,
  bytesToUtf8,
  isRecord,
  type JsonRecord,
  toIsoTimestamp,
} from "@paykeel/core/internal";
import {
  decodeWechatAttachMetadata,
  verifyWechatSignatureHeaders,
  WECHAT_PROVIDER_NAME,
  type WechatSignatureVerifierOptions,
} from "./helpers.js";

export interface VerifyWechatWebhookContext extends WechatSignatureVerifierOptions {
  appId: string;
  mchId: string;
  apiV3Key: string;
  maxWebhookBodyBytes?: number;
}

export async function verifyAndParseWechatWebhook(
  input: WebhookInput,
  ctx: VerifyWechatWebhookContext,
): Promise<NormalizedWebhookEvent> {
  const { headers, rawBytes, rawText } = await extractRawWebhook(input, {
    provider: WECHAT_PROVIDER_NAME,
    maxBodyBytes: ctx.maxWebhookBodyBytes,
  });

  // Step 1: Cryptographically verify RSA-SHA256 signature on unmodified raw wire bytes FIRST.
  await verifyWechatSignatureHeaders(headers, rawBytes, true, ctx);

  // Step 2: Parse outer envelope and decrypt AEAD_AES_256_GCM resource ciphertext.
  let envelope: JsonRecord;
  try {
    const parsed = JSON.parse(rawText);
    if (!isRecord(parsed)) {
      throw new Error("Expected JSON object");
    }
    envelope = parsed;
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay webhook body is not valid JSON.",
      cause,
    });
  }

  const eventId = asString(envelope.id);
  const eventType = asString(envelope.event_type);
  const resource = isRecord(envelope.resource) ? envelope.resource : undefined;

  if (!eventId || !eventType || !resource) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay webhook envelope is missing id, event_type, or resource.",
      raw: envelope,
    });
  }

  const algorithm = asString(resource.algorithm);
  const ciphertext = asString(resource.ciphertext);
  const nonce = asString(resource.nonce);
  const associatedData =
    typeof resource.associated_data === "string" ? resource.associated_data : undefined;

  if (algorithm !== "AEAD_AES_256_GCM" || !ciphertext || !nonce) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: `Unsupported or incomplete WeChat Pay encryption resource (algorithm="${algorithm ?? ""}").`,
      raw: envelope,
    });
  }

  const decryptInput = {
    key: ctx.apiV3Key,
    nonce,
    ciphertextBase64: ciphertext,
    associatedData,
    provider: WECHAT_PROVIDER_NAME,
  };
  const plainBytes = ctx.cryptoStore
    ? await ctx.cryptoStore.aes256GcmDecrypt(decryptInput)
    : await aes256GcmDecrypt(decryptInput);

  let decrypted: JsonRecord;
  try {
    const json = JSON.parse(bytesToUtf8(plainBytes));
    if (!isRecord(json)) {
      throw new Error("Expected JSON object");
    }
    decrypted = json;
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "Decrypted WeChat Pay webhook resource is not valid JSON.",
      cause,
    });
  }

  // Step 3: Strictly verify merchant tenant ownership (`mchid` required on every notification).
  const resourceMchId = asString(decrypted.mchid);
  if (!resourceMchId || resourceMchId !== ctx.mchId) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay webhook mchid is missing or does not match configured merchant.",
    });
  }

  const resourceAppId = asString(decrypted.appid);
  if (resourceAppId && resourceAppId !== ctx.appId) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay webhook appid does not match configured application.",
    });
  }

  if (eventType === "TRANSACTION.SUCCESS") {
    if (asString(resource.original_type) !== "transaction") {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message: `WeChat Pay TRANSACTION.SUCCESS webhook has unexpected resource.original_type "${asString(resource.original_type) ?? ""}".`,
        raw: envelope,
      });
    }
    if (!resourceAppId || resourceAppId !== ctx.appId) {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message: "WeChat Pay payment webhook appid is missing or does not match configured app.",
      });
    }
    const tradeState = asString(decrypted.trade_state);
    if (tradeState !== "SUCCESS") {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message: `WeChat Pay TRANSACTION.SUCCESS payload has unexpected trade_state "${tradeState ?? ""}".`,
        raw: { envelope, decrypted },
      });
    }

    const amountObj = isRecord(decrypted.amount) ? decrypted.amount : {};
    const payerObj = isRecord(decrypted.payer) ? decrypted.payer : {};
    const total = asNumber(amountObj.total);
    return {
      eventId,
      provider: WECHAT_PROVIDER_NAME,
      type: "payment.succeeded",
      occurredAt:
        toIsoTimestamp(
          asString(decrypted.success_time) ?? asString(envelope.create_time),
          ctx.nowFn(),
        ) ?? new Date(ctx.nowFn()).toISOString(),
      orderId: asString(decrypted.out_trade_no),
      providerOrderId: asString(decrypted.transaction_id),
      customerId: asString(payerObj.openid),
      amount: total,
      currency:
        total !== undefined ? (asString(amountObj.currency) ?? "CNY").toUpperCase() : undefined,
      metadata: decodeWechatAttachMetadata(asString(decrypted.attach)),
      raw: { envelope, decrypted },
    };
  }

  if (
    eventType === "REFUND.SUCCESS" ||
    eventType === "REFUND.ABNORMAL" ||
    eventType === "REFUND.CLOSED"
  ) {
    if (asString(resource.original_type) !== "refund") {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message: `WeChat Pay ${eventType} webhook has unexpected resource.original_type "${asString(resource.original_type) ?? ""}".`,
        raw: envelope,
      });
    }
    const refundStatus = asString(decrypted.refund_status);
    const expectedRefundStatus =
      eventType === "REFUND.SUCCESS"
        ? "SUCCESS"
        : eventType === "REFUND.ABNORMAL"
          ? "ABNORMAL"
          : "CLOSED";
    if (refundStatus !== expectedRefundStatus) {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message: `WeChat Pay ${eventType} payload has unexpected refund_status "${refundStatus ?? ""}" (expected "${expectedRefundStatus}").`,
        raw: { envelope, decrypted },
      });
    }

    const normalizedType: WebhookEventType =
      eventType === "REFUND.SUCCESS" ? "refund.succeeded" : "refund.failed";
    const amountObj = isRecord(decrypted.amount) ? decrypted.amount : {};
    const refundAmount = asNumber(amountObj.refund);
    return {
      eventId,
      provider: WECHAT_PROVIDER_NAME,
      type: normalizedType,
      occurredAt:
        toIsoTimestamp(
          asString(decrypted.success_time) ?? asString(envelope.create_time),
          ctx.nowFn(),
        ) ?? new Date(ctx.nowFn()).toISOString(),
      orderId: asString(decrypted.out_trade_no),
      providerOrderId: asString(decrypted.transaction_id),
      refundId: asString(decrypted.out_refund_no),
      providerRefundId: asString(decrypted.refund_id),
      amount: refundAmount,
      currency:
        refundAmount !== undefined
          ? (asString(amountObj.currency) ?? "CNY").toUpperCase()
          : undefined,
      metadata: {},
      raw: { envelope, decrypted },
    };
  }

  throw new PaymentError({
    code: "unsupported",
    provider: WECHAT_PROVIDER_NAME,
    message: `Unhandled WeChat Pay webhook event_type "${eventType}".`,
    raw: { envelope, decrypted },
  });
}
