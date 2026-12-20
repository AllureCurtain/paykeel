import { PaymentError } from "./errors.js";

/**
 * Monetary value always represented in integer minor currency units
 * (e.g. `100` for $1.00 USD or ¥1.00 CNY).
 */
export interface Money {
  readonly amount: number;
  readonly currency: string;
}

const ISO_CURRENCY_RE = /^[A-Z]{3}$/;

/**
 * ISO 4217 currencies whose minor unit exponent differs from the common 2-decimal default.
 *
 * - 0-decimal: `BIF CLP DJF GNF ISK JPY KMF KRW PYG RWF UGX UYI VND VUV XAF XOF XPF`
 * - 3-decimal: `BHD IQD JOD KWD LYD OMR TND`
 * - 4-decimal: `CLF UYW`
 *
 * Examples:
 * - `USD`/`CNY`/`EUR` (exponent 2): `100` minor units = `$1.00` / `¥1.00` / `€1.00`.
 * - `JPY`/`KRW`/`VND` (exponent 0): `100` minor units = `¥100` / `₩100` / `₫100` (NOT 1.00).
 * - `KWD`/`BHD`/`OMR` (exponent 3): `1000` minor units = `1.000 KWD` / `0.100 BHD` / `0.100 OMR`.
 *
 * Paykeel always expects integer minor units exactly as defined by ISO 4217 / Stripe; use
 * {@link getCurrencyExponent} when converting human-readable prices.
 */
export const CURRENCY_EXPONENTS: Readonly<Record<string, number>> = Object.freeze({
  // 0-decimal
  BIF: 0,
  CLP: 0,
  DJF: 0,
  GNF: 0,
  ISK: 0,
  JPY: 0,
  KMF: 0,
  KRW: 0,
  PYG: 0,
  RWF: 0,
  UGX: 0,
  UYI: 0,
  VND: 0,
  VUV: 0,
  XAF: 0,
  XOF: 0,
  XPF: 0,
  // 3-decimal
  BHD: 3,
  IQD: 3,
  JOD: 3,
  KWD: 3,
  LYD: 3,
  OMR: 3,
  TND: 3,
  // 4-decimal (Stripe "special" minor units)
  CLF: 4,
  UYW: 4,
});

/**
 * Returns the number of decimal digits in one major unit of `currency` (e.g. `2` for USD/CNY,
 * `0` for JPY/KRW/VND, `3` for KWD/BHD/OMR).
 */
export function getCurrencyExponent(currency: string, provider?: string): number {
  const normalized = normalizeCurrency(currency, provider);
  return CURRENCY_EXPONENTS[normalized] ?? 2;
}

export function normalizeCurrency(currency: string, provider?: string): string {
  if (typeof currency !== "string") {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Currency must be a 3-letter ISO 4217 string.",
    });
  }
  const normalized = currency.trim().toUpperCase();
  if (!ISO_CURRENCY_RE.test(normalized)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ISO 4217 currency code "${currency}". Expected a 3-letter alphabetic code such as "USD" or "CNY".`,
    });
  }
  return normalized;
}

export interface AssertAmountOptions {
  allowZero?: boolean;
  fieldName?: string;
  provider?: string;
}

export function assertMinorUnitAmount(amount: number, options: AssertAmountOptions = {}): number {
  const { allowZero = false, fieldName = "amount", provider } = options;

  if (typeof amount !== "number" || !Number.isSafeInteger(amount)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} (${String(amount)}): must be a safe integer in minor currency units (cents / fen). Floating-point numbers are forbidden.`,
    });
  }

  if (allowZero ? amount < 0 : amount <= 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} (${amount}): must be ${allowZero ? "greater than or equal to 0" : "a positive integer greater than 0"}.`,
    });
  }

  return amount;
}

export function normalizeMoney(money: Money, options: AssertAmountOptions = {}): Money {
  if (!money || typeof money !== "object") {
    throw new PaymentError({
      code: "validation",
      provider: options.provider,
      message: "Money object { amount, currency } is required.",
    });
  }
  return {
    amount: assertMinorUnitAmount(money.amount, options),
    currency: normalizeCurrency(money.currency, options.provider),
  };
}
