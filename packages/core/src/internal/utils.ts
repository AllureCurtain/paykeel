import { PaymentError } from "../errors.js";

export type JsonRecord = Record<string, unknown>;

const CST_OFFSET_MS = 8 * 60 * 60 * 1000;

export function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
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
