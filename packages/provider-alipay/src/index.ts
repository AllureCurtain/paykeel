import {
  assertCapability,
  assertCheckoutModeSupported,
  type CancelSubscriptionInput,
  type CheckoutSession,
  type CloseOrderInput,
  type CloseOrderResult,
  type CreateCheckoutInput,
  type CreatePortalSessionInput,
  type EdgeRawResponse,
  edgeFetchRaw,
  type FetchLike,
  freezeCapabilities,
  type GetOrderInput,
  type GetRefundInput,
  type GetSubscriptionInput,
  mapHttpStatusToErrorCode,
  type NormalizedWebhookEvent,
  normalizeCurrency,
  type OrderStatus,
  PaymentError,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type RefundInput,
  type RefundResult,
  type RefundStatus,
  type Subscription,
  type WebhookInput,
} from "@paykeel/core";
import {
  asString,
  concatBytes,
  isRecord,
  type JsonRecord,
  rsaSignSha256,
  rsaVerifySha256,
  utf8ToBytes,
} from "@paykeel/core/internal";
import {
  ALIPAY_PROVIDER_NAME,
  buildAlipayGatewayRequestSignContent,
  decodePassbackParams,
  encodePassbackParams,
  fenToYuan,
  formatAlipayCstTimestamp,
  mapAlipayErrorCode,
  mapAlipayTradeStatus,
  toIsoFromAlipayTime,
  yuanToFen,
} from "./helpers.js";
import { verifyAndParseAlipayWebhook } from "./webhook.js";

const PROD_GATEWAY = "https://openapi.alipay.com";
const SANDBOX_GATEWAY = "https://openapi-sandbox.dl.alipaydev.com";

export const ALIPAY_CAPABILITIES = freezeCapabilities({
  checkoutModes: ["qrcode", "redirect"],
  oneTimePayment: true,
  subscription: false,
  customerPortal: false,
  refund: true,
  closeOrder: true,
  webhookVerify: "rsa-sha256",
});

export { fenToYuan, formatAlipayCstTimestamp, yuanToFen };

export interface AlipayProviderConfig {
  /** Alipay Open Platform AppID. */
  appId: string;
  /** Application RSA2 private key (supports PKCS#8 or PKCS#1, PEM or bare Base64). */
  privateKey: string;
  /**
   * Alipay platform public key (supports SPKI PEM, PKCS#1 PEM, X.509 CERTIFICATE PEM, or bare Base64)
   * used for synchronous OpenAPI V3 response and async webhook RSA2 verification.
   */
  alipayPublicKey: string;
  /**
   * Optional Alipay merchant PID (`seller_id`, e.g. `2088...`). When set, incoming async
   * webhook notifications MUST carry a matching `seller_id`.
   */
  sellerId?: string;
  /** Use Alipay sandbox gateway when true. Defaults to `false`. */
  sandbox?: boolean;
  /** Optional custom gateway base URL override. */
  baseUrl?: string;
  /** Optional ISV `alipay-app-auth-token` header value. */
  appAuthToken?: string;
  /** Default asynchronous notification URL used when `CreateCheckoutInput.notifyUrl` is omitted. */
  defaultNotifyUrl?: string;
  /** Default redirect page product: `"page"` (desktop PC) or `"wap"` (mobile). Defaults to `"page"`. */
  redirectTarget?: "page" | "wap";
  /**
   * When true, strictly requires every 2xx synchronous OpenAPI V3 response to carry
   * a valid `alipay-signature` header. When false (default), `alipay-signature` is always
   * verified whenever present on the HTTP response.
   */
  requireResponseSignature?: boolean;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds. */
  now?: () => number;
  /** Optional nonce generator for deterministic signature testing. */
  nonce?: () => string;
}

export function createAlipayProvider(config: AlipayProviderConfig): PaymentProvider {
  if (!config.appId?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay appId is required.",
    });
  }
  if (!config.privateKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay privateKey is required.",
    });
  }
  if (!config.alipayPublicKey?.trim()) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay alipayPublicKey is required.",
    });
  }

  const appId = config.appId.trim();
  const sellerId = config.sellerId?.trim();
  const privateKey = config.privateKey.trim();
  const alipayPublicKey = config.alipayPublicKey.trim();
  const baseUrl = (config.baseUrl ?? (config.sandbox ? SANDBOX_GATEWAY : PROD_GATEWAY)).replace(
    /\/+$/,
    "",
  );
  const appAuthToken = config.appAuthToken?.trim();
  const redirectTarget = config.redirectTarget ?? "page";
  const requireResponseSignature = Boolean(config.requireResponseSignature);
  const timeoutMs = config.timeoutMs ?? 15_000;
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());
  const nonceFn = config.nonce ?? (() => globalThis.crypto.randomUUID());

  async function buildAuthHeader(
    method: "GET" | "POST",
    pathWithQuery: string,
    bodyText: string,
    nonce: string,
  ): Promise<string> {
    const timestamp = String(nowFn());
    const authString = `app_id=${appId},timestamp=${timestamp},nonce=${nonce}`;

    const lines = [authString, method, pathWithQuery, bodyText];
    const signingContent = appAuthToken
      ? `${lines.join("\n")}\n${appAuthToken}\n`
      : `${lines.join("\n")}\n`;

    const sign = await rsaSignSha256(privateKey, signingContent, ALIPAY_PROVIDER_NAME);
    return `ALIPAY-SHA256withRSA ${authString},sign=${sign}`;
  }

  async function verifyResponseSignatureIfPresent(response: EdgeRawResponse): Promise<void> {
    const signature = response.headers.get("alipay-signature");
    if (!signature) {
      if (response.ok && requireResponseSignature) {
        throw new PaymentError({
          code: "signature_invalid",
          provider: ALIPAY_PROVIDER_NAME,
          statusCode: response.status,
          message: "Missing alipay-signature header on Alipay OpenAPI V3 response.",
        });
      }
      return;
    }

    const timestamp = response.headers.get("alipay-timestamp");
    const nonce = response.headers.get("alipay-nonce");
    if (!timestamp || !nonce) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        statusCode: response.status,
        message: "Missing alipay-timestamp or alipay-nonce header on signed Alipay V3 response.",
      });
    }

    const signBytes = concatBytes(
      utf8ToBytes(`${timestamp}\n${nonce}\n`),
      response.rawBytes,
      utf8ToBytes("\n"),
    );
    const valid = await rsaVerifySha256(
      alipayPublicKey,
      signBytes,
      signature,
      ALIPAY_PROVIDER_NAME,
    );
    if (!valid) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        statusCode: response.status,
        message: "Alipay OpenAPI V3 synchronous response RSA2 signature verification failed.",
      });
    }
  }

  async function requestAlipay(options: {
    method: "GET" | "POST";
    path: string;
    operation: "read" | "write";
    body?: Record<string, unknown>;
  }): Promise<{ data: JsonRecord; text: string }> {
    const bodyText = options.body !== undefined ? JSON.stringify(options.body) : "";
    const requestNonce = nonceFn();
    const authorization = await buildAuthHeader(
      options.method,
      options.path,
      bodyText,
      requestNonce,
    );

    const headers: Record<string, string> = {
      Authorization: authorization,
      "Alipay-Request-Id": requestNonce,
      Accept: "application/json",
    };
    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json; charset=utf-8";
    }
    if (appAuthToken) {
      headers["alipay-app-auth-token"] = appAuthToken;
    }

    const response = await edgeFetchRaw({
      url: `${baseUrl}${options.path}`,
      method: options.method,
      headers,
      body: options.body !== undefined ? bodyText : undefined,
      operation: options.operation,
      timeoutMs,
      provider: ALIPAY_PROVIDER_NAME,
      fetch: fetchImpl,
    });

    await verifyResponseSignatureIfPresent(response);

    let parsed: JsonRecord = {};
    if (response.rawText.trim().length > 0) {
      try {
        const json = JSON.parse(response.rawText);
        if (!isRecord(json)) {
          throw new Error("Expected JSON object");
        }
        parsed = json;
      } catch {
        throw new PaymentError({
          code: response.ok ? "provider_error" : mapHttpStatusToErrorCode(response.status),
          provider: ALIPAY_PROVIDER_NAME,
          statusCode: response.status,
          message: `Alipay V3 returned a non-JSON response (HTTP ${response.status}).`,
          raw: response.rawText,
        });
      }
    }

    if (!response.ok) {
      const errCode = asString(parsed.code);
      const errMsg = asString(parsed.message) ?? `Alipay V3 API error (HTTP ${response.status}).`;
      throw new PaymentError({
        code: mapAlipayErrorCode(response.status, errCode),
        provider: ALIPAY_PROVIDER_NAME,
        statusCode: response.status,
        providerCode: errCode,
        message: errMsg,
        raw: parsed,
      });
    }

    return { data: parsed, text: response.rawText };
  }

  return {
    name: ALIPAY_PROVIDER_NAME,
    capabilities: ALIPAY_CAPABILITIES,

    async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
      const mode = input.mode ?? "qrcode";
      assertCheckoutModeSupported(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES, mode);

      const paymentType = input.paymentType ?? "one_time";
      if (paymentType === "subscription") {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
      } else {
        assertCapability(
          ALIPAY_PROVIDER_NAME,
          ALIPAY_CAPABILITIES.oneTimePayment,
          "oneTimePayment",
        );
      }

      if (!input.money) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "money { amount, currency } is required to create an Alipay checkout.",
        });
      }

      const currency = normalizeCurrency(input.money.currency, ALIPAY_PROVIDER_NAME);
      if (currency !== "CNY") {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: `Alipay domestic OpenAPI V3 expects currency "CNY" (received "${currency}").`,
        });
      }

      if (!input.orderId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "orderId is required to create an Alipay checkout.",
        });
      }
      if (!input.subject?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "subject is required to create an Alipay checkout.",
        });
      }

      const orderId = input.orderId.trim();
      const subject = input.subject.trim();
      const totalAmount = fenToYuan(input.money.amount);
      const notifyUrl = input.notifyUrl?.trim() || config.defaultNotifyUrl?.trim();
      const passbackParams = encodePassbackParams(input.metadata);
      const timeExpire = input.expiresAt ? formatAlipayCstTimestamp(input.expiresAt) : undefined;
      const expiresAtIso = input.expiresAt
        ? new Date(
            input.expiresAt instanceof Date ? input.expiresAt.getTime() : input.expiresAt,
          ).toISOString()
        : undefined;

      if (mode === "qrcode") {
        const body: Record<string, unknown> = {
          out_trade_no: orderId,
          total_amount: totalAmount,
          subject,
          ...(input.description ? { body: input.description } : {}),
          ...(timeExpire ? { time_expire: timeExpire } : {}),
          ...(passbackParams ? { passback_params: passbackParams } : {}),
          ...(notifyUrl ? { notify_url: notifyUrl } : {}),
        };

        const { data } = await requestAlipay({
          method: "POST",
          path: "/v3/alipay/trade/precreate",
          operation: "write",
          body,
        });

        const qrCode = asString(data.qr_code);
        if (!qrCode) {
          throw new PaymentError({
            code: "provider_error",
            provider: ALIPAY_PROVIDER_NAME,
            message: "Alipay precreate response did not include qr_code.",
            raw: data,
          });
        }

        // Alipay does not issue `trade_no` until the buyer scans and creates a trade;
        // leave `providerOrderId` undefined and reconcile pending orders by `orderId`.
        return {
          provider: ALIPAY_PROVIDER_NAME,
          orderId: asString(data.out_trade_no) ?? orderId,
          mode: "qrcode",
          qrCodeUrl: qrCode,
          expiresAt: expiresAtIso,
          raw: data,
        };
      }

      // Official Alipay PC (`alipay.trade.page.pay`) and Mobile WAP (`alipay.trade.wap.pay`)
      // redirect flows (`pageExecute(..., "GET")`): build a locally RSA2-signed `gateway.do` URL.
      const resolvedTarget = input.metadata?.alipay_target ?? redirectTarget;
      const isWap = resolvedTarget === "wap";
      const method = isWap ? "alipay.trade.wap.pay" : "alipay.trade.page.pay";
      const bizContent = JSON.stringify({
        out_trade_no: orderId,
        total_amount: totalAmount,
        subject,
        product_code: isWap ? "QUICK_WAP_WAY" : "FAST_INSTANT_TRADE_PAY",
        ...(input.description ? { body: input.description } : {}),
        ...(isWap && input.cancelUrl ? { quit_url: input.cancelUrl } : {}),
        ...(timeExpire ? { time_expire: timeExpire } : {}),
        ...(passbackParams ? { passback_params: passbackParams } : {}),
      });

      const gatewayParams: Record<string, string | undefined> = {
        app_id: appId,
        method,
        format: "JSON",
        charset: "utf-8",
        sign_type: "RSA2",
        timestamp: formatAlipayCstTimestamp(nowFn()),
        version: "1.0",
        return_url: input.successUrl,
        notify_url: notifyUrl,
        app_auth_token: appAuthToken,
        biz_content: bizContent,
      };

      const signContent = buildAlipayGatewayRequestSignContent(gatewayParams);
      const sign = await rsaSignSha256(privateKey, signContent, ALIPAY_PROVIDER_NAME);

      const query = new URLSearchParams();
      for (const [k, v] of Object.entries(gatewayParams)) {
        if (v !== undefined && v.length > 0) {
          query.set(k, v);
        }
      }
      query.set("sign", sign);

      const checkoutUrl = `${baseUrl}/gateway.do?${query.toString()}`;
      return {
        provider: ALIPAY_PROVIDER_NAME,
        orderId,
        mode: "redirect",
        checkoutUrl,
        expiresAt: expiresAtIso,
        raw: { method, params: gatewayParams, sign },
      };
    },

    async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
      const outTradeNo = input.orderId?.trim();
      const tradeNo = input.providerOrderId?.trim();
      if (!outTradeNo && !tradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message:
            "Either orderId (out_trade_no) or providerOrderId (trade_no) is required for Alipay getOrder().",
        });
      }

      const { data } = await requestAlipay({
        method: "POST",
        path: "/v3/alipay/trade/query",
        operation: "read",
        body: {
          ...(outTradeNo ? { out_trade_no: outTradeNo } : {}),
          ...(tradeNo ? { trade_no: tradeNo } : {}),
        },
      });

      const baseStatus = mapAlipayTradeStatus(asString(data.trade_status));
      const amount = yuanToFen(asString(data.total_amount));
      const sendPayDate = asString(data.send_pay_date);
      // Standard Alipay `/v3/alipay/trade/query` omits `refund_amount`.
      // Only parse `explicitRefundedAmount` when explicitly present in the payload.
      const explicitRefundedAmount =
        typeof data.refund_amount === "string" && data.refund_amount.length > 0
          ? yuanToFen(data.refund_amount)
          : undefined;

      // On Alipay, `TRADE_CLOSED` represents either:
      // 1) an unpaid order closed by timeout or `closeOrder()` (`send_pay_date` is absent), OR
      // 2) a paid order closed upon 100% full refund (`send_pay_date` is present, while
      //    standard `trade/query` omits `refund_amount`).
      const status: OrderStatus =
        explicitRefundedAmount !== undefined
          ? explicitRefundedAmount > 0
            ? baseStatus === "succeeded"
              ? amount > 0 && explicitRefundedAmount >= amount
                ? "refunded"
                : "partially_refunded"
              : baseStatus === "closed" && amount > 0 && explicitRefundedAmount >= amount
                ? "refunded"
                : baseStatus
            : baseStatus
          : baseStatus === "closed" && sendPayDate
            ? "refunded"
            : baseStatus;

      const refundedAmount =
        explicitRefundedAmount ?? (status === "refunded" && amount > 0 ? amount : undefined);

      return {
        provider: ALIPAY_PROVIDER_NAME,
        orderId: asString(data.out_trade_no) ?? outTradeNo ?? "",
        providerOrderId: asString(data.trade_no) ?? tradeNo ?? "",
        status,
        money: { amount, currency: "CNY" },
        refundedAmount,
        paidAt: sendPayDate ? toIsoFromAlipayTime(sendPayDate, nowFn()) : undefined,
        customerId: asString(data.buyer_open_id) ?? asString(data.buyer_user_id),
        metadata: decodePassbackParams(asString(data.passback_params)),
        raw: data,
      };
    },

    async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.closeOrder, "closeOrder");
      const outTradeNo = input.orderId?.trim();
      const tradeNo = input.providerOrderId?.trim();
      if (!outTradeNo && !tradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "Either orderId or providerOrderId is required for Alipay closeOrder().",
        });
      }

      const { data } = await requestAlipay({
        method: "POST",
        path: "/v3/alipay/trade/close",
        operation: "write",
        body: {
          ...(outTradeNo ? { out_trade_no: outTradeNo } : {}),
          ...(tradeNo ? { trade_no: tradeNo } : {}),
        },
      });

      return {
        provider: ALIPAY_PROVIDER_NAME,
        orderId: asString(data.out_trade_no) ?? outTradeNo,
        providerOrderId: asString(data.trade_no) ?? tradeNo,
        closed: true,
        raw: data,
      };
    },

    async refund(input: RefundInput): Promise<RefundResult> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.refund, "refund");
      if (!input.refundId?.trim()) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "refundId (out_request_no) is required for idempotent Alipay refunds.",
        });
      }
      const currency = normalizeCurrency(input.money.currency, ALIPAY_PROVIDER_NAME);
      if (currency !== "CNY") {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: `Alipay refund expects currency "CNY" (received "${currency}").`,
        });
      }

      const outTradeNo = input.orderId?.trim();
      const tradeNo = input.providerOrderId?.trim();
      if (!outTradeNo && !tradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "Either orderId or providerOrderId is required for Alipay refund().",
        });
      }

      const refundId = input.refundId.trim();
      const refundAmount = fenToYuan(input.money.amount);
      const { data } = await requestAlipay({
        method: "POST",
        path: "/v3/alipay/trade/refund",
        operation: "write",
        body: {
          ...(outTradeNo ? { out_trade_no: outTradeNo } : {}),
          ...(tradeNo ? { trade_no: tradeNo } : {}),
          refund_amount: refundAmount,
          out_request_no: refundId,
          ...(input.reason ? { refund_reason: input.reason } : {}),
        },
      });

      // Note: Alipay's `refund_fee` field in the response is the CUMULATIVE refunded total
      // across the entire order, NOT this single refund request's delta. Always preserve
      // `input.money.amount` as `RefundResult.money.amount`.
      const fundChange = asString(data.fund_change);
      return {
        provider: ALIPAY_PROVIDER_NAME,
        refundId,
        providerRefundId: asString(data.trade_no) ? `${data.trade_no}:${refundId}` : refundId,
        orderId: asString(data.out_trade_no) ?? outTradeNo,
        providerOrderId: asString(data.trade_no) ?? tradeNo,
        status: fundChange === "Y" || fundChange === "N" ? "succeeded" : "pending",
        money: {
          amount: input.money.amount,
          currency: "CNY",
        },
        raw: data,
      };
    },

    async getRefund(input: GetRefundInput): Promise<RefundResult> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.refund, "refund");
      const outRequestNo = input.refundId?.trim();
      const outTradeNo = input.orderId?.trim();
      const tradeNo = input.providerOrderId?.trim();

      if (!outRequestNo) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message: "refundId (out_request_no) is required for Alipay getRefund().",
        });
      }
      if (!outTradeNo && !tradeNo) {
        throw new PaymentError({
          code: "validation",
          provider: ALIPAY_PROVIDER_NAME,
          message:
            "Either orderId (out_trade_no) or providerOrderId (trade_no) is required for Alipay getRefund().",
        });
      }

      const { data } = await requestAlipay({
        method: "POST",
        path: "/v3/alipay/trade/fastpay/refund/query",
        operation: "read",
        body: {
          ...(outTradeNo ? { out_trade_no: outTradeNo } : {}),
          ...(tradeNo ? { trade_no: tradeNo } : {}),
          out_request_no: outRequestNo,
        },
      });

      const returnedRefundAmount = asString(data.refund_amount);
      const returnedOutRequestNo = asString(data.out_request_no);
      const refundStatus = asString(data.refund_status);
      if (!returnedRefundAmount && !returnedOutRequestNo && !refundStatus) {
        throw new PaymentError({
          code: "not_found",
          provider: ALIPAY_PROVIDER_NAME,
          message: `Alipay refund "${outRequestNo}" was not found.`,
          raw: data,
        });
      }

      let status: RefundStatus = "pending";
      if (refundStatus === "REFUND_SUCCESS" || (!refundStatus && returnedRefundAmount)) {
        status = "succeeded";
      } else if (refundStatus === "REFUND_FAILED") {
        status = "failed";
      }

      const resolvedTradeNo = asString(data.trade_no) ?? tradeNo;
      const resolvedRefundId = returnedOutRequestNo ?? outRequestNo;
      return {
        provider: ALIPAY_PROVIDER_NAME,
        refundId: resolvedRefundId,
        providerRefundId: resolvedTradeNo
          ? `${resolvedTradeNo}:${resolvedRefundId}`
          : resolvedRefundId,
        orderId: asString(data.out_trade_no) ?? outTradeNo,
        providerOrderId: resolvedTradeNo,
        status,
        money: {
          amount: returnedRefundAmount ? yuanToFen(returnedRefundAmount) : 0,
          currency: "CNY",
        },
        raw: data,
      };
    },

    async getSubscription(_input: GetSubscriptionInput): Promise<Subscription> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
      throw new PaymentError({
        code: "unsupported",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async cancelSubscription(_input: CancelSubscriptionInput): Promise<Subscription> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
      throw new PaymentError({
        code: "unsupported",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async createPortalSession(_input: CreatePortalSessionInput): Promise<PortalSession> {
      assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.customerPortal, "customerPortal");
      throw new PaymentError({
        code: "unsupported",
        provider: ALIPAY_PROVIDER_NAME,
        message: "Unsupported.",
      });
    },

    async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
      return verifyAndParseAlipayWebhook(input, {
        appId,
        sellerId,
        alipayPublicKey,
        nowFn,
      });
    },
  };
}
