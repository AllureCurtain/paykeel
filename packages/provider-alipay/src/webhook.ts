import {
  extractRawWebhook,
  type NormalizedWebhookEvent,
  PaymentError,
  type WebhookInput,
} from "@paykeel/core";
import { type CryptoKeyStore, rsaVerifySha256 } from "@paykeel/core/internal";
import {
  ALIPAY_PROVIDER_NAME,
  buildAlipayNotifySignContent,
  decodePassbackParams,
  mapAlipayWebhookType,
  parseAlipayCstTime,
  toIsoFromAlipayTime,
  yuanToFen,
} from "./helpers.js";

export interface VerifyAlipayWebhookContext {
  appId: string;
  sellerId?: string;
  alipayPublicKeys: readonly string[];
  maxWebhookBodyBytes?: number;
  nowFn: () => number;
  /** Optional replay tolerance in seconds for `notify_time` (default 0 = disabled). */
  webhookToleranceSeconds?: number;
  /** When true, emit `payment.succeeded` for `TRADE_FINISHED` notifications (default `false`). */
  acceptTradeFinished?: boolean;
  /** Optional per-provider-instance lazy key cache. */
  cryptoStore?: CryptoKeyStore;
}

export async function verifyAndParseAlipayWebhook(
  input: WebhookInput,
  ctx: VerifyAlipayWebhookContext,
): Promise<NormalizedWebhookEvent> {
  const { rawText } = await extractRawWebhook(input, {
    provider: ALIPAY_PROVIDER_NAME,
    maxBodyBytes: ctx.maxWebhookBodyBytes,
  });
  const params = new URLSearchParams(rawText);
  const param = (key: string): string | undefined => {
    const value = params.get(key)?.trim();
    return value && value.length > 0 ? value : undefined;
  };

  const sign = params.get("sign");
  if (!sign) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Missing sign parameter in Alipay async notification.",
    });
  }

  const signType = param("sign_type") ?? "RSA2";
  if (signType !== "RSA2") {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Unsupported Alipay sign_type "${signType}". Only RSA2 (SHA256withRSA) is permitted.`,
    });
  }

  const signContent = buildAlipayNotifySignContent(params);
  let verified = false;
  for (const candidateKey of ctx.alipayPublicKeys) {
    const matched = ctx.cryptoStore
      ? await ctx.cryptoStore.rsaVerifySha256(candidateKey, signContent, sign, ALIPAY_PROVIDER_NAME)
      : await rsaVerifySha256(candidateKey, signContent, sign, ALIPAY_PROVIDER_NAME);
    if (matched) {
      verified = true;
      break;
    }
  }
  if (!verified) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay RSA2 webhook signature verification failed.",
    });
  }

  // Strictly require app_id on every verified notification to prevent cross-tenant replay.
  const notifyAppId = param("app_id");
  if (!notifyAppId || notifyAppId !== ctx.appId) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay webhook app_id is missing or does not match configured application.",
    });
  }

  if (ctx.sellerId) {
    const notifySellerId = param("seller_id");
    if (!notifySellerId || notifySellerId !== ctx.sellerId) {
      throw new PaymentError({
        code: "validation",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Alipay webhook seller_id is missing or does not match configured merchant.",
      });
    }
  }

  // Optional replay-window check based on signed `notify_time` (UTC+8). Defaults to 0 (disabled)
  // because Alipay legitimately retries async notifications for up to 25 hours.
  const toleranceSeconds = ctx.webhookToleranceSeconds ?? 0;
  if (toleranceSeconds > 0) {
    const notifyTimeMs = parseAlipayCstTime(param("notify_time"));
    if (notifyTimeMs === undefined) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Alipay webhook notify_time is missing or malformed for replay-window validation.",
      });
    }
    if (Math.abs(ctx.nowFn() - notifyTimeMs) > toleranceSeconds * 1000) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        message: `Alipay webhook notify_time is outside the ${toleranceSeconds}s replay tolerance window.`,
      });
    }
  }

  const tradeStatus = param("trade_status");
  const gmtRefund = param("gmt_refund");
  const outBizNo = param("out_biz_no");
  // Prefer `send_back_fee` (actual single-refund disbursement) over `refund_fee`
  // (which Alipay defines as cumulative refunded total on the trade).
  const sendBackFeeRaw = param("send_back_fee");
  const refundFeeRaw = param("refund_fee");
  const sendBackFeeFen = sendBackFeeRaw ? yuanToFen(sendBackFeeRaw) : 0;
  const refundFeeFen = refundFeeRaw ? yuanToFen(refundFeeRaw) : 0;
  const isRefundNotification = Boolean(
    gmtRefund || (outBizNo && (sendBackFeeFen > 0 || refundFeeFen > 0)),
  );

  const eventType = mapAlipayWebhookType(
    tradeStatus,
    isRefundNotification,
    Boolean(ctx.acceptTradeFinished),
  );
  if (!eventType) {
    throw new PaymentError({
      code: "unsupported",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Unhandled Alipay trade_status "${tradeStatus ?? ""}".`,
    });
  }

  const outTradeNo = param("out_trade_no");
  const tradeNo = param("trade_no");
  const notifyId =
    param("notify_id") ??
    `${tradeNo ?? outTradeNo ?? "alipay"}:${isRefundNotification ? `refund:${outBizNo ?? (sendBackFeeFen > 0 ? sendBackFeeFen : refundFeeFen)}` : tradeStatus}`;
  const rawRecord: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    rawRecord[k] = v;
  }

  const totalAmount = param("total_amount");
  const settledAmount = isRefundNotification
    ? sendBackFeeFen > 0
      ? sendBackFeeFen
      : refundFeeFen > 0
        ? refundFeeFen
        : undefined
    : totalAmount
      ? yuanToFen(totalAmount)
      : undefined;

  return {
    eventId: notifyId,
    provider: ALIPAY_PROVIDER_NAME,
    type: eventType,
    occurredAt: toIsoFromAlipayTime(
      (isRefundNotification ? gmtRefund : param("gmt_payment")) ?? param("notify_time"),
      ctx.nowFn(),
    ),
    orderId: outTradeNo,
    providerOrderId: tradeNo,
    refundId: isRefundNotification ? outBizNo : undefined,
    providerRefundId:
      isRefundNotification && tradeNo && outBizNo ? `${tradeNo}:${outBizNo}` : undefined,
    customerId: param("buyer_open_id") ?? param("buyer_id"),
    amount: settledAmount,
    currency: settledAmount !== undefined ? "CNY" : undefined,
    metadata: decodePassbackParams(params.get("passback_params")),
    raw: rawRecord,
  };
}
