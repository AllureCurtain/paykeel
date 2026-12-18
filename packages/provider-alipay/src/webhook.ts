import {
  extractRawWebhook,
  type NormalizedWebhookEvent,
  PaymentError,
  type WebhookInput,
} from "@paykeel/core";
import { rsaVerifySha256 } from "@paykeel/core/internal";
import {
  ALIPAY_PROVIDER_NAME,
  buildAlipayNotifySignContent,
  decodePassbackParams,
  mapAlipayWebhookType,
  toIsoFromAlipayTime,
  yuanToFen,
} from "./helpers.js";

export interface VerifyAlipayWebhookContext {
  appId: string;
  sellerId?: string;
  alipayPublicKey: string;
  nowFn: () => number;
}

export async function verifyAndParseAlipayWebhook(
  input: WebhookInput,
  ctx: VerifyAlipayWebhookContext,
): Promise<NormalizedWebhookEvent> {
  const { rawText } = await extractRawWebhook(input, ALIPAY_PROVIDER_NAME);
  const params = new URLSearchParams(rawText);

  const sign = params.get("sign");
  if (!sign) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Missing sign parameter in Alipay async notification.",
    });
  }

  const signType = params.get("sign_type") ?? "RSA2";
  if (signType !== "RSA2") {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Unsupported Alipay sign_type "${signType}". Only RSA2 (SHA256withRSA) is permitted.`,
    });
  }

  const signContent = buildAlipayNotifySignContent(params);
  const verified = await rsaVerifySha256(
    ctx.alipayPublicKey,
    signContent,
    sign,
    ALIPAY_PROVIDER_NAME,
  );
  if (!verified) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay RSA2 webhook signature verification failed.",
    });
  }

  // Strictly require app_id on every verified notification to prevent cross-tenant replay.
  const notifyAppId = params.get("app_id")?.trim();
  if (!notifyAppId || notifyAppId !== ctx.appId) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay webhook app_id is missing or does not match configured application.",
    });
  }

  if (ctx.sellerId) {
    const notifySellerId = params.get("seller_id")?.trim();
    if (!notifySellerId || notifySellerId !== ctx.sellerId) {
      throw new PaymentError({
        code: "validation",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Alipay webhook seller_id is missing or does not match configured merchant.",
      });
    }
  }

  const tradeStatus = params.get("trade_status") ?? undefined;
  const gmtRefund = params.get("gmt_refund") ?? undefined;
  const outBizNo = params.get("out_biz_no") ?? undefined;
  // Prefer `send_back_fee` (actual single-refund disbursement) over `refund_fee`
  // (which Alipay defines as cumulative refunded total on the trade).
  const sendBackFeeRaw = params.get("send_back_fee") ?? undefined;
  const refundFeeRaw = params.get("refund_fee") ?? undefined;
  const sendBackFeeFen = sendBackFeeRaw ? yuanToFen(sendBackFeeRaw) : 0;
  const refundFeeFen = refundFeeRaw ? yuanToFen(refundFeeRaw) : 0;
  const isRefundNotification = Boolean(
    gmtRefund || (outBizNo && (sendBackFeeFen > 0 || refundFeeFen > 0)),
  );

  const eventType = mapAlipayWebhookType(tradeStatus, isRefundNotification);
  if (!eventType) {
    throw new PaymentError({
      code: "unsupported",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Unhandled Alipay trade_status "${tradeStatus ?? ""}".`,
    });
  }

  const outTradeNo = params.get("out_trade_no") ?? undefined;
  const tradeNo = params.get("trade_no") ?? undefined;
  const notifyId =
    params.get("notify_id")?.trim() ||
    `${tradeNo ?? outTradeNo ?? "alipay"}:${isRefundNotification ? `refund:${outBizNo ?? (sendBackFeeFen > 0 ? sendBackFeeFen : refundFeeFen)}` : tradeStatus}`;
  const rawRecord: Record<string, string> = {};
  for (const [k, v] of params.entries()) {
    rawRecord[k] = v;
  }

  const totalAmount = params.get("total_amount") ?? undefined;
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
      (isRefundNotification ? gmtRefund : params.get("gmt_payment")) ??
        params.get("notify_time") ??
        undefined,
      ctx.nowFn(),
    ),
    orderId: outTradeNo,
    providerOrderId: tradeNo,
    refundId: isRefundNotification ? outBizNo : undefined,
    providerRefundId:
      isRefundNotification && tradeNo && outBizNo ? `${tradeNo}:${outBizNo}` : undefined,
    customerId: params.get("buyer_open_id") ?? params.get("buyer_id") ?? undefined,
    amount: settledAmount,
    currency: settledAmount !== undefined ? "CNY" : undefined,
    metadata: decodePassbackParams(params.get("passback_params")),
    raw: rawRecord,
  };
}
