import { PaymentError, type PaymentErrorCode } from "./errors.js";

export type HttpOperationKind = "read" | "write";

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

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
}

export interface EdgeRawResponse {
  status: number;
  ok: boolean;
  headers: Headers;
  rawBytes: Uint8Array;
  rawText: string;
}

const textDecoder = new TextDecoder();

export function mapHttpStatusToErrorCode(status: number): PaymentErrorCode {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 429) return "rate_limited";
  return "provider_error";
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

/**
 * Pure Web Standard `fetch` wrapper with explicit timeout control and strict non-retry
 * semantics for payment mutations.
 *
 * Note: for end-to-end timeout coverage across BOTH headers AND response body streaming,
 * prefer `edgeFetchRaw()`.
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
  } = options;

  const timeoutMs = assertValidTimeoutMs(rawTimeoutMs, provider);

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

    return await fetchImpl(url, {
      method,
      headers,
      body: requestBody,
      signal: controller.signal,
    });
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
  } = options;

  const timeoutMs = assertValidTimeoutMs(rawTimeoutMs, provider);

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

  try {
    const requestBody: BodyInit | undefined =
      body instanceof Uint8Array ? (body as unknown as BodyInit) : body;

    const fetchPromise = Promise.resolve().then(() =>
      fetchImpl(url, {
        method,
        headers,
        body: requestBody,
        signal: controller.signal,
      }),
    );
    fetchPromise.catch(() => {});

    response = await Promise.race([fetchPromise, timeoutPromise]);

    const bodyPromise = Promise.resolve().then(() => response!.arrayBuffer());
    bodyPromise.catch(() => {});

    const buffer = await Promise.race([bodyPromise, timeoutPromise]);
    const rawBytes = new Uint8Array(buffer);

    return {
      status: response.status,
      ok: response.ok,
      headers: response.headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
    };
  } catch (cause) {
    if (timedOut && response?.body && !response.body.locked) {
      try {
        response.body.cancel().catch(() => {});
      } catch {
        // Ignore locked-stream cancellation errors in strict runtimes like workerd.
      }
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
