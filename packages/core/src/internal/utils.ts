import { PaymentError } from "../errors.js";
import type { BillingInterval, PaymentIntentType } from "../types.js";

const textEncoder = new TextEncoder();

export type JsonRecord = Record<string, unknown>;

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const PROVIDER_MAX_WEBHOOK_BODY_BYTES_SYMBOL = Symbol.for("paykeel.maxWebhookBodyBytes");
const WEBHOOK_SIZE_CHECKED_SYMBOL = Symbol.for("paykeel.webhookSizeChecked");

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function trimString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Normalizes a secret or public-key input accepting either a single non-empty string or a
 * non-empty array of strings for zero-downtime key rotation. Deduplicates entries while
 * preserving primary-first ordering (`result[0]` is always the primary active key).
 */
export function normalizeSecretList(
  value: unknown,
  fieldLabel: string,
  provider: string,
): readonly string[] {
  if (typeof value === "string") {
    const trimmed = trimString(value);
    if (!trimmed) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `${fieldLabel} is required.`,
      });
    }
    return Object.freeze([trimmed]);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `${fieldLabel} must contain at least one non-empty value.`,
      });
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (let index = 0; index < value.length; index += 1) {
      const entry = trimString(value[index]);
      if (!entry) {
        throw new PaymentError({
          code: "validation",
          provider,
          message: `${fieldLabel}[${index}] must be a non-empty string.`,
        });
      }
      if (!seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
    return Object.freeze(out);
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: `${fieldLabel} is required.`,
  });
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function stringOrId(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) return value;
  if (isRecord(value) && typeof value.id === "string" && value.id.length > 0) {
    return value.id;
  }
  return undefined;
}

export function toStringRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === "string") {
      out[k] = v;
    } else if (typeof v === "number" || typeof v === "boolean") {
      out[k] = String(v);
    }
  }
  return out;
}

/**
 * Strictly validates caller-supplied `metadata` at runtime so non-objects, arrays,
 * or non-string values fail with `PaymentError { code: "validation" }` instead of
 * silently spreading string indices or forwarding nested structures upstream.
 */
export function normalizeMetadata(
  metadata: unknown,
  provider?: string,
): Record<string, string> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  if (!isRecord(metadata)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "metadata must be a plain object mapping string keys to string values.",
    });
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (typeof value !== "string") {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `Invalid metadata value for key "${key}": expected a string.`,
      });
    }
    out[key] = value;
  }
  return out;
}

/**
 * Validates and normalizes an optional provider API `baseUrl` override, rejecting empty
 * or non-http(s) URLs up front instead of failing later with an opaque fetch error.
 */
/** Strips trailing ASCII `/` characters in linear time (avoids polynomial ReDoS regexes). */
export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function normalizeBaseUrl(
  baseUrl: string | undefined,
  defaultUrl: string,
  provider?: string,
): string {
  if (baseUrl === undefined) {
    return stripTrailingSlashes(defaultUrl);
  }
  const trimmed = trimString(baseUrl);
  if (!trimmed) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "baseUrl must be a non-empty http(s) URL.",
    });
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid baseUrl "${baseUrl}": expected a valid http(s) URL.`,
      cause,
    });
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid baseUrl protocol "${parsed.protocol}": expected http: or https:.`,
    });
  }
  return stripTrailingSlashes(trimmed);
}

export function unixSecondsToIso(value: unknown): string | undefined {
  const seconds = asNumber(value);
  if (seconds === undefined) return undefined;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

export function toIsoTimestamp(value: unknown, fallbackMs?: number): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString();
    }
  } else {
    const num = asNumber(value);
    if (num !== undefined) {
      const ms = num > 1_000_000_000_000 ? num : num * 1000;
      const date = new Date(ms);
      if (!Number.isNaN(date.getTime())) {
        return date.toISOString();
      }
    }
  }
  if (fallbackMs !== undefined) {
    const fallback = new Date(fallbackMs);
    if (!Number.isNaN(fallback.getTime())) {
      return fallback.toISOString();
    }
  }
  return undefined;
}

/**
 * Formats an instant as RFC 3339 without fractional seconds in China Standard Time (`+08:00`),
 * e.g. `"2026-12-17T18:00:00+08:00"` — required by WeChat Pay APIv3 `time_expire`.
 */
export function formatRfc3339CstTimestamp(
  input: number | string | Date,
  provider?: string,
): string {
  const ms =
    typeof input === "number"
      ? input
      : input instanceof Date
        ? input.getTime()
        : new Date(input).getTime();

  const cst = Number.isFinite(ms) ? new Date(ms + CST_OFFSET_MS) : new Date(Number.NaN);
  if (!Number.isFinite(ms) || Number.isNaN(cst.getTime())) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid timestamp provided for RFC 3339 date formatting.",
    });
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${cst.getUTCFullYear()}-${pad(cst.getUTCMonth() + 1)}-${pad(cst.getUTCDate())}` +
    `T${pad(cst.getUTCHours())}:${pad(cst.getUTCMinutes())}:${pad(cst.getUTCSeconds())}+08:00`
  );
}

/**
 * Validates optional request timeout configuration (`> 0` finite number).
 */
export function validateTimeoutMs(
  timeoutMs: number | undefined,
  provider: string,
  defaultMs = 15_000,
): number {
  if (timeoutMs === undefined) {
    return defaultMs;
  }
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "timeoutMs must be a positive finite number.",
    });
  }
  return timeoutMs;
}

/**
 * Validates optional webhook replay tolerance window (`>= 0` finite number; `0` explicitly disables).
 */
export function validateWebhookToleranceSeconds(
  toleranceSeconds: number | undefined,
  provider: string,
  defaultSeconds = 300,
): number {
  if (toleranceSeconds === undefined) {
    return defaultSeconds;
  }
  if (
    typeof toleranceSeconds !== "number" ||
    !Number.isFinite(toleranceSeconds) ||
    toleranceSeconds < 0
  ) {
    throw new PaymentError({
      code: "validation",
      provider,
      message:
        "webhookToleranceSeconds must be a non-negative finite number (use 0 to disable replay window checks).",
    });
  }
  return toleranceSeconds;
}

/**
 * Validates optional maximum webhook payload size in bytes (`>= 0` safe integer; `0` disables).
 */
export function validateMaxBodyBytes(
  maxBodyBytes: number | undefined,
  provider?: string,
  defaultBytes = 1_048_576,
): number {
  if (maxBodyBytes === undefined) {
    return defaultBytes;
  }
  if (typeof maxBodyBytes !== "number" || !Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "maxBodyBytes must be a non-negative safe integer (use 0 to disable limit).",
    });
  }
  return maxBodyBytes;
}

/**
 * Validates `CreateCheckoutInput.paymentType` at runtime (`"one_time"` | `"subscription"`).
 */
export function validatePaymentType(paymentType: unknown, provider: string): PaymentIntentType {
  if (paymentType === undefined) {
    return "one_time";
  }
  if (paymentType === "one_time" || paymentType === "subscription") {
    return paymentType;
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: `Invalid paymentType "${String(paymentType)}". Expected "one_time" or "subscription".`,
  });
}

/**
 * Validates optional `CreateCheckoutInput.interval` at runtime.
 */
export function validateBillingInterval(
  interval: unknown,
  provider: string,
): BillingInterval | undefined {
  if (interval === undefined) {
    return undefined;
  }
  if (interval === "day" || interval === "week" || interval === "month" || interval === "year") {
    return interval;
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: `Invalid billing interval "${String(interval)}". Expected "day", "week", "month", or "year".`,
  });
}

/**
 * Validates optional `CreateCheckoutInput.quantity` (positive safe integer, defaults to `1`).
 */
export function validateQuantity(quantity: unknown, provider: string): number {
  if (quantity === undefined) {
    return 1;
  }
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "quantity must be a positive safe integer.",
    });
  }
  return quantity;
}

const PROVIDER_OPTION_KEYS = ["stripe", "creem", "alipay", "wechat"] as const;
export type ProviderOptionKey = (typeof PROVIDER_OPTION_KEYS)[number];

/**
 * Validates `CreateCheckoutInput.providerOptions` at runtime and returns the entry for the
 * current provider. Unknown top-level keys and options targeting a different provider are
 * rejected instead of being silently ignored.
 */
export function getProviderOptionsEntry(
  providerOptions: unknown,
  providerKey: ProviderOptionKey,
  provider: string,
): JsonRecord | undefined {
  if (providerOptions === undefined) {
    return undefined;
  }
  if (!isRecord(providerOptions)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "providerOptions must be a plain object keyed by provider name.",
    });
  }
  for (const key of Object.keys(providerOptions)) {
    if (!(PROVIDER_OPTION_KEYS as readonly string[]).includes(key)) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `Unknown providerOptions key "${key}". Expected one of: ${PROVIDER_OPTION_KEYS.join(", ")}.`,
      });
    }
    if (key !== providerKey && providerOptions[key] !== undefined) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `providerOptions.${key} is not supported by provider "${provider}".`,
      });
    }
  }
  const entry = providerOptions[providerKey];
  if (entry === undefined) {
    return undefined;
  }
  if (!isRecord(entry)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `providerOptions.${providerKey} must be a plain object.`,
    });
  }
  return entry;
}

/**
 * Rejects unknown option keys within a provider-specific `providerOptions` entry.
 */
export function assertAllowedProviderOptionKeys(
  entry: JsonRecord,
  allowedKeys: readonly string[],
  providerKey: ProviderOptionKey,
  provider: string,
): void {
  for (const key of Object.keys(entry)) {
    if (!allowedKeys.includes(key)) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: `Unsupported option "${key}" in providerOptions.${providerKey}. Expected one of: ${allowedKeys.join(", ") || "(none)"}.`,
      });
    }
  }
}

/**
 * Validates an optional caller-supplied idempotency key (non-empty, max 255 UTF-8 bytes).
 */
export function validateIdempotencyKey(
  idempotencyKey: unknown,
  provider: string,
): string | undefined {
  if (idempotencyKey === undefined) {
    return undefined;
  }
  if (typeof idempotencyKey !== "string" || idempotencyKey.trim().length === 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "idempotencyKey must be a non-empty string.",
    });
  }
  if (textEncoder.encode(idempotencyKey).length > 255) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "idempotencyKey must not exceed 255 UTF-8 bytes (Stripe Idempotency-Key limit).",
    });
  }
  return idempotencyKey;
}

/**
 * Validates optional `"test" | "live"` provider environment mode at runtime.
 */
export function validateRuntimeMode(mode: unknown, provider: string): "test" | "live" | undefined {
  if (mode === undefined) {
    return undefined;
  }
  if (mode === "test" || mode === "live") {
    return mode;
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: `Invalid mode "${String(mode)}". Expected "test" or "live".`,
  });
}

/**
 * Attaches a non-enumerable `maxWebhookBodyBytes` hint onto a `PaymentProvider` instance so
 * `@paykeel/adapters` honors custom provider payload limits during `Content-Length` pre-checks.
 */
export function attachProviderMaxWebhookBodyBytes<T extends object>(
  provider: T,
  maxBodyBytes: number,
): T {
  Object.defineProperty(provider, PROVIDER_MAX_WEBHOOK_BODY_BYTES_SYMBOL, {
    value: maxBodyBytes,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return provider;
}

export function getProviderMaxWebhookBodyBytes(provider: unknown): number | undefined {
  if (typeof provider !== "object" || provider === null) {
    return undefined;
  }
  const value = (provider as Record<PropertyKey, unknown>)[PROVIDER_MAX_WEBHOOK_BODY_BYTES_SYMBOL];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/**
 * Marks a `RawWebhookInput` object as already size-checked by an adapter's explicit `maxBodyBytes`
 * configuration so downstream providers do not re-apply a lower default size limit.
 */
export function markWebhookSizeChecked<T extends object>(input: T): T {
  Object.defineProperty(input, WEBHOOK_SIZE_CHECKED_SYMBOL, {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return input;
}

export function isWebhookSizeChecked(input: unknown): boolean {
  if (typeof input !== "object" || input === null) {
    return false;
  }
  return (input as Record<PropertyKey, unknown>)[WEBHOOK_SIZE_CHECKED_SYMBOL] === true;
}
