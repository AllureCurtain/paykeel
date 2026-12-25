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
  normalizeMoney,
  type OrderStatus,
  PaymentError,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type RefundInput,
  type RefundResult,
  type RefundStatus,
  type ResumeSubscriptionInput,
  type Subscription,
  type UpdateSubscriptionInput,
  type WebhookInput,
} from "@paykeel/core";
import {
  asString,
  assertAllowedProviderOptionKeys,
  attachProviderMaxWebhookBodyBytes,
  concatBytes,
  createCryptoKeyStore,
  getProviderOptionsEntry,
  isRecord,
  type JsonRecord,
  normalizeBaseUrl,
  normalizeMetadata,
  normalizeSecretList,
  trimString,
  utf8ToBytes,
  validateMaxBodyBytes,
  validatePaymentType,
  validateQuantity,
  validateTimeoutMs,
  validateWebhookToleranceSeconds,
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
   * used for synchronous OpenAPI V3 response and async webhook RSA2 verification. Accepts a list of
   * public keys (`[currentKey, previousKey]`) for zero-downtime key rotation.
   */
  alipayPublicKey: string | readonly string[];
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
  /**
   * When true, treat `TRADE_FINISHED` async webhook notifications as `payment.succeeded`.
   * Defaults to `false` because Alipay sends `TRADE_FINISHED` ~3 months after `TRADE_SUCCESS`
   * (once the refund window closes) with a new `notify_id`, which would otherwise risk
   * double-crediting orders if consumers only deduplicate by `eventId`.
   */
  acceptTradeFinished?: boolean;
  /**
   * Optional replay tolerance window in seconds for async webhook `notify_time` (UTC+8).
   * Defaults to `0` (disabled) because Alipay retries notifications for up to 25 hours.
   */
  webhookToleranceSeconds?: number;
  /** Maximum allowed raw webhook payload size in bytes (`0` disables limit). Defaults to `1048576` (1 MiB). */
  maxWebhookBodyBytes?: number;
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
  const rawAppId = trimString(config.appId);
  if (!rawAppId) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay appId is required.",
    });
  }
  const rawPrivateKey = trimString(config.privateKey);
  if (!rawPrivateKey) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: "Alipay privateKey is required.",
    });
  }
  const alipayPublicKeys = normalizeSecretList(
    config.alipayPublicKey,
    "Alipay alipayPublicKey",
    ALIPAY_PROVIDER_NAME,
  );

  const appId: string = rawAppId;
  const privateKey: string = rawPrivateKey;

  const sellerId = trimString(config.sellerId);
  const baseUrl = normalizeBaseUrl(
    config.baseUrl,
    config.sandbox ? SANDBOX_GATEWAY : PROD_GATEWAY,
    ALIPAY_PROVIDER_NAME,
  );
  const appAuthToken = trimString(config.appAuthToken);
  const defaultNotifyUrl = trimString(config.defaultNotifyUrl);
  const redirectTarget = config.redirectTarget ?? "page";
  if (redirectTarget !== "page" && redirectTarget !== "wap") {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Invalid Alipay redirectTarget "${String(redirectTarget)}". Expected "page" or "wap".`,
    });
  }
  const requireResponseSignature = Boolean(config.requireResponseSignature);
  const acceptTradeFinished = Boolean(config.acceptTradeFinished);
  const webhookToleranceSeconds = validateWebhookToleranceSeconds(
    config.webhookToleranceSeconds,
    ALIPAY_PROVIDER_NAME,
    0,
  );
  const maxWebhookBodyBytes = validateMaxBodyBytes(
    config.maxWebhookBodyBytes,
    ALIPAY_PROVIDER_NAME,
  );
  const timeoutMs = validateTimeoutMs(config.timeoutMs, ALIPAY_PROVIDER_NAME);
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());
  const nonceFn = config.nonce ?? (() => globalThis.crypto.randomUUID());
  // Per-provider-instance lazy WebCrypto key cache.
  const cryptoStore = createCryptoKeyStore();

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

    const sign = await cryptoStore.rsaSignSha256(privateKey, signingContent, ALIPAY_PROVIDER_NAME);
    return `ALIPAY-SHA256withRSA ${authString},sign=${sign}`;
  }

  async function verifyResponseSignatureIfPresent(response: EdgeRawResponse): Promise<void> {
    const signature = response.headers.get("alipay-signature")?.trim();
    if (!signature) {
      if (response.ok && requireResponseSignature) {
        throw new PaymentError({
          code: "signature_invalid",
          provider: ALIPAY_PROVIDER_NAME,
          statusCode: response.status,
          requestId: response.requestId,
          message: "Missing alipay-signature header on Alipay OpenAPI V3 response.",
        });
      }
      return;
    }

    const timestamp = response.headers.get("alipay-timestamp")?.trim();
    const nonce = response.headers.get("alipay-nonce")?.trim();
    if (!timestamp || !nonce) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        statusCode: response.status,
        requestId: response.requestId,
        message: "Missing alipay-timestamp or alipay-nonce header on signed Alipay V3 response.",
      });
    }

    const signBytes = concatBytes(
      utf8ToBytes(`${timestamp}\n${nonce}\n`),
      response.rawBytes,
      utf8ToBytes("\n"),
    );
    let valid = false;
    for (const candidateKey of alipayPublicKeys) {
      if (
        await cryptoStore.rsaVerifySha256(candidateKey, signBytes, signature, ALIPAY_PROVIDER_NAME)
      ) {
        valid = true;
        break;
      }
    }
    if (!valid) {
      throw new PaymentError({
        code: "signature_invalid",
        provider: ALIPAY_PROVIDER_NAME,
        statusCode: response.status,
        requestId: response.requestId,
        message: "Alipay OpenAPI V3 synchronous response RSA2 signature verification failed.",
      });
    }
  }

  async function requestAlipay(options: {
    method: "GET" | "POST";
    path: string;
    operation: "read" | "write";
    body?: Record<string, unknown>;
  }): Promise<{ data: JsonRecord; text: string; requestId?: string }> {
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
    const requestId = response.requestId;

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
          requestId,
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
        requestId,
        message: errMsg,
        raw: parsed,
      });
    }

    return { data: parsed, text: response.rawText, requestId };
  }

  return attachProviderMaxWebhookBodyBytes(
    {
      name: ALIPAY_PROVIDER_NAME,
      capabilities: ALIPAY_CAPABILITIES,

      async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
        const mode = input.mode ?? "qrcode";
        assertCheckoutModeSupported(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES, mode);

        const paymentType = validatePaymentType(input.paymentType, ALIPAY_PROVIDER_NAME);
        if (paymentType === "subscription") {
          assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
        } else {
          assertCapability(
            ALIPAY_PROVIDER_NAME,
            ALIPAY_CAPABILITIES.oneTimePayment,
            "oneTimePayment",
          );
        }
        const quantity = validateQuantity(input.quantity, ALIPAY_PROVIDER_NAME);
        if (quantity !== 1) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message:
              "quantity > 1 is not supported by Alipay checkout; encode the total amount in money.amount instead.",
          });
        }
        const alipayOptions = getProviderOptionsEntry(
          input.providerOptions,
          "alipay",
          ALIPAY_PROVIDER_NAME,
        );
        if (alipayOptions) {
          assertAllowedProviderOptionKeys(
            alipayOptions,
            ["target", "disablePayChannels"],
            "alipay",
            ALIPAY_PROVIDER_NAME,
          );
        }
        let optionTarget: "page" | "wap" | undefined;
        if (alipayOptions?.target !== undefined) {
          if (alipayOptions.target !== "page" && alipayOptions.target !== "wap") {
            throw new PaymentError({
              code: "validation",
              provider: ALIPAY_PROVIDER_NAME,
              message: `Invalid providerOptions.alipay.target "${String(alipayOptions.target)}". Expected "page" or "wap".`,
            });
          }
          optionTarget = alipayOptions.target;
        }
        let disablePayChannels: string | undefined;
        if (alipayOptions?.disablePayChannels !== undefined) {
          const trimmedChannels = trimString(alipayOptions.disablePayChannels);
          if (!trimmedChannels) {
            throw new PaymentError({
              code: "validation",
              provider: ALIPAY_PROVIDER_NAME,
              message:
                "providerOptions.alipay.disablePayChannels must be a non-empty comma-separated string.",
            });
          }
          disablePayChannels = trimmedChannels;
        }

        if (!input.money) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "money { amount, currency } is required to create an Alipay checkout.",
          });
        }

        const money = normalizeMoney(input.money, { provider: ALIPAY_PROVIDER_NAME });
        if (money.currency !== "CNY") {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: `Alipay domestic OpenAPI V3 expects currency "CNY" (received "${money.currency}").`,
          });
        }

        const orderId = trimString(input.orderId);
        if (!orderId) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "orderId is required to create an Alipay checkout.",
          });
        }
        const subject = trimString(input.subject);
        if (!subject) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "subject is required to create an Alipay checkout.",
          });
        }

        const description = trimString(input.description);
        const successUrl = trimString(input.successUrl);
        const cancelUrl = trimString(input.cancelUrl);
        const totalAmount = fenToYuan(money.amount);
        const notifyUrl = trimString(input.notifyUrl) ?? defaultNotifyUrl;
        const validatedMetadata = normalizeMetadata(input.metadata, ALIPAY_PROVIDER_NAME);
        const passbackParams = encodePassbackParams(validatedMetadata);
        const timeExpire =
          input.expiresAt !== undefined ? formatAlipayCstTimestamp(input.expiresAt) : undefined;
        const expiresAtIso =
          input.expiresAt !== undefined
            ? new Date(
                input.expiresAt instanceof Date ? input.expiresAt.getTime() : input.expiresAt,
              ).toISOString()
            : undefined;

        if (mode === "qrcode") {
          const body: Record<string, unknown> = {
            out_trade_no: orderId,
            total_amount: totalAmount,
            subject,
            ...(description ? { body: description } : {}),
            ...(timeExpire ? { time_expire: timeExpire } : {}),
            ...(passbackParams ? { passback_params: passbackParams } : {}),
            ...(notifyUrl ? { notify_url: notifyUrl } : {}),
            ...(disablePayChannels ? { disable_pay_channels: disablePayChannels } : {}),
          };

          const { data, requestId } = await requestAlipay({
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
              requestId,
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
            ...(requestId !== undefined ? { requestId } : {}),
            raw: data,
          };
        }

        // Official Alipay PC (`alipay.trade.page.pay`) and Mobile WAP (`alipay.trade.wap.pay`)
        // redirect flows (`pageExecute(..., "GET")`): build a locally RSA2-signed `gateway.do` URL.
        // Precedence: typed providerOptions.alipay.target > deprecated metadata.alipay_target >
        // config.redirectTarget.
        const legacyTarget = trimString(validatedMetadata?.alipay_target);
        const resolvedTarget = optionTarget ?? legacyTarget ?? redirectTarget;
        if (resolvedTarget !== "page" && resolvedTarget !== "wap") {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: `Invalid Alipay redirect target "${resolvedTarget}". Expected "page" or "wap".`,
          });
        }
        const isWap = resolvedTarget === "wap";
        const method = isWap ? "alipay.trade.wap.pay" : "alipay.trade.page.pay";
        const bizContent = JSON.stringify({
          out_trade_no: orderId,
          total_amount: totalAmount,
          subject,
          product_code: isWap ? "QUICK_WAP_WAY" : "FAST_INSTANT_TRADE_PAY",
          ...(description ? { body: description } : {}),
          ...(isWap && cancelUrl ? { quit_url: cancelUrl } : {}),
          ...(timeExpire ? { time_expire: timeExpire } : {}),
          ...(passbackParams ? { passback_params: passbackParams } : {}),
          ...(disablePayChannels ? { disable_pay_channels: disablePayChannels } : {}),
        });

        const gatewayParams: Record<string, string | undefined> = {
          app_id: appId,
          method,
          format: "JSON",
          charset: "utf-8",
          sign_type: "RSA2",
          timestamp: formatAlipayCstTimestamp(nowFn()),
          version: "1.0",
          return_url: successUrl,
          notify_url: notifyUrl,
          app_auth_token: appAuthToken,
          biz_content: bizContent,
        };

        const signContent = buildAlipayGatewayRequestSignContent(gatewayParams);
        const sign = await cryptoStore.rsaSignSha256(privateKey, signContent, ALIPAY_PROVIDER_NAME);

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
        const outTradeNo = trimString(input.orderId);
        const tradeNo = trimString(input.providerOrderId);
        if (!outTradeNo && !tradeNo) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message:
              "Either orderId (out_trade_no) or providerOrderId (trade_no) is required for Alipay getOrder().",
          });
        }

        const { data, requestId } = await requestAlipay({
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
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.closeOrder, "closeOrder");
        const outTradeNo = trimString(input.orderId);
        const tradeNo = trimString(input.providerOrderId);
        if (!outTradeNo && !tradeNo) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "Either orderId or providerOrderId is required for Alipay closeOrder().",
          });
        }

        const { data, requestId } = await requestAlipay({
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
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async refund(input: RefundInput): Promise<RefundResult> {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.refund, "refund");
        const refundId = trimString(input.refundId);
        if (!refundId) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "refundId (out_request_no) is required for idempotent Alipay refunds.",
          });
        }
        const money = normalizeMoney(input.money, { provider: ALIPAY_PROVIDER_NAME });
        if (money.currency !== "CNY") {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: `Alipay refund expects currency "CNY" (received "${money.currency}").`,
          });
        }

        const outTradeNo = trimString(input.orderId);
        const tradeNo = trimString(input.providerOrderId);
        if (!outTradeNo && !tradeNo) {
          throw new PaymentError({
            code: "validation",
            provider: ALIPAY_PROVIDER_NAME,
            message: "Either orderId or providerOrderId is required for Alipay refund().",
          });
        }

        const reason = trimString(input.reason);
        normalizeMetadata(input.metadata, ALIPAY_PROVIDER_NAME);
        const refundAmount = fenToYuan(money.amount);
        const { data, requestId } = await requestAlipay({
          method: "POST",
          path: "/v3/alipay/trade/refund",
          operation: "write",
          body: {
            ...(outTradeNo ? { out_trade_no: outTradeNo } : {}),
            ...(tradeNo ? { trade_no: tradeNo } : {}),
            refund_amount: refundAmount,
            out_request_no: refundId,
            ...(reason ? { refund_reason: reason } : {}),
          },
        });

        // Note: Alipay's `refund_fee` field in the response is the CUMULATIVE refunded total
        // across the entire order, NOT this single refund request's delta. Always preserve
        // `money.amount` as `RefundResult.money.amount`.
        //
        // `fund_change === "Y"`: Alipay confirms funds moved for this request -> succeeded.
        // `fund_change === "N"`: can mean an idempotent replay of an already-succeeded refund OR
        // an async bank-card refund still being processed. Only treat it as succeeded when the
        // response also carries `gmt_refund_pay` (refund payment time); otherwise report pending
        // and confirm via getRefund() (`REFUND_SUCCESS`) or the async refund notification.
        const fundChange = asString(data.fund_change);
        let status: RefundStatus = "pending";
        if (fundChange === "Y") {
          status = "succeeded";
        } else if (fundChange === "N" && asString(data.gmt_refund_pay)) {
          status = "succeeded";
        }
        return {
          provider: ALIPAY_PROVIDER_NAME,
          refundId,
          providerRefundId: asString(data.trade_no) ? `${data.trade_no}:${refundId}` : refundId,
          orderId: asString(data.out_trade_no) ?? outTradeNo,
          providerOrderId: asString(data.trade_no) ?? tradeNo,
          status,
          money: {
            amount: money.amount,
            currency: "CNY",
          },
          ...(requestId !== undefined ? { requestId } : {}),
          raw: data,
        };
      },

      async getRefund(input: GetRefundInput): Promise<RefundResult> {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.refund, "refund");
        const outRequestNo = trimString(input.refundId);
        const outTradeNo = trimString(input.orderId);
        const tradeNo = trimString(input.providerOrderId);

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

        const { data, requestId } = await requestAlipay({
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
          ...(requestId !== undefined ? { requestId } : {}),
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

      async resumeSubscription(_input: ResumeSubscriptionInput): Promise<Subscription> {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
        throw new PaymentError({
          code: "unsupported",
          provider: ALIPAY_PROVIDER_NAME,
          message: "Unsupported.",
        });
      },

      async updateSubscription(_input: UpdateSubscriptionInput): Promise<Subscription> {
        assertCapability(ALIPAY_PROVIDER_NAME, ALIPAY_CAPABILITIES.subscription, "subscription");
        throw new PaymentError({
          code: "unsupported",
          provider: ALIPAY_PROVIDER_NAME,
          message: "Unsupported.",
        });
      },

      async createPortalSession(_input: CreatePortalSessionInput): Promise<PortalSession> {
        assertCapability(
          ALIPAY_PROVIDER_NAME,
          ALIPAY_CAPABILITIES.customerPortal,
          "customerPortal",
        );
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
          alipayPublicKeys,
          maxWebhookBodyBytes,
          nowFn,
          webhookToleranceSeconds,
          acceptTradeFinished,
          cryptoStore,
        });
      },
    },
    maxWebhookBodyBytes,
  );
}
