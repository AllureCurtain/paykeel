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

const MAJOR_AMOUNT_RE = /^[+-]?\d+(?:\.\d+)?$/;
const MAX_SAFE_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Parses a human-readable major-unit decimal string (e.g. `"19.90"` for USD, `"1000"` for JPY,
 * `"1.250"` for KWD) into an exact integer minor-unit {@link Money} object without using
 * floating-point arithmetic.
 */
export function parseMoney(
  majorAmount: string,
  currency: string,
  options: AssertAmountOptions = {},
): Money {
  const { allowZero = false, fieldName = "amount", provider } = options;

  if (typeof majorAmount !== "string") {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName}: major-unit amount must be a decimal string.`,
    });
  }

  const trimmed = majorAmount.trim();
  if (!MAJOR_AMOUNT_RE.test(trimmed)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} ("${majorAmount}"): expected a plain decimal string (e.g. "19.90") without commas, currency symbols, or scientific notation.`,
    });
  }

  const normalizedCurrency = normalizeCurrency(currency, provider);
  const exponent = getCurrencyExponent(normalizedCurrency, provider);

  const isNegative = trimmed.startsWith("-");
  const unsigned = isNegative || trimmed.startsWith("+") ? trimmed.slice(1) : trimmed;
  const dotIndex = unsigned.indexOf(".");
  const integerPart = dotIndex === -1 ? unsigned : unsigned.slice(0, dotIndex);
  const fractionPart = dotIndex === -1 ? "" : unsigned.slice(dotIndex + 1);

  if (fractionPart.length > exponent) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} ("${majorAmount}"): ${normalizedCurrency} supports at most ${exponent} decimal place${exponent === 1 ? "" : "s"}, got ${fractionPart.length}.`,
    });
  }

  const paddedFraction = exponent === 0 ? "" : fractionPart.padEnd(exponent, "0");
  const unsignedMinor = BigInt(`${integerPart}${paddedFraction}`);

  if (isNegative && unsignedMinor > 0n) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} ("${majorAmount}"): must be ${allowZero ? "greater than or equal to 0" : "a positive amount greater than 0"}.`,
    });
  }

  if (unsignedMinor > MAX_SAFE_BIGINT) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid ${fieldName} ("${majorAmount}"): minor-unit value exceeds Number.MAX_SAFE_INTEGER.`,
    });
  }

  const amount = assertMinorUnitAmount(Number(unsignedMinor), options);
  return {
    amount,
    currency: normalizedCurrency,
  };
}

/**
 * Formats an integer minor-unit {@link Money} value into a canonical major-unit decimal string
 * using pure integer string math (e.g. `{ amount: 1990, currency: "USD" }` -> `"19.90"`,
 * `{ amount: 100, currency: "JPY" }` -> `"100"`, `{ amount: 50, currency: "KWD" }` -> `"0.050"`).
 */
export function formatMinorUnits(money: Money, options: AssertAmountOptions = {}): string {
  const normalized = normalizeMoney(money, options);
  const exponent = getCurrencyExponent(normalized.currency, options.provider);
  const digits = String(normalized.amount);

  if (exponent === 0) {
    return digits;
  }

  const padded = digits.padStart(exponent + 1, "0");
  const splitIndex = padded.length - exponent;
  return `${padded.slice(0, splitIndex)}.${padded.slice(splitIndex)}`;
}

export interface FormatMoneyOptions {
  locale?: string;
  currencyDisplay?: "symbol" | "narrowSymbol" | "code" | "name";
  allowZero?: boolean;
  provider?: string;
}

/**
 * Formats an integer minor-unit {@link Money} value into a localized currency display string
 * using Web Standard `Intl.NumberFormat` while preserving exact decimal digits.
 */
export function formatMoney(money: Money, options: FormatMoneyOptions = {}): string {
  const normalized = normalizeMoney(money, {
    allowZero: options.allowZero,
    provider: options.provider,
  });
  const exponent = getCurrencyExponent(normalized.currency, options.provider);
  const decimalString = formatMinorUnits(normalized, {
    allowZero: options.allowZero,
    provider: options.provider,
  });

  const formatter = new Intl.NumberFormat(options.locale ?? "en-US", {
    style: "currency",
    currency: normalized.currency,
    currencyDisplay: options.currencyDisplay,
    minimumFractionDigits: exponent,
    maximumFractionDigits: exponent,
  });

  return formatter.format(decimalString as unknown as number);
}
