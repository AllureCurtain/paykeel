import { isPaymentError, PaymentError } from "./errors.js";
import { isWebhookSizeChecked, validateMaxBodyBytes } from "./internal/utils.js";
import type { WebhookInput } from "./types.js";

/** Default maximum raw webhook payload size (1 MiB) to prevent memory exhaustion on Edge isolates. */
export const DEFAULT_MAX_WEBHOOK_BODY_BYTES = 1_048_576;

export interface ExtractRawWebhookOptions {
  provider?: string;
  /**
   * Maximum allowed raw webhook body size in bytes.
   * Defaults to `1_048_576` (1 MiB). Pass `0` to disable size capping.
   */
  maxBodyBytes?: number;
}

export interface ExtractedRawWebhook {
  headers: Headers;
  rawBytes: Uint8Array;
  rawText: string;
}

interface HeadersLike {
  get(name: string): string | null;
  forEach(callback: (value: string, key: string) => void): void;
}

interface RequestLike {
  readonly bodyUsed?: boolean;
  readonly headers: HeadersLike;
  readonly body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function isHeadersLike(value: unknown): value is HeadersLike {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.get === "function" && typeof candidate.forEach === "function";
}

function isRequestLike(value: unknown): value is RequestLike {
  if (typeof Request !== "undefined" && value instanceof Request) {
    return true;
  }
  if (typeof value !== "object" || value === null || "rawBody" in value) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.arrayBuffer === "function" && isHeadersLike(candidate.headers);
}

function resolveMaxBodyBytes(maxBodyBytes: number | undefined, provider?: string): number {
  return validateMaxBodyBytes(maxBodyBytes, provider, DEFAULT_MAX_WEBHOOK_BODY_BYTES);
}

function createPayloadTooLargeError(maxBodyBytes: number, provider?: string): PaymentError {
  return new PaymentError({
    code: "validation",
    statusCode: 413,
    provider,
    message: `Webhook payload exceeds maximum allowed size (${maxBodyBytes} bytes).`,
  });
}

function assertByteSizeLimit(byteLength: number, maxBodyBytes: number, provider?: string): void {
  if (maxBodyBytes > 0 && byteLength > maxBodyBytes) {
    throw createPayloadTooLargeError(maxBodyBytes, provider);
  }
}

function setHeaderSafe(
  headers: Headers,
  key: string,
  value: string,
  mode: "set" | "append",
  provider?: string,
): void {
  try {
    if (mode === "append") {
      headers.append(key, value);
    } else {
      headers.set(key, value);
    }
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Invalid webhook header "${key}".`,
      cause,
    });
  }
}

function toHeaders(
  headers: Headers | Record<string, string | readonly string[] | undefined>,
  provider?: string,
): Headers {
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    return headers;
  }
  if (isHeadersLike(headers)) {
    const out = new Headers();
    headers.forEach((value, key) => {
      setHeaderSafe(out, key, value, "append", provider);
    });
    return out;
  }
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid webhook headers: expected a Headers instance or header key-value object.",
    });
  }
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      setHeaderSafe(out, key, value, "set", provider);
    } else if (Array.isArray(value)) {
      const joined = value.filter((item): item is string => typeof item === "string").join(", ");
      if (joined.length > 0) {
        setHeaderSafe(out, key, joined, "set", provider);
      }
    }
  }
  return out;
}

function normalizeStreamChunk(value: unknown, provider?: string): Uint8Array {
  const bytes = normalizeUint8Array(value);
  if (bytes) {
    return bytes;
  }
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (isArrayBuffer(value)) {
    return new Uint8Array(value);
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: "Webhook Request body stream yielded a non-binary chunk.",
  });
}

async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxBodyBytes: number,
  provider?: string,
): Promise<Uint8Array> {
  if (stream.locked) {
    throw new PaymentError({
      code: "validation",
      provider,
      message:
        "Webhook Request body stream is already locked or consumed. Pass the untouched Request directly to verifyAndParseWebhook.",
    });
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value === null) continue;
      let chunk: Uint8Array;
      try {
        chunk = normalizeStreamChunk(value, provider);
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
      if (chunk.byteLength === 0) continue;
      totalBytes += chunk.byteLength;
      if (maxBodyBytes > 0 && totalBytes > maxBodyBytes) {
        await reader.cancel().catch(() => {});
        throw createPayloadTooLargeError(maxBodyBytes, provider);
      }
      chunks.push(chunk);
    }
  } catch (cause) {
    if (isPaymentError(cause)) {
      throw cause;
    }
    throw new PaymentError({
      code: "network_error",
      provider,
      message: "Failed to read webhook request body stream.",
      cause,
    });
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors when stream was already canceled or errored.
    }
  }

  if (chunks.length === 0) {
    return new Uint8Array(0);
  }
  if (chunks.length === 1) {
    return chunks[0]!;
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function normalizeUint8Array(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (Object.prototype.toString.call(value) === "[object Uint8Array]") {
    const view = value as ArrayBufferView;
    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }
  return undefined;
}

function isArrayBuffer(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer || Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

/**
 * Extracts unmodified raw bytes and headers from a Web Standard `Request` or `RawWebhookInput`
 * prior to JSON parsing so cryptographic signature checks always run on exact wire bytes.
 * Enforces `maxBodyBytes` (default 1 MiB) before buffering unbounded payloads in Edge runtimes.
 */
export async function extractRawWebhook(
  input: WebhookInput,
  providerOrOptions?: string | ExtractRawWebhookOptions,
): Promise<ExtractedRawWebhook> {
  const provider =
    typeof providerOrOptions === "string" ? providerOrOptions : providerOrOptions?.provider;
  const maxBodyBytes = resolveMaxBodyBytes(
    typeof providerOrOptions === "string" ? undefined : providerOrOptions?.maxBodyBytes,
    provider,
  );

  if (isRequestLike(input)) {
    if (input.bodyUsed || input.body?.locked) {
      throw new PaymentError({
        code: "validation",
        provider,
        message:
          "Webhook Request body has already been consumed. Pass the untouched Request directly to verifyAndParseWebhook without calling request.json() first.",
      });
    }
    const headers = toHeaders(input.headers as Headers, provider);
    if (maxBodyBytes > 0) {
      const contentLengthHeader = headers.get("content-length")?.trim();
      if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
        const declaredLength = Number.parseInt(contentLengthHeader, 10);
        if (declaredLength > maxBodyBytes) {
          throw createPayloadTooLargeError(maxBodyBytes, provider);
        }
      }
    }

    let rawBytes: Uint8Array;
    if (maxBodyBytes > 0 && input.body && typeof input.body.getReader === "function") {
      rawBytes = await readStreamWithLimit(input.body, maxBodyBytes, provider);
    } else {
      try {
        rawBytes = new Uint8Array(await input.arrayBuffer());
      } catch (cause) {
        if (isPaymentError(cause)) {
          throw cause;
        }
        throw new PaymentError({
          code: "network_error",
          provider,
          message: "Failed to read webhook request body.",
          cause,
        });
      }
    }
    assertByteSizeLimit(rawBytes.byteLength, maxBodyBytes, provider);

    return {
      headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
    };
  }

  if (!input || typeof input !== "object" || !("rawBody" in input) || !("headers" in input)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid webhook input: expected a Web Standard Request or { headers, rawBody }.",
    });
  }

  const effectiveMaxBodyBytes = isWebhookSizeChecked(input) ? 0 : maxBodyBytes;
  const headers = toHeaders(input.headers, provider);
  const { rawBody } = input;

  if (typeof rawBody === "string") {
    const rawBytes = textEncoder.encode(rawBody);
    assertByteSizeLimit(rawBytes.byteLength, effectiveMaxBodyBytes, provider);
    return {
      headers,
      rawBytes,
      rawText: rawBody,
    };
  }
  const normalizedBytes = normalizeUint8Array(rawBody);
  if (normalizedBytes) {
    assertByteSizeLimit(normalizedBytes.byteLength, effectiveMaxBodyBytes, provider);
    return {
      headers,
      rawBytes: normalizedBytes,
      rawText: textDecoder.decode(normalizedBytes),
    };
  }
  if (isArrayBuffer(rawBody)) {
    const rawBytes = new Uint8Array(rawBody);
    assertByteSizeLimit(rawBytes.byteLength, effectiveMaxBodyBytes, provider);
    return {
      headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
    };
  }

  throw new PaymentError({
    code: "validation",
    provider,
    message: "Invalid rawBody type: expected string, Uint8Array, or ArrayBuffer.",
  });
}
