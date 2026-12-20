export const PAYMENT_ERROR_CODES = [
  "unauthorized",
  "forbidden",
  "validation",
  "unsupported",
  "not_found",
  "conflict",
  "rate_limited",
  "signature_invalid",
  "provider_error",
  "network_error",
] as const;

export type PaymentErrorCode = (typeof PAYMENT_ERROR_CODES)[number];

/**
 * Cross-realm / dual-package brand symbol so `isPaymentError()` remains reliable even if a
 * bundler or monorepo loads multiple copies of `@paykeel/core`.
 */
const PAYMENT_ERROR_BRAND = Symbol.for("paykeel.PaymentError");

export interface PaymentErrorInit {
  code: PaymentErrorCode;
  message: string;
  provider?: string;
  statusCode?: number;
  providerCode?: string;
  /**
   * Upstream request/trace identifier exposed by the provider (e.g. `Stripe-Request-Id`,
   * `Wechatpay-Request-Id`, `Alipay-Trace-Id`). Include this when contacting provider support.
   */
  requestId?: string;
  /**
   * True when a mutating operation (createCheckout, refund, closeOrder, cancelSubscription)
   * failed due to a network timeout or transport drop where upstream execution state is unknown.
   * Callers MUST reconcile via `getOrder` / `getSubscription` before retrying.
   */
  isWriteUnknown?: boolean;
  raw?: unknown;
  cause?: unknown;
}

export interface SerializedPaymentError {
  name: "PaymentError";
  code: PaymentErrorCode;
  message: string;
  provider?: string;
  statusCode?: number;
  providerCode?: string;
  requestId?: string;
  isWriteUnknown: boolean;
}

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly provider?: string;
  readonly statusCode?: number;
  readonly providerCode?: string;
  readonly requestId?: string;
  readonly isWriteUnknown: boolean;
  /**
   * Raw upstream payload or response metadata for debugging. Intentionally excluded from
   * `toJSON()` so logging `JSON.stringify(err)` cannot leak sensitive provider bodies.
   */
  readonly raw?: unknown;

  constructor(init: PaymentErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "PaymentError";
    this.code = init.code;
    this.provider = init.provider;
    this.statusCode = init.statusCode;
    this.providerCode = init.providerCode;
    this.requestId = init.requestId;
    this.isWriteUnknown = Boolean(init.isWriteUnknown);
    this.raw = init.raw;
    Object.defineProperty(this, PAYMENT_ERROR_BRAND, {
      value: true,
      enumerable: false,
      configurable: false,
      writable: false,
    });
    Object.setPrototypeOf(this, new.target.prototype);
  }

  /**
   * Log-safe JSON representation. `raw` is deliberately omitted; read `err.raw` explicitly when
   * debugging. Undefined optional fields are preserved so serializers can drop them cleanly.
   */
  toJSON(): SerializedPaymentError {
    return {
      name: "PaymentError",
      code: this.code,
      message: this.message,
      provider: this.provider,
      statusCode: this.statusCode,
      providerCode: this.providerCode,
      requestId: this.requestId,
      isWriteUnknown: this.isWriteUnknown,
    };
  }
}

export function isPaymentError(value: unknown): value is PaymentError {
  if (value instanceof PaymentError) {
    return true;
  }
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const candidate = value as Record<PropertyKey, unknown>;
  return (
    candidate[PAYMENT_ERROR_BRAND] === true &&
    typeof candidate.code === "string" &&
    typeof candidate.message === "string"
  );
}
