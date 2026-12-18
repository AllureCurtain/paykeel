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

export interface PaymentErrorInit {
  code: PaymentErrorCode;
  message: string;
  provider?: string;
  statusCode?: number;
  providerCode?: string;
  /**
   * True when a mutating operation (createCheckout, refund, closeOrder, cancelSubscription)
   * failed due to a network timeout or transport drop where upstream execution state is unknown.
   * Callers MUST reconcile via `getOrder` / `getSubscription` before retrying.
   */
  isWriteUnknown?: boolean;
  raw?: unknown;
  cause?: unknown;
}

export class PaymentError extends Error {
  readonly code: PaymentErrorCode;
  readonly provider?: string;
  readonly statusCode?: number;
  readonly providerCode?: string;
  readonly isWriteUnknown: boolean;
  readonly raw?: unknown;

  constructor(init: PaymentErrorInit) {
    super(init.message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = "PaymentError";
    this.code = init.code;
    this.provider = init.provider;
    this.statusCode = init.statusCode;
    this.providerCode = init.providerCode;
    this.isWriteUnknown = Boolean(init.isWriteUnknown);
    this.raw = init.raw;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isPaymentError(value: unknown): value is PaymentError {
  return value instanceof PaymentError;
}
