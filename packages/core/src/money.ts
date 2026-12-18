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
