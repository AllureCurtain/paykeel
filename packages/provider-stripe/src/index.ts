import {
  assertCapability,
  assertCheckoutModeSupported,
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
  normalizeMoney,
  type OrderStatus,
  PaymentError,
  type PaymentOrder,
  type PaymentProvider,
  type PortalSession,
  type ProrationBehavior,
  type RefundInput,
  type RefundResult,
  type ResumeSubscriptionInput,
  type Subscription,
  type UpdateSubscriptionInput,
  type WebhookInput,
} from "@paykeel/core";
import {
  asNumber,
  asString,
  assertAllowedProviderOptionKeys,
  attachProviderMaxWebhookBodyBytes,
  createCryptoKeyStore,
  getProviderOptionsEntry,
  isRecord,
  type JsonRecord,
  normalizeBaseUrl,
  normalizeMetadata,
  normalizeSecretList,
  stringOrId,
  toStringRecord,
  trimString,
  unixSecondsToIso,
  validateBillingInterval,
  validateIdempotencyKey,
  validateMaxBodyBytes,
  validatePaymentType,
  validateQuantity,
  validateTimeoutMs,
  validateWebhookToleranceSeconds,
} from "@paykeel/core/internal";
import {
  applyRefundOrderStatus,
  assertStripeLivemode,
  encodeStripeParams,
  extractInvoiceSubscriptionId,
  extractPaidAtFromInvoice,
  extractPaidAtFromPaymentIntent,
  extractRefundedAmountFromInvoice,
  extractRefundedAmountFromPaymentIntent,
  extractStripeInvoicePaymentRefs,
  mapStripeRefundReason,
  mapStripeRefundStatus,
  normalizeStripeSubscription,
  resolveStripeMode,
  STRIPE_PROVIDER_NAME,
  type StripeInvoicePaymentRefs,
  type StripeMode,
} from "./helpers.js";
import { verifyAndParseStripeWebhook } from "./webhook.js";

const DEFAULT_API_BASE = "https://api.stripe.com";
const DEFAULT_API_VERSION = "2026-11-18.endive";
const DEFAULT_WEBHOOK_TOLERANCE_SECONDS = 300;
const ALLOWED_STRIPE_CHECKOUT_OPTIONS = [
  "trialDays",
  "allowPromotionCodes",
  "automaticTax",
  "invoiceCreation",
  "locale",
  "integrationIdentifier",
] as const;
const INVOICE_PAYMENT_EXPAND = "expand[]=payments.data.payment.payment_intent";

export const STRIPE_CAPABILITIES = freezeCapabilities({
  checkoutModes: ["redirect"],
  oneTimePayment: true,
  subscription: true,
  customerPortal: true,
  refund: true,
  closeOrder: true,
  webhookVerify: "hmac-sha256",
});

export type { StripeMode };

export interface StripeProviderConfig {
  /** Stripe secret key (`sk_test_...` / `rk_test_...` or `sk_live_...` / `rk_live_...`). */
  apiKey: string;
  /**
   * Stripe webhook endpoint signing secret (`whsec_...`), or a non-empty list of secrets
   * (`[currentSecret, previousSecret]`) for zero-downtime secret rotation.
   */
  webhookSecret: string | readonly string[];
  /** Explicit runtime mode. When provided, must match the API key prefix and incoming webhook `livemode`. */
  mode?: StripeMode;
  /** Pinned Stripe-Version header. Defaults to `2026-11-18.endive`. */
  apiVersion?: string;
  /**
   * Stable identifier sent as `integration_identifier` on `checkout.sessions.create`.
   * Defaults to `"paykeel"` (no random suffix, preserving idempotent retries across Edge isolates).
   * Must match `/^[A-Za-z0-9_.-]+$/` and be at most 200 characters. Can be overridden per
   * checkout via `providerOptions.stripe.integrationIdentifier`.
   */
  integrationIdentifier?: string;
  /** Custom API base URL (defaults to `https://api.stripe.com`). */
  baseUrl?: string;
  /** Maximum allowed clock skew for `Stripe-Signature` timestamps in seconds. Defaults to `300`. */
  webhookToleranceSeconds?: number;
  /** Maximum allowed raw webhook payload size in bytes (`0` disables limit). Defaults to `1048576` (1 MiB). */
  maxWebhookBodyBytes?: number;
  /** Request timeout in milliseconds. Defaults to `15000`. */
  timeoutMs?: number;
  /** Optional custom `fetch` implementation for testing or instrumentation. */
  fetch?: FetchLike;
  /** Optional clock returning Unix epoch milliseconds (used for webhook timestamp checks). */
  now?: () => number;
}

export function createStripeProvider(config: StripeProviderConfig): PaymentProvider {
  const rawApiKey = trimString(config.apiKey);
  if (!rawApiKey) {
    throw new PaymentError({
      code: "validation",
      provider: STRIPE_PROVIDER_NAME,
      message: "Stripe apiKey is required.",
    });
  }
  const webhookSecrets = normalizeSecretList(
    config.webhookSecret,
    "Stripe webhookSecret",
    STRIPE_PROVIDER_NAME,
  );

  const apiKey: string = rawApiKey;
  const cryptoStore = createCryptoKeyStore();

  const expectedMode = resolveStripeMode(apiKey, config.mode);
  let apiVersion = DEFAULT_API_VERSION;
  if (config.apiVersion !== undefined) {
    const trimmedApiVersion = trimString(config.apiVersion);
    if (!trimmedApiVersion) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: "Stripe apiVersion must be a non-empty string when provided.",
      });
    }
    apiVersion = trimmedApiVersion;
  }

  function resolveIntegrationIdentifier(rawBase: unknown, context: string): string {
    if (rawBase !== undefined && typeof rawBase !== "string") {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: `${context} must be a non-empty string.`,
      });
    }
    const base = rawBase === undefined ? "paykeel" : trimString(rawBase);
    if (!base) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: `${context} must be a non-empty string.`,
      });
    }
    if (!/^[A-Za-z0-9_.-]+$/.test(base)) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: `${context} may contain only letters, digits, periods, underscores, and hyphens.`,
      });
    }
    if (base.length > 200) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: `${context} must not exceed 200 characters.`,
      });
    }
    return base;
  }

  const integrationIdentifier = resolveIntegrationIdentifier(
    config.integrationIdentifier,
    "Stripe integrationIdentifier",
  );

  const baseUrl = normalizeBaseUrl(config.baseUrl, DEFAULT_API_BASE, STRIPE_PROVIDER_NAME);
  const webhookToleranceSeconds = validateWebhookToleranceSeconds(
    config.webhookToleranceSeconds,
    STRIPE_PROVIDER_NAME,
    DEFAULT_WEBHOOK_TOLERANCE_SECONDS,
  );
  const maxWebhookBodyBytes = validateMaxBodyBytes(
    config.maxWebhookBodyBytes,
    STRIPE_PROVIDER_NAME,
  );
  const timeoutMs = validateTimeoutMs(config.timeoutMs, STRIPE_PROVIDER_NAME);
  const fetchImpl = config.fetch;
  const nowFn = config.now ?? (() => Date.now());

  function resolveIdempotencyKey(override: unknown, fallback: string): string {
    const validatedOverride = validateIdempotencyKey(override, STRIPE_PROVIDER_NAME);
    const validated = validateIdempotencyKey(validatedOverride ?? fallback, STRIPE_PROVIDER_NAME);
    if (!validated) {
      throw new PaymentError({
        code: "validation",
        provider: STRIPE_PROVIDER_NAME,
        message: "idempotencyKey must be a non-empty string.",
      });
    }
    return validated;
  }

  async function requestStripe(options: {
    method: "GET" | "POST" | "DELETE";
    path: string;
    operation: "read" | "write";
    params?: Record<string, unknown>;
    idempotencyKey?: string;
  }): Promise<{ data: JsonRecord; requestId?: string }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Stripe-Version": apiVersion,
      Accept: "application/json",
    };

    let body: URLSearchParams | undefined;
    if (options.method === "POST" && options.params) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      body = encodeStripeParams(options.params);
    }
    if (options.idempotencyKey) {
      headers["Idempotency-Key"] = options.idempotencyKey;
    }

    const response = await edgeFetchRaw({
      url: `${baseUrl}${options.path}`,
      method: options.method,
      headers,
      body,
      operation: options.operation,
      timeoutMs,
      provider: STRIPE_PROVIDER_NAME,
      fetch: fetchImpl,
    });
    const requestId = response.requestId;

    let parsed: JsonRecord;
    try {
      const json = JSON.parse(response.rawText);
      parsed = isRecord(json) ? json : { value: json };
    } catch {
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: STRIPE_PROVIDER_NAME,
        statusCode: response.status,
        requestId,
        message: `Stripe returned a non-JSON response (HTTP ${response.status}).`,
        raw: response.rawText,
      });
    }

    if (!response.ok) {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      const errMsg = asString(errObj?.message) ?? `Stripe API error (HTTP ${response.status}).`;
      const errCode = asString(errObj?.code);
      throw new PaymentError({
        code: mapHttpStatusToErrorCode(response.status),
        provider: STRIPE_PROVIDER_NAME,
        statusCode: response.status,
        providerCode: errCode,
        requestId,
        message: errMsg,
        raw: parsed,
      });
    }

    assertStripeLivemode(expectedMode, parsed, options.path, requestId);
    return requestId ? { data: parsed, requestId } : { data: parsed };
  }

  async function fetchInvoice(
    invoiceId: string,
  ): Promise<{ data: JsonRecord; requestId?: string }> {
    return requestStripe({
      method: "GET",
      path: `/v1/invoices/${encodeURIComponent(invoiceId)}?${INVOICE_PAYMENT_EXPAND}`,
      operation: "read",
    });
  }

  interface ResolvedInvoicePayment {
    invoice?: JsonRecord;
    invoiceId?: string;
    paymentIntent?: JsonRecord;
    charge?: JsonRecord;
    refs: StripeInvoicePaymentRefs;
    refundedAmount: number;
    requestId?: string;
  }

  async function resolveInvoicePayment(
    rawInvoice: unknown,
    options: { resolvePaymentDetails?: boolean } = {},
  ): Promise<ResolvedInvoicePayment> {
    const resolveDetails = options.resolvePaymentDetails ?? true;
    let invoice = isRecord(rawInvoice) ? rawInvoice : undefined;
    const invoiceId = stringOrId(rawInvoice) ?? (invoice ? asString(invoice.id) : undefined);
    let requestId: string | undefined;
    let refs = extractStripeInvoicePaymentRefs(invoice);

    if (invoiceId && (!invoice || (!refs.paymentIntentId && !refs.chargeId))) {
      const fetched = await fetchInvoice(invoiceId);
      requestId = fetched.requestId;
      invoice = invoice ? { ...invoice, ...fetched.data } : fetched.data;
      refs = extractStripeInvoicePaymentRefs(invoice);
    }

    let paymentIntent = refs.expandedPaymentIntent;
    let charge = refs.expandedCharge;
    let refundedAmount = extractRefundedAmountFromInvoice(invoice);

    if (resolveDetails) {
      if (refs.paymentIntentId && (!paymentIntent || !isRecord(paymentIntent.latest_charge))) {
        const fetchedPi = await requestStripe({
          method: "GET",
          path: `/v1/payment_intents/${encodeURIComponent(refs.paymentIntentId)}?expand[]=latest_charge`,
          operation: "read",
        });
        requestId = fetchedPi.requestId ?? requestId;
        paymentIntent = fetchedPi.data;
        refs = { ...refs, expandedPaymentIntent: paymentIntent };
      }
      if (!charge && refs.chargeId && !paymentIntent) {
        const fetchedCharge = await requestStripe({
          method: "GET",
          path: `/v1/charges/${encodeURIComponent(refs.chargeId)}`,
          operation: "read",
        });
        requestId = fetchedCharge.requestId ?? requestId;
        charge = fetchedCharge.data;
      }
      refundedAmount = Math.max(
        refundedAmount,
        extractRefundedAmountFromPaymentIntent(paymentIntent),
        charge ? (asNumber(charge.amount_refunded) ?? 0) : 0,
      );
    }

    return { invoice, invoiceId, paymentIntent, charge, refs, refundedAmount, requestId };
  }

  function mapInvoiceStatus(invoice: JsonRecord): OrderStatus {
    const status = asString(invoice.status);
    if (status === "paid") return "succeeded";
    if (status === "void") return "closed";
    if (status === "uncollectible") return "failed";
    return "pending";
  }

  return attachProviderMaxWebhookBodyBytes(
    {
      name: STRIPE_PROVIDER_NAME,
      capabilities: STRIPE_CAPABILITIES,

      async createCheckout(input: CreateCheckoutInput): Promise<CheckoutSession> {
        const mode = input.mode ?? "redirect";
        assertCheckoutModeSupported(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES, mode);

        const paymentType = validatePaymentType(input.paymentType, STRIPE_PROVIDER_NAME);
        const interval = validateBillingInterval(input.interval, STRIPE_PROVIDER_NAME);
        if (paymentType === "subscription") {
          assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        } else {
          assertCapability(
            STRIPE_PROVIDER_NAME,
            STRIPE_CAPABILITIES.oneTimePayment,
            "oneTimePayment",
          );
        }

        const orderId = trimString(input.orderId);
        if (!orderId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "orderId is required to create a Stripe checkout session.",
          });
        }

        const productId = trimString(input.productId);
        const validatedMoney =
          input.money !== undefined
            ? normalizeMoney(input.money, { provider: STRIPE_PROVIDER_NAME })
            : undefined;
        const subject = trimString(input.subject);

        if (!productId) {
          if (!validatedMoney) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "money is required when productId is not provided.",
            });
          }
          if (!subject) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "subject is required when productId is not provided.",
            });
          }
        }

        const successUrl = trimString(input.successUrl);
        if (!successUrl) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "successUrl is required for Stripe redirect checkout.",
          });
        }

        const quantity = validateQuantity(input.quantity, STRIPE_PROVIDER_NAME);
        const rawOptions = getProviderOptionsEntry(
          input.providerOptions,
          "stripe",
          STRIPE_PROVIDER_NAME,
        );
        if (rawOptions) {
          assertAllowedProviderOptionKeys(
            rawOptions,
            ALLOWED_STRIPE_CHECKOUT_OPTIONS,
            "stripe",
            STRIPE_PROVIDER_NAME,
          );
        }

        let trialDays: number | undefined;
        if (rawOptions?.trialDays !== undefined) {
          if (
            typeof rawOptions.trialDays !== "number" ||
            !Number.isSafeInteger(rawOptions.trialDays) ||
            rawOptions.trialDays <= 0
          ) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.trialDays must be a positive safe integer.",
            });
          }
          if (paymentType !== "subscription") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message:
                "providerOptions.stripe.trialDays is only supported for subscription checkouts.",
            });
          }
          trialDays = rawOptions.trialDays;
        }

        let allowPromotionCodes: boolean | undefined;
        if (rawOptions?.allowPromotionCodes !== undefined) {
          if (typeof rawOptions.allowPromotionCodes !== "boolean") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.allowPromotionCodes must be a boolean.",
            });
          }
          allowPromotionCodes = rawOptions.allowPromotionCodes;
        }

        let automaticTax: boolean | undefined;
        if (rawOptions?.automaticTax !== undefined) {
          if (typeof rawOptions.automaticTax !== "boolean") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.automaticTax must be a boolean.",
            });
          }
          automaticTax = rawOptions.automaticTax;
        }

        let invoiceCreation: boolean | undefined;
        if (rawOptions?.invoiceCreation !== undefined) {
          if (typeof rawOptions.invoiceCreation !== "boolean") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.invoiceCreation must be a boolean.",
            });
          }
          if (paymentType !== "one_time") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message:
                "providerOptions.stripe.invoiceCreation is only supported for one_time checkouts (subscriptions create invoices automatically).",
            });
          }
          invoiceCreation = rawOptions.invoiceCreation;
        }

        let locale: string | undefined;
        if (rawOptions?.locale !== undefined) {
          if (typeof rawOptions.locale !== "string") {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.locale must be a non-empty string.",
            });
          }
          locale = trimString(rawOptions.locale);
          if (!locale) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "providerOptions.stripe.locale must be a non-empty string.",
            });
          }
        }

        let checkoutIntegrationIdentifier = integrationIdentifier;
        if (rawOptions?.integrationIdentifier !== undefined) {
          checkoutIntegrationIdentifier = resolveIntegrationIdentifier(
            rawOptions.integrationIdentifier,
            "providerOptions.stripe.integrationIdentifier",
          );
        }

        const customerId = trimString(input.customerId);
        const customerEmail = trimString(input.customerEmail);
        const cancelUrl = trimString(input.cancelUrl);
        const description = trimString(input.description);
        const validatedMetadata = normalizeMetadata(input.metadata, STRIPE_PROVIDER_NAME);
        const metadata: Record<string, string> = {
          ...validatedMetadata,
          order_id: orderId,
        };

        const lineItem = productId
          ? { price: productId, quantity }
          : {
              price_data: {
                currency: validatedMoney!.currency.toLowerCase(),
                unit_amount: validatedMoney!.amount,
                product_data: {
                  name: subject!,
                  ...(description ? { description } : {}),
                },
                ...(paymentType === "subscription"
                  ? {
                      recurring: {
                        interval: interval ?? "month",
                      },
                    }
                  : {}),
              },
              quantity,
            };

        const params: Record<string, unknown> = {
          mode: paymentType === "subscription" ? "subscription" : "payment",
          success_url: successUrl,
          ...(cancelUrl ? { cancel_url: cancelUrl } : {}),
          client_reference_id: orderId,
          customer: customerId,
          customer_email: customerId ? undefined : customerEmail,
          line_items: [lineItem],
          metadata,
          integration_identifier: checkoutIntegrationIdentifier,
        };
        if (allowPromotionCodes !== undefined) {
          params.allow_promotion_codes = allowPromotionCodes;
        }
        if (automaticTax !== undefined) {
          params.automatic_tax = { enabled: automaticTax };
        }
        if (invoiceCreation !== undefined) {
          params.invoice_creation = { enabled: invoiceCreation };
        }
        if (locale) {
          params.locale = locale;
        }

        if (paymentType === "subscription") {
          params.subscription_data = {
            metadata,
            ...(trialDays !== undefined ? { trial_period_days: trialDays } : {}),
          };
        } else {
          params.payment_intent_data = { metadata };
        }

        if (input.expiresAt !== undefined) {
          const expDate =
            input.expiresAt instanceof Date ? input.expiresAt : new Date(input.expiresAt);
          const expSeconds = Math.floor(expDate.getTime() / 1000);
          if (!Number.isFinite(expSeconds) || expSeconds <= 0) {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: "Invalid expiresAt timestamp.",
            });
          }
          params.expires_at = expSeconds;
        }

        const idempotencyKey = resolveIdempotencyKey(
          input.idempotencyKey,
          `paykeel:checkout:${orderId}`,
        );
        const { data, requestId } = await requestStripe({
          method: "POST",
          path: "/v1/checkout/sessions",
          operation: "write",
          params,
          idempotencyKey,
        });

        const sessionId = asString(data.id);
        const checkoutUrl = asString(data.url);
        if (!sessionId || !checkoutUrl) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe checkout session response did not include id or url.",
            raw: data,
          });
        }

        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId,
          providerOrderId: sessionId,
          mode,
          checkoutUrl,
          expiresAt: unixSecondsToIso(data.expires_at),
          ...(requestId ? { requestId } : {}),
          raw: data,
        };
      },

      async getOrder(input: GetOrderInput): Promise<PaymentOrder> {
        const id = trimString(input.providerOrderId);
        if (!id) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message:
              "providerOrderId (cs_..., pi_..., or in_...) is required for Stripe getOrder().",
          });
        }
        const fallbackOrderId = trimString(input.orderId);

        if (id.startsWith("pi_")) {
          const { data: pi, requestId } = await requestStripe({
            method: "GET",
            path: `/v1/payment_intents/${encodeURIComponent(id)}?expand[]=latest_charge`,
            operation: "read",
          });
          const metadata = toStringRecord(pi.metadata);
          const amount = asNumber(pi.amount) ?? 0;
          const refundedAmount = extractRefundedAmountFromPaymentIntent(pi);
          const currency = normalizeCurrency(asString(pi.currency) ?? "USD", STRIPE_PROVIDER_NAME);
          let baseStatus: OrderStatus = "pending";
          if (pi.status === "succeeded") baseStatus = "succeeded";
          else if (pi.status === "canceled") baseStatus = "closed";
          else if (pi.status === "requires_payment_method" && pi.last_payment_error) {
            baseStatus = "failed";
          }

          const status = applyRefundOrderStatus(baseStatus, amount, refundedAmount);
          return {
            provider: STRIPE_PROVIDER_NAME,
            orderId: metadata.order_id ?? metadata.orderId ?? fallbackOrderId ?? id,
            providerOrderId: asString(pi.id) ?? id,
            status,
            money: { amount, currency },
            refundedAmount,
            paidAt: baseStatus === "succeeded" ? extractPaidAtFromPaymentIntent(pi) : undefined,
            customerId: stringOrId(pi.customer),
            metadata,
            ...(requestId ? { requestId } : {}),
            raw: pi,
          };
        }

        if (id.startsWith("in_")) {
          const resolved = await resolveInvoicePayment(id);
          const invoice = resolved.invoice;
          if (!invoice) {
            throw new PaymentError({
              code: "provider_error",
              provider: STRIPE_PROVIDER_NAME,
              requestId: resolved.requestId,
              message: `Stripe invoice "${id}" response did not include invoice data.`,
            });
          }
          const metadata = toStringRecord(invoice.metadata);
          const parent = isRecord(invoice.parent) ? invoice.parent : undefined;
          const parentSubDetails =
            parent && isRecord(parent.subscription_details)
              ? parent.subscription_details
              : undefined;
          const subDetailsMeta = toStringRecord(parentSubDetails?.metadata);
          const mergedMetadata = { ...subDetailsMeta, ...metadata };

          let baseStatus = mapInvoiceStatus(invoice);
          if (baseStatus === "pending" && resolved.paymentIntent?.status === "canceled") {
            baseStatus = "closed";
          } else if (
            baseStatus === "pending" &&
            resolved.paymentIntent?.status === "requires_payment_method" &&
            resolved.paymentIntent.last_payment_error
          ) {
            baseStatus = "failed";
          }

          const amount =
            baseStatus === "succeeded"
              ? (asNumber(invoice.amount_paid) ??
                asNumber(invoice.total) ??
                asNumber(invoice.amount_due) ??
                asNumber(invoice.subtotal) ??
                asNumber(invoice.amount) ??
                0)
              : (asNumber(invoice.amount_due) ??
                asNumber(invoice.total) ??
                asNumber(invoice.subtotal) ??
                asNumber(invoice.amount_paid) ??
                asNumber(invoice.amount) ??
                0);
          const refundedAmount = Math.max(
            resolved.refundedAmount,
            extractRefundedAmountFromInvoice(invoice),
          );
          const currency = normalizeCurrency(
            asString(invoice.currency) ?? asString(resolved.paymentIntent?.currency) ?? "USD",
            STRIPE_PROVIDER_NAME,
          );

          return {
            provider: STRIPE_PROVIDER_NAME,
            orderId: mergedMetadata.order_id ?? mergedMetadata.orderId ?? fallbackOrderId ?? id,
            providerOrderId: asString(invoice.id) ?? id,
            status: applyRefundOrderStatus(baseStatus, amount, refundedAmount),
            money: { amount, currency },
            refundedAmount,
            paidAt:
              baseStatus === "succeeded"
                ? (extractPaidAtFromInvoice(invoice) ??
                  extractPaidAtFromPaymentIntent(resolved.paymentIntent))
                : undefined,
            customerId:
              stringOrId(invoice.customer) ?? stringOrId(resolved.paymentIntent?.customer),
            subscriptionId: extractInvoiceSubscriptionId(invoice),
            metadata: mergedMetadata,
            ...(resolved.requestId ? { requestId: resolved.requestId } : {}),
            raw: invoice,
          };
        }

        if (!id.startsWith("cs_")) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: `Invalid Stripe providerOrderId "${id}". Expected cs_..., pi_..., or in_... identifier.`,
          });
        }

        const { data: session, requestId } = await requestStripe({
          method: "GET",
          path: `/v1/checkout/sessions/${encodeURIComponent(id)}?expand[]=payment_intent.latest_charge&expand[]=invoice`,
          operation: "read",
        });

        const metadata = toStringRecord(session.metadata);
        const paymentIntent = isRecord(session.payment_intent) ? session.payment_intent : undefined;
        const inlineInvoice = isRecord(session.invoice) ? session.invoice : undefined;
        const invoicePayment =
          !paymentIntent && session.invoice !== undefined && session.invoice !== null
            ? await resolveInvoicePayment(session.invoice)
            : undefined;
        const effectiveInvoice = invoicePayment?.invoice ?? inlineInvoice;
        const effectivePi = paymentIntent ?? invoicePayment?.paymentIntent;
        const paymentStatus = asString(session.payment_status);
        const sessionStatus = asString(session.status);

        let baseStatus: OrderStatus = "pending";
        if (paymentStatus === "paid" || paymentStatus === "no_payment_required") {
          baseStatus = "succeeded";
        } else if (sessionStatus === "expired" || effectivePi?.status === "canceled") {
          baseStatus = "closed";
        } else if (
          effectivePi?.status === "requires_payment_method" &&
          effectivePi.last_payment_error
        ) {
          baseStatus = "failed";
        }

        const amount =
          asNumber(session.amount_total) ??
          asNumber(effectivePi?.amount) ??
          (effectiveInvoice ? asNumber(effectiveInvoice.amount_paid) : undefined) ??
          0;
        const refundedAmount = Math.max(
          extractRefundedAmountFromPaymentIntent(effectivePi),
          invoicePayment?.refundedAmount ?? 0,
          extractRefundedAmountFromInvoice(effectiveInvoice),
        );
        const status = applyRefundOrderStatus(baseStatus, amount, refundedAmount);
        const currency = normalizeCurrency(
          asString(session.currency) ??
            asString(effectivePi?.currency) ??
            asString(effectiveInvoice?.currency) ??
            "USD",
          STRIPE_PROVIDER_NAME,
        );
        const effectiveRequestId = requestId ?? invoicePayment?.requestId;

        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId:
            metadata.order_id ??
            metadata.orderId ??
            asString(session.client_reference_id) ??
            fallbackOrderId ??
            id,
          providerOrderId: asString(session.id) ?? id,
          status,
          money: { amount, currency },
          refundedAmount,
          paidAt:
            baseStatus === "succeeded"
              ? (extractPaidAtFromPaymentIntent(effectivePi) ??
                extractPaidAtFromInvoice(effectiveInvoice))
              : undefined,
          customerId: stringOrId(session.customer) ?? stringOrId(effectiveInvoice?.customer),
          subscriptionId:
            stringOrId(session.subscription) ?? extractInvoiceSubscriptionId(effectiveInvoice),
          metadata,
          ...(effectiveRequestId ? { requestId: effectiveRequestId } : {}),
          raw: session,
        };
      },

      async closeOrder(input: CloseOrderInput): Promise<CloseOrderResult> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.closeOrder, "closeOrder");
        const id = trimString(input.providerOrderId);
        if (!id) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "providerOrderId (cs_... or pi_...) is required for Stripe closeOrder().",
          });
        }
        const fallbackOrderId = trimString(input.orderId);
        const idempotencyKey = resolveIdempotencyKey(
          input.idempotencyKey,
          `paykeel:closeOrder:${id}`,
        );

        if (id.startsWith("pi_")) {
          const { data, requestId } = await requestStripe({
            method: "POST",
            path: `/v1/payment_intents/${encodeURIComponent(id)}/cancel`,
            operation: "write",
            idempotencyKey,
          });
          const metadata = toStringRecord(data.metadata);
          return {
            provider: STRIPE_PROVIDER_NAME,
            orderId: fallbackOrderId ?? metadata.order_id ?? metadata.orderId,
            providerOrderId: asString(data.id) ?? id,
            closed: data.status === "canceled",
            ...(requestId ? { requestId } : {}),
            raw: data,
          };
        }

        if (!id.startsWith("cs_")) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: `Invalid Stripe closeOrder target "${id}". Expected cs_... or pi_... identifier.`,
          });
        }

        const { data, requestId } = await requestStripe({
          method: "POST",
          path: `/v1/checkout/sessions/${encodeURIComponent(id)}/expire`,
          operation: "write",
          idempotencyKey,
        });
        const metadata = toStringRecord(data.metadata);

        return {
          provider: STRIPE_PROVIDER_NAME,
          orderId:
            fallbackOrderId ??
            metadata.order_id ??
            metadata.orderId ??
            asString(data.client_reference_id),
          providerOrderId: asString(data.id) ?? id,
          closed: data.status === "expired",
          ...(requestId ? { requestId } : {}),
          raw: data,
        };
      },

      async refund(input: RefundInput): Promise<RefundResult> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
        const { amount, currency } = normalizeMoney(input.money, {
          provider: STRIPE_PROVIDER_NAME,
        });

        const refundId = trimString(input.refundId);
        if (!refundId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "refundId is required for idempotent Stripe refunds.",
          });
        }
        const originalTargetId = trimString(input.providerOrderId);
        let targetId = originalTargetId;
        if (!targetId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message:
              "providerOrderId (pi_..., ch_..., cs_..., or in_...) is required for Stripe refund().",
          });
        }

        let resolvedOrderId = trimString(input.orderId);
        if (targetId.startsWith("cs_")) {
          const { data: session } = await requestStripe({
            method: "GET",
            path: `/v1/checkout/sessions/${encodeURIComponent(targetId)}`,
            operation: "read",
          });
          const resolvedPi = stringOrId(session.payment_intent);
          if (resolvedPi) {
            if (!resolvedOrderId) {
              const sessionMeta = toStringRecord(session.metadata);
              resolvedOrderId =
                sessionMeta.order_id ??
                sessionMeta.orderId ??
                asString(session.client_reference_id);
            }
            targetId = resolvedPi;
          } else if (session.invoice !== undefined && session.invoice !== null) {
            const resolvedInvoice = await resolveInvoicePayment(session.invoice, {
              resolvePaymentDetails: false,
            });
            if (!resolvedOrderId) {
              const sessionMeta = toStringRecord(session.metadata);
              const invoiceMeta = resolvedInvoice.invoice
                ? toStringRecord(resolvedInvoice.invoice.metadata)
                : {};
              resolvedOrderId =
                sessionMeta.order_id ??
                sessionMeta.orderId ??
                invoiceMeta.order_id ??
                invoiceMeta.orderId ??
                asString(session.client_reference_id);
            }
            if (resolvedInvoice.refs.paymentIntentId) {
              targetId = resolvedInvoice.refs.paymentIntentId;
            } else if (resolvedInvoice.refs.chargeId) {
              targetId = resolvedInvoice.refs.chargeId;
            } else {
              throw new PaymentError({
                code: "validation",
                provider: STRIPE_PROVIDER_NAME,
                message: `Checkout session "${originalTargetId}" does not have an associated settled payment_intent or charge to refund.`,
              });
            }
          } else {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: `Checkout session "${originalTargetId}" does not have an associated settled payment_intent or charge to refund.`,
            });
          }
        } else if (targetId.startsWith("in_")) {
          const resolvedInvoice = await resolveInvoicePayment(targetId, {
            resolvePaymentDetails: false,
          });
          if (!resolvedOrderId && resolvedInvoice.invoice) {
            const invoiceMeta = toStringRecord(resolvedInvoice.invoice.metadata);
            resolvedOrderId = invoiceMeta.order_id ?? invoiceMeta.orderId;
          }
          if (resolvedInvoice.refs.paymentIntentId) {
            targetId = resolvedInvoice.refs.paymentIntentId;
          } else if (resolvedInvoice.refs.chargeId) {
            targetId = resolvedInvoice.refs.chargeId;
          } else {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: `Invoice "${originalTargetId}" does not have an associated settled payment_intent or charge to refund.`,
            });
          }
        } else if (!targetId.startsWith("pi_") && !targetId.startsWith("ch_")) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: `Invalid Stripe refund target "${targetId}". Expected pi_..., ch_..., cs_..., or in_... identifier.`,
          });
        }

        const validatedRefundMetadata = normalizeMetadata(input.metadata, STRIPE_PROVIDER_NAME);
        const params: Record<string, unknown> = {
          amount,
          reason: mapStripeRefundReason(trimString(input.reason)),
          metadata: {
            ...validatedRefundMetadata,
            refund_id: refundId,
            ...(resolvedOrderId ? { order_id: resolvedOrderId } : {}),
          },
        };

        if (targetId.startsWith("ch_")) {
          params.charge = targetId;
        } else {
          params.payment_intent = targetId;
        }

        const idempotencyKey = resolveIdempotencyKey(
          input.idempotencyKey,
          `paykeel:refund:${refundId}`,
        );
        const { data, requestId } = await requestStripe({
          method: "POST",
          path: "/v1/refunds",
          operation: "write",
          params,
          idempotencyKey,
        });

        const providerRefundId = asString(data.id);
        if (!providerRefundId) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe refund response did not include an id.",
            raw: data,
          });
        }

        return {
          provider: STRIPE_PROVIDER_NAME,
          refundId,
          providerRefundId,
          orderId: resolvedOrderId,
          providerOrderId: stringOrId(data.payment_intent) ?? stringOrId(data.charge) ?? targetId,
          status: mapStripeRefundStatus(data.status),
          money: {
            amount: asNumber(data.amount) ?? amount,
            currency: normalizeCurrency(asString(data.currency) ?? currency, STRIPE_PROVIDER_NAME),
          },
          ...(requestId ? { requestId } : {}),
          raw: data,
        };
      },

      async getRefund(input: GetRefundInput): Promise<RefundResult> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.refund, "refund");
        const providerRefundId = trimString(input.providerRefundId);
        if (!providerRefundId?.startsWith("re_")) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "providerRefundId (re_...) is required for Stripe getRefund().",
          });
        }

        const { data, requestId } = await requestStripe({
          method: "GET",
          path: `/v1/refunds/${encodeURIComponent(providerRefundId)}`,
          operation: "read",
        });

        const metadata = toStringRecord(data.metadata);
        return {
          provider: STRIPE_PROVIDER_NAME,
          refundId:
            metadata.refund_id ??
            metadata.refundId ??
            trimString(input.refundId) ??
            providerRefundId,
          providerRefundId: asString(data.id) ?? providerRefundId,
          orderId: metadata.order_id ?? metadata.orderId ?? trimString(input.orderId),
          providerOrderId: stringOrId(data.payment_intent) ?? stringOrId(data.charge),
          status: mapStripeRefundStatus(data.status),
          money: {
            amount: asNumber(data.amount) ?? 0,
            currency: normalizeCurrency(asString(data.currency) ?? "USD", STRIPE_PROVIDER_NAME),
          },
          ...(requestId ? { requestId } : {}),
          raw: data,
        };
      },

      async getSubscription(input: GetSubscriptionInput): Promise<Subscription> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionId is required for Stripe getSubscription().",
          });
        }
        const { data, requestId } = await requestStripe({
          method: "GET",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
          operation: "read",
        });
        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe getSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data, requestId);
      },

      async cancelSubscription(input: CancelSubscriptionInput): Promise<Subscription> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionId is required for Stripe cancelSubscription().",
          });
        }
        const cancelAtPeriodEnd = Boolean(input.cancelAtPeriodEnd);
        const idempotencyKey = validateIdempotencyKey(input.idempotencyKey, STRIPE_PROVIDER_NAME);

        const { data, requestId } = cancelAtPeriodEnd
          ? await requestStripe({
              method: "POST",
              path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
              operation: "write",
              params: { cancel_at_period_end: true },
              idempotencyKey,
            })
          : await requestStripe({
              method: "DELETE",
              path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
              operation: "write",
              idempotencyKey,
            });

        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe cancelSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data, requestId);
      },

      async resumeSubscription(input: ResumeSubscriptionInput): Promise<Subscription> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionId is required for Stripe resumeSubscription().",
          });
        }
        const idempotencyKey = validateIdempotencyKey(input.idempotencyKey, STRIPE_PROVIDER_NAME);

        const { data, requestId } = await requestStripe({
          method: "POST",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
          operation: "write",
          params: { cancel_at_period_end: false },
          idempotencyKey,
        });

        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe resumeSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data, requestId);
      },

      async updateSubscription(input: UpdateSubscriptionInput): Promise<Subscription> {
        assertCapability(STRIPE_PROVIDER_NAME, STRIPE_CAPABILITIES.subscription, "subscription");
        const subId = trimString(input.subscriptionId);
        if (!subId) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionId is required for Stripe updateSubscription().",
          });
        }

        if (input.productId !== undefined && trimString(input.productId) === undefined) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "productId must be a non-empty string when provided.",
          });
        }
        const productId = trimString(input.productId);

        const quantity =
          input.quantity !== undefined
            ? validateQuantity(input.quantity, STRIPE_PROVIDER_NAME)
            : undefined;

        if (
          input.subscriptionItemId !== undefined &&
          trimString(input.subscriptionItemId) === undefined
        ) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "subscriptionItemId must be a non-empty string when provided.",
          });
        }
        const explicitItemId = trimString(input.subscriptionItemId);

        const metadata = normalizeMetadata(input.metadata, STRIPE_PROVIDER_NAME);

        let prorationBehavior: ProrationBehavior | undefined;
        if (input.prorationBehavior !== undefined) {
          if (
            input.prorationBehavior === "create_prorations" ||
            input.prorationBehavior === "always_invoice" ||
            input.prorationBehavior === "none"
          ) {
            prorationBehavior = input.prorationBehavior;
          } else {
            throw new PaymentError({
              code: "validation",
              provider: STRIPE_PROVIDER_NAME,
              message: `Invalid prorationBehavior "${String(input.prorationBehavior)}". Expected "create_prorations", "always_invoice", or "none".`,
            });
          }
        }

        const idempotencyKey = validateIdempotencyKey(input.idempotencyKey, STRIPE_PROVIDER_NAME);

        if (productId === undefined && quantity === undefined && metadata === undefined) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message:
              "At least one of productId, quantity, or metadata is required for Stripe updateSubscription().",
          });
        }

        let itemId: string | undefined;
        if (productId !== undefined || quantity !== undefined) {
          itemId = explicitItemId;
          if (!itemId) {
            const { data: currentSub, requestId: getReqId } = await requestStripe({
              method: "GET",
              path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
              operation: "read",
            });
            const rawItems =
              isRecord(currentSub.items) && Array.isArray(currentSub.items.data)
                ? currentSub.items.data
                : [];
            if (rawItems.length === 0) {
              throw new PaymentError({
                code: "provider_error",
                provider: STRIPE_PROVIDER_NAME,
                requestId: getReqId,
                message: `Stripe subscription "${subId}" has no subscription items to update.`,
                raw: currentSub,
              });
            }
            if (rawItems.length > 1) {
              throw new PaymentError({
                code: "validation",
                provider: STRIPE_PROVIDER_NAME,
                requestId: getReqId,
                message: `Stripe subscription "${subId}" has multiple subscription items (${rawItems.length}); pass subscriptionItemId explicitly to avoid updating the wrong item.`,
              });
            }
            const firstItem = isRecord(rawItems[0]) ? rawItems[0] : undefined;
            const resolvedId = asString(firstItem?.id);
            if (!resolvedId) {
              throw new PaymentError({
                code: "provider_error",
                provider: STRIPE_PROVIDER_NAME,
                requestId: getReqId,
                message: `Stripe subscription "${subId}" item did not include a valid id.`,
                raw: currentSub,
              });
            }
            itemId = resolvedId;
          }
        }

        const params: Record<string, unknown> = {};
        if (itemId) {
          params.items = [
            {
              id: itemId,
              ...(productId !== undefined ? { price: productId } : {}),
              ...(quantity !== undefined ? { quantity } : {}),
            },
          ];
        }
        if (prorationBehavior !== undefined) {
          params.proration_behavior = prorationBehavior;
        }
        if (metadata !== undefined) {
          params.metadata = metadata;
        }

        const { data, requestId } = await requestStripe({
          method: "POST",
          path: `/v1/subscriptions/${encodeURIComponent(subId)}`,
          operation: "write",
          params,
          idempotencyKey,
        });

        if (!asString(data.id)) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe updateSubscription response did not include an id.",
            raw: data,
          });
        }
        return normalizeStripeSubscription(data, requestId);
      },

      async createPortalSession(input: CreatePortalSessionInput): Promise<PortalSession> {
        assertCapability(
          STRIPE_PROVIDER_NAME,
          STRIPE_CAPABILITIES.customerPortal,
          "customerPortal",
        );
        const customerId = trimString(input.customerId);
        const returnUrl = trimString(input.returnUrl);
        if (!customerId || !returnUrl) {
          throw new PaymentError({
            code: "validation",
            provider: STRIPE_PROVIDER_NAME,
            message: "customerId and returnUrl are required for Stripe createPortalSession().",
          });
        }
        const idempotencyKey = validateIdempotencyKey(input.idempotencyKey, STRIPE_PROVIDER_NAME);

        const { data, requestId } = await requestStripe({
          method: "POST",
          path: "/v1/billing_portal/sessions",
          operation: "write",
          params: {
            customer: customerId,
            return_url: returnUrl,
          },
          idempotencyKey,
        });

        const url = asString(data.url);
        if (!url) {
          throw new PaymentError({
            code: "provider_error",
            provider: STRIPE_PROVIDER_NAME,
            requestId,
            message: "Stripe billing portal session response did not include a URL.",
            raw: data,
          });
        }

        return {
          provider: STRIPE_PROVIDER_NAME,
          url,
          ...(requestId ? { requestId } : {}),
          raw: data,
        };
      },

      async verifyAndParseWebhook(input: WebhookInput): Promise<NormalizedWebhookEvent> {
        return verifyAndParseStripeWebhook(input, {
          webhookSecrets,
          webhookToleranceSeconds,
          maxWebhookBodyBytes,
          expectedMode,
          nowFn,
          cryptoStore,
        });
      },
    },
    maxWebhookBodyBytes,
  );
}
