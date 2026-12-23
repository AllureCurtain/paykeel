import {
  assertMinorUnitAmount,
  mapHttpStatusToErrorCode,
  type OrderStatus,
  PaymentError,
  type PaymentErrorCode,
  type WebhookEventType,
} from "@paykeel/core";
import { isRecord, utf8ToBytes } from "@paykeel/core/internal";

export const ALIPAY_PROVIDER_NAME = "alipay";
const CST_OFFSET_MS = 8 * 60 * 60 * 1000;
const MAX_PASSBACK_BYTES = 512;

/**
 * Formats a Unix epoch millisecond timestamp (or Date / ISO string) into China Standard Time
 * (`UTC+8`) `"YYYY-MM-DD HH:mm:ss"` independent of the Edge runtime's local timezone.
 */
export function formatAlipayCstTimestamp(
  input: number | string | Date,
  provider = ALIPAY_PROVIDER_NAME,
): string {
  const ms =
    typeof input === "number"
      ? input
      : input instanceof Date
        ? input.getTime()
        : new Date(input).getTime();

  const cst = Number.isFinite(ms) ? new Date(ms + CST_OFFSET_MS) : new Date(Number.NaN);
  const utc = Number.isFinite(ms) ? new Date(ms) : new Date(Number.NaN);
  if (!Number.isFinite(ms) || Number.isNaN(cst.getTime()) || Number.isNaN(utc.getTime())) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid timestamp provided for Alipay date formatting.",
    });
  }

  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${cst.getUTCFullYear()}-${pad(cst.getUTCMonth() + 1)}-${pad(cst.getUTCDate())} ` +
    `${pad(cst.getUTCHours())}:${pad(cst.getUTCMinutes())}:${pad(cst.getUTCSeconds())}`
  );
}

/**
 * Exact integer minor units (fen) to Alipay decimal yuan string without floating-point arithmetic.
 * Example: `1999` -> `"19.99"`, `100` -> `"1.00"`, `5` -> `"0.05"`.
 */
export function fenToYuan(fen: number): string {
  const safeFen = assertMinorUnitAmount(fen, { provider: ALIPAY_PROVIDER_NAME });
  const whole = Math.trunc(safeFen / 100);
  const cents = String(safeFen % 100).padStart(2, "0");
  return `${whole}.${cents}`;
}

/**
 * Parses an Alipay yuan decimal string (e.g. `"19.99"`, `"10"`, `"0.5"`) into exact integer fen
 * without floating-point precision loss.
 */
export function yuanToFen(value: string | number | undefined): number {
  if (value === undefined || value === null) return 0;
  const raw = String(value).trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Invalid Alipay yuan amount string "${raw}". Expected non-negative decimal with up to 2 fraction digits.`,
    });
  }
  const [wholePart, fracPart = ""] = raw.split(".");
  const fen = Number.parseInt(wholePart!, 10) * 100 + Number.parseInt(fracPart.padEnd(2, "0"), 10);
  if (!Number.isSafeInteger(fen)) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Alipay yuan amount "${raw}" exceeds safe integer minor-unit range.`,
    });
  }
  return fen;
}

/**
 * Builds the canonical signing string for Alipay `gateway.do` page/wap redirect requests:
 * ASCII-sorted `k=v&...` over all non-empty parameters EXCEPT `sign` (`sign_type` IS included).
 */
export function buildAlipayGatewayRequestSignContent(
  params: Record<string, string | undefined>,
): string {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(params)) {
    if (key === "sign" || value === undefined || value.length === 0) continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Builds the canonical verification string for Alipay async notifications:
 * ASCII-sorted `k=v&...` excluding BOTH `sign` and `sign_type` as well as empty values.
 */
export function buildAlipayNotifySignContent(params: URLSearchParams): string {
  const entries: Array<[string, string]> = [];
  for (const [key, value] of params.entries()) {
    if (key === "sign" || key === "sign_type" || value.length === 0) continue;
    entries.push([key, value]);
  }
  entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Parses an Alipay CST timestamp (`"YYYY-MM-DD HH:mm:ss"`, UTC+8) into epoch milliseconds.
 * Returns `undefined` for missing or malformed values.
 */
export function parseAlipayCstTime(raw: string | null | undefined): number | undefined {
  if (!raw) return undefined;
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)?$/.exec(raw.trim());
  if (!match) return undefined;
  const ms = Date.parse(`${match[1]}T${match[2]}+08:00`);
  return Number.isFinite(ms) ? ms : undefined;
}

export function encodePassbackParams(
  metadata: Record<string, string> | undefined,
): string | undefined {
  if (!metadata) return undefined;
  // `alipay_target` is a deprecated control key historically stored in metadata; never forward it
  // to Alipay passback_params (use providerOptions.alipay.target instead).
  const entries = Object.entries(metadata).filter(([k]) => k !== "alipay_target");
  if (entries.length === 0) return undefined;
  const encoded = encodeURIComponent(JSON.stringify(Object.fromEntries(entries)));
  const byteLen = utf8ToBytes(encoded).length;
  if (byteLen > MAX_PASSBACK_BYTES) {
    throw new PaymentError({
      code: "validation",
      provider: ALIPAY_PROVIDER_NAME,
      message: `Alipay passback_params exceeds ${MAX_PASSBACK_BYTES}-byte encoded limit (${byteLen} bytes).`,
    });
  }
  return encoded;
}

export function decodePassbackParams(raw: string | null | undefined): Record<string, string> {
  if (!raw) return {};
  const candidates = [raw];
  try {
    const decoded = decodeURIComponent(raw);
    if (decoded !== raw) candidates.unshift(decoded);
  } catch {
    // Keep raw string candidate
  }
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (isRecord(parsed)) {
        const out: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") out[k] = v;
          else if (typeof v === "number" || typeof v === "boolean") out[k] = String(v);
        }
        return out;
      }
    } catch {
      // Ignore non-JSON passback_params
    }
  }
  return { passback_params: raw };
}

export function mapAlipayErrorCode(
  statusCode: number,
  providerCode: string | undefined,
): PaymentErrorCode {
  switch (providerCode) {
    case "ACQ.TRADE_NOT_EXIST":
      return "not_found";
    case "ACQ.TRADE_HAS_CLOSE":
    case "ACQ.TRADE_HAS_SUCCESS":
    case "ACQ.TRADE_STATUS_ERROR":
    case "ACQ.DISCORDANT_REPEAT_REQUEST":
      return "conflict";
    case "isv.invalid-signature":
      return "signature_invalid";
    case "isv.insufficient-isv-permissions":
    case "isv.insufficient-user-permissions":
      return "forbidden";
    case "isp.unknow-error":
    case "aop.unknow-error":
      return "provider_error";
    default:
      return mapHttpStatusToErrorCode(statusCode);
  }
}

export function mapAlipayTradeStatus(rawStatus: string | undefined): OrderStatus {
  switch (rawStatus) {
    case "TRADE_SUCCESS":
    case "TRADE_FINISHED":
      return "succeeded";
    case "TRADE_CLOSED":
      return "closed";
    default:
      return "pending";
  }
}

export function mapAlipayWebhookType(
  tradeStatus: string | undefined,
  isRefundNotification: boolean,
  acceptTradeFinished = false,
): WebhookEventType | undefined {
  if (isRefundNotification) {
    return "refund.succeeded";
  }
  switch (tradeStatus) {
    case "TRADE_SUCCESS":
      return "payment.succeeded";
    case "TRADE_FINISHED":
      return acceptTradeFinished ? "payment.succeeded" : undefined;
    case "TRADE_CLOSED":
      return "payment.closed";
    default:
      return undefined;
  }
}

export function toIsoFromAlipayTime(raw: string | undefined, fallbackMs: number): string {
  if (!raw) return new Date(fallbackMs).toISOString();
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.\d+)?$/.exec(raw.trim());
  const normalized = match ? `${match[1]}T${match[2]}+08:00` : raw.trim();
  const parsed = new Date(normalized);
  return Number.isNaN(parsed.getTime()) ? new Date(fallbackMs).toISOString() : parsed.toISOString();
}
