import {
  assertCapability,
  assertCheckoutModeSupported,
  assertMinorUnitAmount,
  type CancelSubscriptionInput,
  type CheckoutSession,
  type CloseOrderInput,
  type CloseOrderResult,
  type CreateCheckoutInput,
  type CreatePortalSessionInput,
  edgeFetchRaw,
  type FetchLike,
  freezeCapabilities,
  type GetOrderInput,
  type GetRefundInput,
  type GetSubscriptionInput,
  mapHttpStatusToErrorCode,
  type NormalizedWebhookEvent,
  normalizeCurrency,
  PaymentError,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type RefundInput,
  type RefundResult,
  type Subscription,
  type WebhookInput,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  formatRfc3339CstTimestamp,
  isRecord,
  type JsonRecord,
  rsaSignSha256,
  toIsoTimestamp,
  utf8ToBytes,
} from "@paykeel/core/internal";
import {
  buildWechatAuthHeader,
  decodeWechatAttachMetadata,
  encodeWechatAttachMetadata,
  mapWechatErrorCode,
  mapWechatRefundStatus,
  mapWechatTradeState,
  verifyWechatSignatureHeaders,
  WECHAT_PROVIDER_NAME,
} from "./helpers.js";
import { verifyAndParseWechatWebhook } from "./webhook.js";

const DEFAULT_API_BASE = "https://api.mch.weixin.qq.com";
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;

export const WECHATPAY_CAPABILITIES = freezeCapabilities({
  checkoutModes: ["qrcode", "jsapi", "h5"],
  oneTimePayment: true,
  subscription: false,
  customerPortal: false,
  refund: true,
  closeOrder: true,
  webhookVerify: "rsa-sha256+aes-256-gcm",
});

export interface WechatPayProviderConfig {
  /** WeChat Official Account / Mini Program / Mobile AppID (`wx...`). */
  appId: string;
  /** WeChat Pay 10-digit Merchant ID (`mchid`). */
  mchId: string;
  /** Merchant API certificate serial number (`serial_no` in `WECHATPAY2-SHA256-RSA2048`). */
  mchSerialNo: string;
  /** Merchant API RSA-2048 private key (PKCS#8 or PKCS#1, PEM or bare Base64). */
  privateKey: string;
  /** 32-byte ASCII APIv3 secret key used to decrypt `AEAD_AES_256_GCM` webhook payloads. */
  apiV3Key: string;
  /**
   * WeChat Pay Public Key (`PUB_KEY_ID_...` mode) or platform certificate (`-----BEGIN CERTIFICATE-----`
   * / `-----BEGIN PUBLIC KEY-----` / bare Base64).
   */
  wechatpayPublicKey: string;
  /**
   * WeChat Pay Public Key ID (`PUB_KEY_ID_...`) or platform certificate serial number.
   * When set, incoming `Wechatpay-Serial` headers on responses and webhooks MUST match this ID
   * or an entry in `additionalPublicKeys`.
   */
  wechatpayPublicKeyId?: string;
  /**
   * Optional map of `{ [serialOrPublicKeyId]: publicKeyOrCertPem }` for smooth gray-rollout
   * rotation between legacy platform certificates and WeChat Pay Public Keys.
   */
  additionalPublicKeys?: Record<string, string>;
  /** Default asynchronous notification URL used when `notifyUrl` is omitted on checkout/refund. */
  defaultNotifyUrl?: string;
  /**
   * When true, strictly requires every 2xx synchronous APIv3 response to carry
   * valid `Wechatpay-*` signature headers. Defaults to `false` (verifies whenever present).
   */
  requireResponseSignature?: boolean;
  /** Maximum allowed clock skew in seconds for webhook timestamp replay protection. Defaults to `300`. */
  webhookToleranceSeconds?: number;
  /** Custom API base URL override (defaults to `https://api.mch.weixin.qq.com`). */
  baseUrl?: string;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds. */
  now?: () => number;
  /** Optional nonce generator for deterministic signature testing. */
  nonce?: () => string;
}

export function createWechatPayProvider(config: WechatPayProviderConfig): PaymentProvider {
  if (!config.appId?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay appId is required.",
    });
  }
  if (!config.mchId?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay mchId is required.",
    });
  }
  if (!config.mchSerialNo?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay mchSerialNo is required.",
    });
  }
  if (!config.privateKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay privateKey is required.",
    });
  }
  if (!config.wechatpayPublicKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: "WeChat Pay wechatpayPublicKey is required.",
    });
  }
  const apiV3Key = config.apiV3Key ?? "";
  if (utf8ToBytes(apiV3Key).length !== 32) {
    throw new PaymentError({
      code: "validation",
      provider: WECHAT_PROVIDER_NAME,
      message: `WeChat Pay apiV3Key must be exactly 32 bytes (received ${utf8ToBytes(apiV3Key).length} bytes).`,
    });
  }

  const appId = config.appId.trim();
  const mchId = config.mchId.trim();
  const mchSerialNo = config.mchSerialNo.trim();
  const privateKey = config.privateKey.trim();
  const primaryPublicKey = config.wechatpayPublicKey.trim();
  const primaryPublicKeyId = config.wechatpayPublicKeyId?.trim();
  // Store rotated keys in a Map to eliminate prototype-chain lookup vulnerabilities.
  const additionalKeys = new Map<string, string>();
  if (config.additionalPublicKeys) {
    for (const [k, v] of Object.entries(config.additionalPublicKeys)) {
      if (k.trim() && typeof v === "string" && v.trim()) {
        additionalKeys.set(k.trim(), v.trim());
      }
    }
  }

  const requireResponseSignature = Boolean(config.requireResponseSignature);
  const webhookToleranceSeconds =
    config.webhookToleranceSeconds ?? DEFAULT_WEBHOOK_TOLERANCE_SECONDS;
  const baseUrl = (config.baseUrl ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());
  const nonceFn = config.nonce ?? (() => globalThis.crypto.randomUUID().replace(/-/g, ""));

  const verifierOptions = {
    primaryPublicKey,
    primaryPublicKeyId,
    additionalKeys,
    webhookToleranceSeconds,
    nowFn,
  };

  async function requestWechat(options: {
    method: "GET" | "POST";
    path: string;
    operation: "read" | "write";
    body?: Record<string, unknown>;
  }): Promise<JsonRecord> {
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : "";
    const authorization = await buildWechatAuthHeader({
      method: options.method,
      pathWithQuery: options.path,
      bodyText,
      mchId,
      mchSerialNo,
      privateKey,
      nowFn,
      nonceFn,
    });

    const headers: Record<string, string> = {
      Authorization: authorization,
      Accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const response = await edgeFetchRaw({
      url: `${baseUrl}${options.path}`,
      method: options.method,
      headers,
      body: options.body !== undefined ? bodyText : undefined,
      operation: options.operation,
      timeoutMs,
      provider: WECHAT_PROVIDER_NAME,
      fetch: fetchImpl,
    });

    const hasSigHeader = response.headers.has("wechatpay-signature");
    if (hasSigHeader) {
      await verifyWechatSignatureHeaders(
        response.headers,
        response.rawBytes,
        false,
        verifierOptions,
      );
    } else if (response.ok && requireResponseSignature) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: WECHAT_PROVIDER_NAME,
        statusCode: response.status,
        message: "Missing Wechatpay-Signature header on WeChat Pay APIv3 response.",
      });
    }

    if (response.status === 204 || response.rawText.trim().length === 0) {
      if (!response.ok) {
        throw new PaymentError({
          code: mapHttpStatusToErrorCode(response.status),
          provider: WECHAT_PROVIDER_NAME,
          statusCode: response.status,
          message: `WeChat Pay APIv3 error (HTTP ${response.status}).`,
        });
      }
      return {};
    }

    let parsed: JsonRecord;
    try {
      const json = JSON.parse(response.rawText);
      parsed = isRecord(json) ? json : { value: json };
    } catch {
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: WECHAT_PROVIDER_NAME,
        statusCode: response.status,
        message: `WeChat Pay APIv3 returned a non-JSON response (HTTP ${response.status}).`,
        raw: response.rawText,
      });
    }

    if (!response.ok) {
      const providerCode = asString(parsed.code);
      throw new PaymentError({
        code: mapWechatErrorCode(response.status, providerCode),
        provider: WECHAT_PROVIDER_NAME,
        statusCode: response.status,
        providerCode,
        message: asString(parsed.message) ?? `WeChat Pay APIv3 error (HTTP ${response.status}).`,
        raw: parsed,
      });
    }

    return parsed;
  }

  async function queryOrderInternal(input: GetOrderInput): Promise<PaymentOrder> {
    const transactionId = input.providerOrderId?.trim();
    const outTradeNo = input.orderId?.trim();
    if (!transactionId && !outTradeNo) {
      throw new PaymentError({
        code: "validation",
        provider: WECHAT_PROVIDER_NAME,
        message:
          "Either orderId (out_trade_no) or providerOrderId (transaction_id) is required for WeChat Pay getOrder().",
      });
    }

    const path = transactionId
      ? `/v3/pay/transactions/id/${encodeURIComponent(transactionId)}?mchid=${encodeURIComponent(mchId)}`
      : `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo!)}?mchid=${encodeURIComponent(mchId)}`;

    const data = await requestWechat({
      method: "GET",
      path,
      operation: "read",
    });

    const status = mapWechatTradeState(asString(data.trade_state));
    const amountObj = isRecord(data.amount) ? data.amount : {};
    const payerObj = isRecord(data.payer) ? data.payer : {};
    const total = asNumber(amountObj.total) ?? 0;
    const successTime = asString(data.success_time);

    return {
      provider: WECHAT_PROVIDER_NAME,
      orderId: asString(data.out_trade_no) ?? outTradeNo ?? "",
      providerOrderId: asString(data.transaction_id) ?? transactionId ?? "",
      status,
      money: {
        amount: total,
        currency: asString(amountObj.currency)?.toUpperCase() ?? "CNY",
      },
      // WeChat transaction query does not include cumulative refunded totals; use getRefund().
      refundedAmount: undefined,
      paidAt: successTime ? toIsoTimestamp(successTime) : undefined,
      customerId: asString(payerObj.openid),
      metadata: decodeWechatAttachMetadata(asString(data.attach)),
      raw: data,
    };
  }

  return {
    name: WECHAT_PROVIDER_NAME,
    capabilities: WECHATPAY_CAPABILITIES,

    async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
      const mode = input.mode ?? "qrcode";
      assertCheckoutModeSupported(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES, mode);

      const paymentType = input.paymentType ?? "one_time";
      if (paymentType === "subscription") {
        assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.subscription, "subscription");
      } else {
        assertCapability(
          WECHAT_PROVIDER_NAME,
          WECHATPAY_CAPABILITIES.oneTimePayment,
          "oneTimePayment",
        );
      }

      if (!input.money) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "money { amount, currency } is required to create a WeChat Pay checkout.",
        });
      }

      const amount = assertMinorUnitAmount(input.money.amount, { provider: WECHAT_PROVIDER_NAME });
      const currency = normalizeCurrency(input.money.currency, WECHAT_PROVIDER_NAME);
      if (currency !== "CNY") {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: `WeChat Pay domestic APIv3 expects currency "CNY" (received "${currency}").`,
        });
      }

      if (!input.orderId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "orderId is required to create a WeChat Pay checkout.",
        });
      }
      if (!input.subject?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "subject is required to create a WeChat Pay checkout.",
        });
      }

      const notifyUrl = input.notifyUrl?.trim() || config.defaultNotifyUrl?.trim();
      if (!notifyUrl) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message:
            "notifyUrl (or config.defaultNotifyUrl) is required for WeChat Pay APIv3 transactions.",
        });
      }

      const orderId = input.orderId.trim();
      const description = input.subject.trim();
      const attach = encodeWechatAttachMetadata(input.metadata);
      let timeExpireRfc3339: string | undefined;
      let expiresAtIso: string | undefined;
      if (input.expiresAt) {
        const expDate =
          input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
        if (Number.isNaN(expDate.getTime())) {
          throw new PaymentError({
            code: "validation",
            provider: WECHAT_PROVIDER_NAME,
            message: "Invalid expiresAt timestamp.",
          });
        }
        // WeChat Pay APIv3 requires RFC 3339 WITHOUT fractional seconds (e.g. +08:00).
        timeExpireRfc3339 = formatRfc3339CstTimestamp(expDate, WECHAT_PROVIDER_NAME);
        expiresAtIso = expDate.toISOString();
      }

      const baseBody: Record<string, unknown> = {
        appid: appId,
        mchid: mchId,
        description,
        out_trade_no: orderId,
        ...(timeExpireRfc3339 ? { time_expire: timeExpireRfc3339 } : {}),
        ...(attach ? { attach } : {}),
        notify_url: notifyUrl,
        amount: {
          total: amount,
          currency: "CNY",
        },
      };

      if (mode === "qrcode") {
        const data = await requestWechat({
          method: "POST",
          path: "/v3/pay/transactions/native",
          operation: "write",
          body: baseBody,
        });

        const codeUrl = asString(data.code_url);
        if (!codeUrl) {
          throw new PaymentError({
            code: "provider_error",
            provider: WECHAT_PROVIDER_NAME,
            message: "WeChat Pay Native response did not include code_url.",
            raw: data,
          });
        }

        // WeChat does not assign `transaction_id` until payment settlement;
        // leave `providerOrderId` undefined and query pending orders by `orderId`.
        return {
          provider: WECHAT_PROVIDER_NAME,
          orderId,
          mode: "qrcode",
          qrCodeUrl: codeUrl,
          expiresAt: expiresAtIso,
          raw: data,
        };
      }

      if (mode === "jsapi") {
        const openid = input.payerOpenId?.trim();
        if (!openid) {
          throw new PaymentError({
            code: "validation",
            provider: WECHAT_PROVIDER_NAME,
            message: "payerOpenId is required for WeChat Pay JSAPI / Mini Program checkout.",
          });
        }

        const data = await requestWechat({
          method: "POST",
          path: "/v3/pay/transactions/jsapi",
          operation: "write",
          body: {
            ...baseBody,
            payer: { openid },
          },
        });

        const prepayId = asString(data.prepay_id);
        if (!prepayId) {
          throw new PaymentError({
            code: "provider_error",
            provider: WECHAT_PROVIDER_NAME,
            message: "WeChat Pay JSAPI response did not include prepay_id.",
            raw: data,
          });
        }

        const timeStamp = String(Math.floor(nowFn() / 1000));
        const nonceStr = nonceFn();
        const pkg = `prepay_id=${prepayId}`;
        const paySignMessage = `${appId}\n${timeStamp}\n${nonceStr}\n${pkg}\n`;
        const paySign = await rsaSignSha256(privateKey, paySignMessage, WECHAT_PROVIDER_NAME);

        // `prepay_id` is NOT a `transaction_id` and cannot be passed to `/transactions/id/{id}`;
        // expose it inside `clientParams.package` and `raw`, while keeping `providerOrderId` undefined.
        return {
          provider: WECHAT_PROVIDER_NAME,
          orderId,
          mode: "jsapi",
          clientParams: {
            appId,
            timeStamp,
            nonceStr,
            package: pkg,
            signType: "RSA",
            paySign,
          },
          expiresAt: expiresAtIso,
          raw: data,
        };
      }

      // mode === "h5"
      const clientIp = input.clientIp?.trim();
      if (!clientIp) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "clientIp is required for WeChat Pay H5 checkout (scene_info.payer_client_ip).",
        });
      }

      const data = await requestWechat({
        method: "POST",
        path: "/v3/pay/transactions/h5",
        operation: "write",
        body: {
          ...baseBody,
          scene_info: {
            payer_client_ip: clientIp,
            h5_info: {
              type: "Wap",
            },
          },
        },
      });

      const h5Url = asString(data.h5_url);
      if (!h5Url) {
        throw new PaymentError({
          code: "provider_error",
          provider: WECHAT_PROVIDER_NAME,
          message: "WeChat Pay H5 response did not include h5_url.",
          raw: data,
        });
      }

      const trimmedSuccessUrl = input.successUrl?.trim();
      const checkoutUrl = trimmedSuccessUrl
        ? `${h5Url}${h5Url.includes("?") ? "&" : "?"}redirect_url=${encodeURIComponent(trimmedSuccessUrl)}`
        : h5Url;

      return {
        provider: WECHAT_PROVIDER_NAME,
        orderId,
        mode: "h5",
        checkoutUrl,
        expiresAt: expiresAtIso,
        raw: data,
      };
    },

    async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
      return queryOrderInternal(input);
    },

    async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
      assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.closeOrder, "closeOrder");
      const outTradeNo = input.orderId?.trim();
      if (!outTradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "orderId (out_trade_no) is required for WeChat Pay closeOrder().",
        });
      }

      const data = await requestWechat({
        method: "POST",
        path: `/v3/pay/transactions/out-trade-no/${encodeURIComponent(outTradeNo)}/close`,
        operation: "write",
        body: { mchid: mchId },
      });

      return {
        provider: WECHAT_PROVIDER_NAME,
        orderId: outTradeNo,
        providerOrderId: input.providerOrderId,
        closed: true,
        raw: data,
      };
    },

    async refund(input: RefundInput): Promise<RefundResult> {
      assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.refund, "refund");
      if (!input.refundId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "refundId (out_refund_no) is required for idempotent WeChat Pay refunds.",
        });
      }

      const refundAmount = assertMinorUnitAmount(input.money.amount, {
        provider: WECHAT_PROVIDER_NAME,
      });
      const currency = normalizeCurrency(input.money.currency, WECHAT_PROVIDER_NAME);
      if (currency !== "CNY") {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: `WeChat Pay refund expects currency "CNY" (received "${currency}").`,
        });
      }

      const transactionId = input.providerOrderId?.trim();
      const outTradeNo = input.orderId?.trim();
      if (!transactionId && !outTradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message:
            "Either orderId (out_trade_no) or providerOrderId (transaction_id) is required for WeChat Pay refund().",
        });
      }

      let totalAmount: number;
      if (input.totalOrderAmount !== undefined) {
        totalAmount = assertMinorUnitAmount(input.totalOrderAmount, {
          fieldName: "totalOrderAmount",
          provider: WECHAT_PROVIDER_NAME,
        });
      } else {
        const existingOrder = await queryOrderInternal({
          orderId: outTradeNo,
          providerOrderId: transactionId,
        });
        totalAmount = assertMinorUnitAmount(existingOrder.money.amount, {
          fieldName: "order.money.amount",
          provider: WECHAT_PROVIDER_NAME,
        });
      }

      if (refundAmount > totalAmount) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: `Refund amount (${refundAmount}) cannot exceed total order amount (${totalAmount}).`,
        });
      }

      const refundId = input.refundId.trim();
      const notifyUrl = input.notifyUrl?.trim() || config.defaultNotifyUrl?.trim();

      const data = await requestWechat({
        method: "POST",
        path: "/v3/refund/domestic/refunds",
        operation: "write",
        body: {
          // WeChat Pay APIv3 requires transaction_id OR out_trade_no (mutually exclusive).
          ...(transactionId ? { transaction_id: transactionId } : { out_trade_no: outTradeNo }),
          out_refund_no: refundId,
          ...(input.reason ? { reason: input.reason } : {}),
          ...(notifyUrl ? { notify_url: notifyUrl } : {}),
          amount: {
            refund: refundAmount,
            total: totalAmount,
            currency: "CNY",
          },
        },
      });

      const amountObj = isRecord(data.amount) ? data.amount : {};
      return {
        provider: WECHAT_PROVIDER_NAME,
        refundId: asString(data.out_refund_no) ?? refundId,
        providerRefundId: asString(data.refund_id) ?? "",
        orderId: asString(data.out_trade_no) ?? outTradeNo,
        providerOrderId: asString(data.transaction_id) ?? transactionId,
        status: mapWechatRefundStatus(asString(data.status)),
        money: {
          amount: asNumber(amountObj.refund) ?? refundAmount,
          currency: asString(amountObj.currency)?.toUpperCase() ?? "CNY",
        },
        raw: data,
      };
    },

    async getRefund(input: GetRefundInput): Promise<RefundResult> {
      assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.refund, "refund");
      const outRefundNo = input.refundId?.trim();
      if (!outRefundNo) {
        throw new PaymentError({
          code: "validation",
          provider: WECHAT_PROVIDER_NAME,
          message: "refundId (out_refund_no) is required for WeChat Pay getRefund().",
        });
      }

      const data = await requestWechat({
        method: "GET",
        path: `/v3/refund/domestic/refunds/${encodeURIComponent(outRefundNo)}`,
        operation: "read",
      });

      const amountObj = isRecord(data.amount) ? data.amount : {};
      return {
        provider: WECHAT_PROVIDER_NAME,
        refundId: asString(data.out_refund_no) ?? outRefundNo,
        providerRefundId: asString(data.refund_id) ?? "",
        orderId: asString(data.out_trade_no) ?? input.orderId,
        providerOrderId: asString(data.transaction_id) ?? input.providerOrderId,
        status: mapWechatRefundStatus(asString(data.status)),
        money: {
          amount: asNumber(amountObj.refund) ?? 0,
          currency: asString(amountObj.currency)?.toUpperCase() ?? "CNY",
        },
        raw: data,
      };
    },

    async getSubscription(_input: GetSubscriptionInput): Promise<Subscription> {
      assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.subscription, "subscription");
      throw new PaymentError({
        code: "unsupported",
        provider: WECHAT_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async cancelSubscription(_input: CancelSubscriptionInput): Promise<Subscription> {
      assertCapability(WECHAT_PROVIDER_NAME, WECHATPAY_CAPABILITIES.subscription, "subscription");
      throw new PaymentError({
        code: "unsupported",
        provider: WECHAT_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async createPortalSession(_input: CreatePortalSessionInput): Promise<PortalSession> {
      assertCapability(
        WECHAT_PROVIDER_NAME,
        WECHATPAY_CAPABILITIES.customerPortal,
        "customerPortal",
      );
      throw new PaymentError({
        code: "unsupported",
        provider: WECHAT_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
      return verifyAndParseWechatWebhook(input, {
        ...verifierOptions,
        appId,
        mchId,
        apiV3Key,
      });
    },
  };
}
