import { isPaymentError, PaymentError, type PaymentErrorCode } from "./errors.js";

export type HttpOperationKind = "read" | "write";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/** Default maximum upstream response body size (4 MiB) to protect Edge isolates from oversized bodies. */
export const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

export interface EdgeFetchOptions {
  url: string | URL;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: HeadersInit;
  body?: string | Uint8Array | URLSearchParams;
  /**
   * Operation semantics:
   * - `"write"` (default): NEVER auto-retried. Timeouts or socket drops set `isWriteUnknown: true`
   *   so business logic queries upstream order/refund state before retrying.
   * - `"read"`: idempotent lookup (`getOrder`, `getRefund`, `getSubscription`).
   */
  operation?: HttpOperationKind;
  timeoutMs?: number;
  provider: string;
  fetch?: FetchLike;
  /**
   * Fetch redirect policy. Defaults to `"error"` so payment API clients never follow 30x
   * redirects and leak custom auth headers (e.g. `x-api-key`, `Authorization`) to another host.
   * Only opt into `"follow"`/`"manual"` for a trusted proxy you control.
   */
  redirect?: RequestRedirect;
  /**
   * Maximum allowed upstream response body size in bytes for `edgeFetchRaw()`.
   * Defaults to `4 * 1024 * 1024` (4 MiB). Pass `0` to disable size capping.
   */
  maxResponseBytes?: number;
}

export interface EdgeRawResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  rawBytes: Uint8Array;
  rawText: string;
  /**
   * Upstream request/trace identifier extracted from provider response headers when present
   * (`Stripe-Request-Id`, `Wechatpay-Request-Id`, `Alipay-Trace-Id`, `Request-Id`, ...).
   */
  requestId?: string;
}

const textDecoder = new TextDecoder();

const REQUEST_ID_HEADERS = [
  "stripe-request-id",
  "wechatpay-request-id",
  "alipay-trace-id",
  "request-id",
  "x-request-id",
] as const;

export function mapHttpStatusToErrorCode(status: number): PaymentErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 429) return "rate_limited";
  return "provider_error";
}

/** Extract a provider request/trace ID from response headers, if exposed. */
export function extractRequestId(headers: Headers | undefined): string | undefined {
  if (!headers || typeof headers.get !== "function") return undefined;
  for (const name of REQUEST_ID_HEADERS) {
    try {
      const value = headers.get(name)?.trim();
      if (value) return value;
    } catch {
      // Ignore malformed/unsupported header lookups from custom fetch implementations.
    }
  }
  return undefined;
}

function createNetworkPaymentError(options: {
  provider: string;
  method: string;
  timeoutMs: number;
  timedOut: boolean;
  isWrite: boolean;
  cause: unknown;
}): PaymentError {
  const { provider, method, timeoutMs, timedOut, isWrite, cause } = options;
  const reason = timedOut
    ? `timed out after ${timeoutMs}ms`
    : cause instanceof Error
      ? cause.message
      : "network transport failed";

  const safetyHint = isWrite
    ? " Upstream mutation outcome is UNKNOWN — query order/refund status via getOrder() or getRefund() before retrying to prevent duplicate charges or refunds."
    : "";

  return new PaymentError({
    code: "network_error",
    provider,
    isWriteUnknown: isWrite,
    message: `[${provider}] ${method} request ${reason}.${safetyHint}`,
    cause,
  });
}

function assertValidTimeoutMs(timeoutMs: number, provider: string): number {
  if (typeof timeoutMs !== "number" || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "timeoutMs must be a positive finite number.",
    });
  }
  return timeoutMs;
}

function assertValidMaxResponseBytes(
  maxResponseBytes: number | undefined,
  provider: string,
): number {
  if (maxResponseBytes === undefined) return DEFAULT_MAX_RESPONSE_BYTES;
  if (
    typeof maxResponseBytes !== "number" ||
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes < 0
  ) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "maxResponseBytes must be a non-negative safe integer (0 disables the cap).",
    });
  }
  return maxResponseBytes;
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

function isRedirectResponse(response: Response): boolean {
  return response.type === "opaqueredirect" || REDIRECT_STATUS_CODES.has(response.status);
}

function cancelResponseBody(response: Response): void {
  try {
    response.body?.cancel().catch(() => {});
  } catch {
    // Ignore stream cancellation failures on minimal Response-like mocks.
  }
}

function assertValidRedirect(
  redirect: RequestRedirect | undefined,
  provider: string,
): RequestRedirect {
  const value = redirect === undefined ? "error" : redirect;
  if (value !== "error" && value !== "manual" && value !== "follow") {
    throw new PaymentError({
      code: "validation",
      provider,
      message: 'redirect must be one of "error", "manual", or "follow".',
    });
  }
  return value;
}

/**
 * Translates `"error"` into `"manual"` for the underlying `fetch()` call so Cloudflare
 * Workers (`workerd`) never throws `Invalid redirect value ... enable fetch_redirect_error`,
 * while still preventing redirects from being followed and letting us reject 3xx responses.
 */
function toRuntimeFetchRedirect(redirect: RequestRedirect): RequestRedirect {
  return redirect === "error" ? "manual" : redirect;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1 && chunks[0] !== undefined) {
    return chunks[0];
  }
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function normalizeBodyChunk(value: unknown): Uint8Array | undefined {
  if (value instanceof Uint8Array) return value;
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return undefined;
}

/**
 * Pure Web Standard `fetch` wrapper with explicit timeout control and strict non-retry
 * semantics for payment mutations. Redirects are rejected by default (`redirect: "error"`).
 *
 * @deprecated For payment API calls prefer `edgeFetchRaw()`, which covers BOTH headers AND
 * response-body streaming under a single timeout budget and enforces `maxResponseBytes`.
 */
export async function edgeFetch(options: EdgeFetchOptions): Promise<Response> {
  const {
    url,
    method,
    headers,
    body,
    operation = "write",
    timeoutMs: rawTimeoutMs = 15_000,
    provider,
    fetch: fetchImpl = globalThis.fetch,
    redirect: rawRedirect,
  } = options;

  const timeoutMs = assertValidTimeoutMs(rawTimeoutMs, provider);
  const redirect = assertValidRedirect(rawRedirect, provider);
  if (options.maxResponseBytes !== undefined) {
    assertValidMaxResponseBytes(options.maxResponseBytes, provider);
  }

  if (typeof fetchImpl !== "function") {
    throw new PaymentError({
      code: "unsupported",
      provider,
      message: "Global Web Standard fetch API is unavailable in this runtime.",
    });
  }

  // Use manual AbortController + setTimeout instead of AbortSignal.timeout()
  // to avoid timer retention leaks in certain edge/Bun runtimes.
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);

  const isWrite = operation === "write";

  try {
    const requestBody: BodyInit | undefined =
      body instanceof Uint8Array ? (body as unknown as BodyInit) : body;

    const response = await fetchImpl(url, {
      method,
      headers,
      body: requestBody,
      signal: controller.signal,
      redirect: toRuntimeFetchRedirect(redirect),
    });
    if (redirect === "error" && isRedirectResponse(response)) {
      cancelResponseBody(response);
      throw new TypeError(
        `Unexpected HTTP ${response.status || "opaque"} redirect response rejected (redirect policy is "error")`,
      );
    }
    return response;
  } catch (cause) {
    throw createNetworkPaymentError({
      provider,
      method,
      timeoutMs,
      timedOut,
      isWrite,
      cause,
    });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Executes a pure Web Standard `fetch` AND reads the full raw response bytes under a single
 * end-to-end `timeoutMs` budget. Any timeout or transport drop while streaming response headers
 * OR reading the response body is wrapped in `PaymentError` (`code === "network_error"`,
 * `isWriteUnknown === (operation === "write")`).
 *
 * Security hardening:
 * - Redirects are rejected by default (`redirect: "error"`) so auth headers never leak to 30x targets.
 * - The response body is streamed with a hard `maxResponseBytes` cap (default 4 MiB); exceeding it
 *   immediately cancels the stream and throws `PaymentError` (`code === "provider_error"`).
 * - Timeouts cancel the active stream reader and abort the request so streams release deterministically.
 */
export async function edgeFetchRaw(options: EdgeFetchOptions): Promise<EdgeRawResponse> {
  const {
    url,
    method,
    headers,
    body,
    operation = "write",
    timeoutMs: rawTimeoutMs = 15_000,
    provider,
    fetch: fetchImpl = globalThis.fetch,
    redirect: rawRedirect,
    maxResponseBytes: rawMaxResponseBytes,
  } = options;

  const timeoutMs = assertValidTimeoutMs(rawTimeoutMs, provider);
  const redirect = assertValidRedirect(rawRedirect, provider);
  const maxResponseBytes = assertValidMaxResponseBytes(rawMaxResponseBytes, provider);

  if (typeof fetchImpl !== "function") {
    throw new PaymentError({
      code: "unsupported",
      provider,
      message: "Global Web Standard fetch API is unavailable in this runtime.",
    });
  }

  const controller = new AbortController();
  let timedOut = false;
  let timeoutReject: ((err: Error) => void) | undefined;

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timeoutReject = reject;
  });
  // Suppress unhandled rejection if timeout fires in the microtask between awaits.
  timeoutPromise.catch(() => {});

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
    timeoutReject?.(new Error(`Response timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const isWrite = operation === "write";
  let response: Response | undefined;
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const cancelActiveReader = (): void => {
    const reader = activeReader;
    activeReader = undefined;
    if (!reader) return;
    try {
      reader.cancel().catch(() => {});
    } catch {
      // Ignore cancellation errors in strict runtimes like workerd.
    }
    try {
      reader.releaseLock();
    } catch {
      // A pending read() keeps the lock until cancellation settles; safe to ignore.
    }
  };

  try {
    const requestBody: BodyInit | undefined =
      body instanceof Uint8Array ? (body as unknown as BodyInit) : body;

    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, {
        method,
        headers,
        body: requestBody,
        signal: controller.signal,
        redirect: toRuntimeFetchRedirect(redirect),
      }),
    );
    fetchPromise.catch(() => {});

    response = await Promise.race([fetchPromise, timeoutPromise]);

    if (redirect === "error" && isRedirectResponse(response)) {
      cancelResponseBody(response);
      throw new TypeError(
        `Unexpected HTTP ${response.status || "opaque"} redirect response rejected (redirect policy is "error")`,
      );
    }

    let rawBytes: Uint8Array;

    if (response.body && !response.body.locked && typeof response.body.getReader === "function") {
      activeReader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      for (;;) {
        const readPromise = activeReader.read();
        readPromise.catch(() => {});
        const { done, value } = await Promise.race([readPromise, timeoutPromise]);
        if (done) break;
        if (value === undefined || value === null) continue;
        const chunk = normalizeBodyChunk(value);
        if (!chunk || chunk.byteLength === 0) continue;
        totalBytes += chunk.byteLength;
        if (maxResponseBytes > 0 && totalBytes > maxResponseBytes) {
          cancelActiveReader();
          throw new PaymentError({
            code: "provider_error",
            provider,
            message: `[${provider}] ${method} response body exceeds maximum allowed size (${maxResponseBytes} bytes).`,
          });
        }
        chunks.push(chunk);
      }

      const finishedReader = activeReader;
      activeReader = undefined;
      try {
        finishedReader?.releaseLock();
      } catch {
        // Ignore lock release failures on already-closed streams.
      }
      rawBytes = concatChunks(chunks, totalBytes);
    } else {
      // Fallback for minimal Response-like objects without a ReadableStream body.
      const bodyPromise = Promise.resolve().then(() => response!.arrayBuffer());
      bodyPromise.catch(() => {});
      const buffer = await Promise.race([bodyPromise, timeoutPromise]);
      rawBytes = new Uint8Array(buffer);
      if (maxResponseBytes > 0 && rawBytes.byteLength > maxResponseBytes) {
        throw new PaymentError({
          code: "provider_error",
          provider,
          message: `[${provider}] ${method} response body exceeds maximum allowed size (${maxResponseBytes} bytes).`,
        });
      }
    }

    const requestId = extractRequestId(response.headers);
    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
      ...(requestId !== undefined ? { requestId } : {}),
    };
  } catch (cause) {
    cancelActiveReader();
    if (isPaymentError(cause)) {
      throw cause;
    }
    throw createNetworkPaymentError({
      provider,
      method,
      timeoutMs,
      timedOut,
      isWrite,
      cause,
    });
  } finally {
    clearTimeout(timer);
  }
}
