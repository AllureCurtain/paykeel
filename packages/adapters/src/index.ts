import {
  DEFAULT_MAX_WEBHOOK_BODY_BYTES,
  extractRawWebhook,
  isPaymentError,
  type NormalizedWebhookEvent,
  PaymentError,
  type PaymentProvider,
  type WebhookInput,
} from "@paykeel/core";
import {
  getProviderMaxWebhookBodyBytes,
  markWebhookSizeChecked,
  validateMaxBodyBytes,
} from "@paykeel/core/internal";

export type WebhookProviderLike = Pick<PaymentProvider, "name" | "verifyAndParseWebhook">;

export interface WebhookHandlerOptions {
  provider: WebhookProviderLike;
  /** Invoked after cryptographic verification succeeds on unmodified raw wire bytes. */
  onEvent: (event: NormalizedWebhookEvent, request: Request) => Promise<void> | void;
  /**
   * Optional hook invoked when a cryptographically valid webhook event is intentionally
   * ignored (`PaymentError` with `code === "unsupported"`). The handler still ACKs with HTTP 200.
   */
  onIgnored?: (error: PaymentError, request: Request) => Promise<void> | void;
  /** Optional custom error hook for logging or alerting. Receives the full unredacted error. */
  onError?: (error: unknown, request: Request) => Promise<void> | void;
  /** Optional custom HTTP response returned after successful event processing. */
  successResponse?: (event: NormalizedWebhookEvent) => Response;
  /**
   * Optional custom HTTP 200 ACK returned when a valid-signature webhook event is intentionally
   * ignored (`code === "unsupported"`). Defaults to the provider-specific 200 ACK
   * (`"success"` for Alipay, `{ code: "SUCCESS", message: "OK" }` for WeChat, `{ received: true }` otherwise).
   */
  ignoredResponse?: (error: PaymentError) => Response;
  /** Optional custom HTTP response returned when verification or handling fails. */
  errorResponse?: (error: unknown, defaultStatus: number) => Response;
  /**
   * Maximum allowed raw webhook body size in bytes before rejecting with HTTP 413.
   * When omitted, inherits the provider's configured `maxWebhookBodyBytes` (falling back to
   * `DEFAULT_MAX_WEBHOOK_BODY_BYTES`, 1 MiB). Pass `0` to disable both `Content-Length`
   * pre-checking and streaming byte limits.
   */
  maxBodyBytes?: number;
}

/**
 * Default success ACK matching upstream gateway conventions:
 * - Alipay requires plain-text `"success"`.
 * - WeChat Pay APIv3 expects JSON `{ code: "SUCCESS", message: "OK" }`.
 * - Stripe, Creem, and other JSON-based providers receive `{ received: true }`.
 */
function defaultSuccessResponse(providerName: string): Response {
  if (providerName === "alipay") {
    return new Response("success", {
      status: 200,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  if (providerName === "wechat") {
    return new Response(JSON.stringify({ code: "SUCCESS", message: "OK" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return new Response(JSON.stringify({ received: true }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Produces a safe, non-leaky public error message so internal merchant IDs, app IDs,
 * key serials, or stack details never escape in public webhook HTTP responses.
 * Full diagnostic details remain available via the `onError` hook.
 */
function sanitizePublicErrorMessage(error: unknown, status: number): string {
  if (status === 405) return "Method Not Allowed.";
  if (status === 413) return "Webhook payload too large.";
  if (!isPaymentError(error)) return "Webhook processing failed.";
  switch (error.code) {
    case "signature_invalid":
      return "Invalid webhook signature.";
    case "validation":
      return "Invalid webhook payload.";
    case "not_found":
      return "Unknown webhook provider.";
    case "unauthorized":
      return "Unauthorized.";
    case "forbidden":
      return "Forbidden.";
    default:
      return "Webhook processing failed.";
  }
}

function defaultErrorResponse(
  providerName: string,
  error: unknown,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  if (providerName === "alipay") {
    return new Response("failure", {
      status,
      headers: { "Content-Type": "text/plain; charset=utf-8", ...extraHeaders },
    });
  }
  const safeMessage = sanitizePublicErrorMessage(error, status);
  if (providerName === "wechat") {
    return new Response(JSON.stringify({ code: "FAIL", message: safeMessage }), {
      status,
      headers: { "Content-Type": "application/json", ...extraHeaders },
    });
  }
  const code =
    status === 405
      ? "method_not_allowed"
      : status === 413
        ? "payload_too_large"
        : isPaymentError(error)
          ? error.code
          : "internal_error";
  return new Response(JSON.stringify({ received: false, code, message: safeMessage }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function mapErrorToHttpStatus(error: unknown): number {
  if (!isPaymentError(error)) return 500;
  if (error.statusCode === 413) return 413;
  switch (error.code) {
    case "signature_invalid":
    case "validation":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "not_found":
      return 404;
    default:
      return 500;
  }
}

async function safeInvokeHook<T>(
  hook: ((arg: T, request: Request) => Promise<void> | void) | undefined,
  arg: T,
  request: Request,
): Promise<void> {
  if (!hook) return;
  try {
    await hook(arg, request);
  } catch {
    // Prevent secondary logger exceptions from crashing Edge isolate handlers.
  }
}

/**
 * Pure Web Standard webhook handler `(request: Request) => Promise<Response>`.
 * Compatible with Cloudflare Workers, Deno, Bun, and Next.js App Router route handlers.
 */
export function createWebhookHandler(
  options: WebhookHandlerOptions,
): (request: Request) => Promise<Response> {
  const configuredMaxBodyBytes =
    options.maxBodyBytes !== undefined
      ? validateMaxBodyBytes(options.maxBodyBytes, options.provider.name)
      : undefined;
  const precheckMaxBytes =
    configuredMaxBodyBytes ??
    getProviderMaxWebhookBodyBytes(options.provider) ??
    DEFAULT_MAX_WEBHOOK_BODY_BYTES;

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== "POST") {
      const methodError = new Error("Method Not Allowed");
      return options.errorResponse
        ? options.errorResponse(methodError, 405)
        : defaultErrorResponse(options.provider.name, methodError, 405, { Allow: "POST" });
    }

    if (precheckMaxBytes > 0) {
      const contentLength = request.headers.get("content-length")?.trim();
      if (contentLength && /^\d+$/.test(contentLength)) {
        const declaredBytes = Number.parseInt(contentLength, 10);
        if (declaredBytes > precheckMaxBytes) {
          const tooLargeError = new PaymentError({
            code: "validation",
            statusCode: 413,
            provider: options.provider.name,
            message: `Webhook payload exceeds maximum allowed size (${precheckMaxBytes} bytes).`,
          });
          await safeInvokeHook(options.onError, tooLargeError, request);
          return options.errorResponse
            ? options.errorResponse(tooLargeError, 413)
            : defaultErrorResponse(options.provider.name, tooLargeError, 413);
        }
      }
    }

    let event: NormalizedWebhookEvent;
    try {
      let webhookInput: WebhookInput = request;
      if (configuredMaxBodyBytes !== undefined) {
        const extracted = await extractRawWebhook(request, {
          provider: options.provider.name,
          maxBodyBytes: configuredMaxBodyBytes,
        });
        webhookInput = markWebhookSizeChecked({
          headers: extracted.headers,
          rawBody: extracted.rawBytes,
        });
      }
      event = await options.provider.verifyAndParseWebhook(webhookInput);
    } catch (error) {
      if (isPaymentError(error) && error.code === "unsupported") {
        // Safely acknowledge valid-signature events that Paykeel intentionally ignores.
        // Never route ignored events through `errorResponse`, which would break provider-required
        // 200 ACK formats (e.g. Alipay plain-text "success" or WeChat `{ code: "SUCCESS" }`).
        await safeInvokeHook(options.onIgnored, error, request);
        return options.ignoredResponse
          ? options.ignoredResponse(error)
          : defaultSuccessResponse(options.provider.name);
      }
      await safeInvokeHook(options.onError, error, request);
      const status = mapErrorToHttpStatus(error);
      return options.errorResponse
        ? options.errorResponse(error, status)
        : defaultErrorResponse(options.provider.name, error, status);
    }

    try {
      await options.onEvent(event, request);
    } catch (error) {
      await safeInvokeHook(options.onError, error, request);
      return options.errorResponse
        ? options.errorResponse(error, 500)
        : defaultErrorResponse(options.provider.name, error, 500);
    }

    return options.successResponse
      ? options.successResponse(event)
      : defaultSuccessResponse(options.provider.name);
  };
}

/** Minimal structural type matching Hono `Context` without requiring Hono as a dependency. */
export interface HonoContextLike {
  req: {
    raw: Request;
  };
}

/**
 * Hono route adapter: `app.post("/webhooks/stripe", createHonoWebhookHandler({ ... }))`.
 */
export function createHonoWebhookHandler(
  options: WebhookHandlerOptions,
): (context: HonoContextLike) => Promise<Response> {
  const handle = createWebhookHandler(options);
  return (context: HonoContextLike) => handle(context.req.raw);
}

/** Minimal structural type matching TanStack Start server route handler input. */
export interface TanStackRouteContextLike {
  request: Request;
}

/**
 * TanStack Start server route adapter:
 * `handlers: { POST: createTanStackWebhookHandler({ ... }) }`.
 */
export function createTanStackWebhookHandler(
  options: WebhookHandlerOptions,
): (context: TanStackRouteContextLike) => Promise<Response> {
  const handle = createWebhookHandler(options);
  return (context: TanStackRouteContextLike) => handle(context.request);
}

/**
 * Next.js App Router adapter:
 * `export const POST = createNextWebhookHandler({ ... })`.
 */
export function createNextWebhookHandler(
  options: WebhookHandlerOptions,
): (request: Request) => Promise<Response> {
  return createWebhookHandler(options);
}

/**
 * Accepts either a `PaymentRouter` returned by `createPaymentRouter(...)` or a plain map of
 * `{ [routeKey]: provider }` instances.
 */
export type WebhookRouterProviders =
  | { readonly providers: Readonly<Record<string, WebhookProviderLike>> }
  | Readonly<Record<string, WebhookProviderLike>>;

export interface WebhookRouterOptions {
  /** Multi-provider router (`createPaymentRouter(...)`) or `{ [key]: provider }` map. */
  providers: WebhookRouterProviders;
  /**
   * Resolves the provider route key for an incoming webhook `Request`.
   * Defaults to extracting the last non-empty pathname segment (e.g. `/api/webhooks/pay/stripe` -> `"stripe"`).
   */
  resolveProviderKey?: (request: Request) => string | undefined;
  /** Invoked after raw-byte cryptographic verification succeeds for the resolved provider. */
  onEvent: (
    event: NormalizedWebhookEvent,
    request: Request,
    providerKey: string,
  ) => Promise<void> | void;
  /** Optional hook invoked when a valid-signature webhook event is intentionally ignored (`code === "unsupported"`). */
  onIgnored?: (error: PaymentError, request: Request, providerKey: string) => Promise<void> | void;
  /** Optional error hook receiving the full diagnostic error and optional resolved `providerKey`. */
  onError?: (error: unknown, request: Request, providerKey?: string) => Promise<void> | void;
  /** Optional custom HTTP 200 ACK response builder. */
  successResponse?: (event: NormalizedWebhookEvent, providerKey: string) => Response;
  /** Optional custom HTTP 200 ACK response builder for ignored valid-signature events. */
  ignoredResponse?: (error: PaymentError, providerKey: string) => Response;
  /** Optional custom HTTP error response builder. */
  errorResponse?: (error: unknown, defaultStatus: number, providerKey?: string) => Response;
  /** Optional global maximum raw webhook body size override in bytes (`0` disables limit). */
  maxBodyBytes?: number;
}

function isRouterContainer(
  input: WebhookRouterProviders,
): input is { readonly providers: Readonly<Record<string, WebhookProviderLike>> } {
  if (!input || typeof input !== "object" || !("providers" in input)) {
    return false;
  }
  const candidate = (input as { providers?: unknown }).providers;
  if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) {
    return false;
  }
  // Distinguish `PaymentRouter` (`{ providers: { stripe: ... }, resolve: fn }`) from a plain map
  // that happens to contain a provider named `"providers"` (which would have `verifyAndParseWebhook`).
  return (
    typeof (candidate as { verifyAndParseWebhook?: unknown }).verifyAndParseWebhook !== "function"
  );
}

function extractProviderMap(input: WebhookRouterProviders): Record<string, WebhookProviderLike> {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new PaymentError({
      code: "validation",
      message: "createWebhookRouter() requires a PaymentRouter or plain object of providers.",
    });
  }
  const rawRecord = isRouterContainer(input) ? input.providers : input;
  const out: Record<string, WebhookProviderLike> = {};
  for (const [rawKey, provider] of Object.entries(rawRecord)) {
    const key = rawKey.trim();
    if (!key) {
      throw new PaymentError({
        code: "validation",
        message: "createWebhookRouter() provider keys must be non-empty strings.",
      });
    }
    if (
      !provider ||
      typeof provider !== "object" ||
      typeof provider.name !== "string" ||
      !provider.name.trim() ||
      typeof provider.verifyAndParseWebhook !== "function"
    ) {
      throw new PaymentError({
        code: "validation",
        provider: key,
        message: `Invalid webhook provider registered under key "${key}".`,
      });
    }
    out[key] = provider;
  }
  if (Object.keys(out).length === 0) {
    throw new PaymentError({
      code: "validation",
      message: "createWebhookRouter() requires at least one registered provider.",
    });
  }
  return out;
}

function extractTrailingPathSegment(request: Request): string | undefined {
  try {
    const pathname = new URL(request.url).pathname;
    const segments = pathname.split("/").filter((segment) => segment.length > 0);
    const tail = segments[segments.length - 1];
    if (!tail) return undefined;
    const decoded = decodeURIComponent(tail).trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

async function safeInvokeRouterErrorHook(
  hook:
    | ((error: unknown, request: Request, providerKey?: string) => Promise<void> | void)
    | undefined,
  error: unknown,
  request: Request,
  providerKey?: string,
): Promise<void> {
  if (!hook) return;
  try {
    await hook(error, request, providerKey);
  } catch {
    // Prevent secondary logger exceptions from crashing Edge isolate handlers.
  }
}

/**
 * Multi-provider Web Standard webhook dispatcher `(request: Request) => Promise<Response>`.
 * Resolves the target provider (by default from the trailing URL path segment, e.g.
 * `/api/webhooks/pay/:provider`), verifies raw-byte signatures with provider-specific size caps,
 * and returns each gateway's required ACK format (`"success"`, `{ code: "SUCCESS" }`, or `{ received: true }`).
 */
export function createWebhookRouter(
  options: WebhookRouterOptions,
): (request: Request) => Promise<Response> {
  const providerMap = extractProviderMap(options.providers);
  const handlers = new Map<string, (request: Request) => Promise<Response>>();

  for (const [key, provider] of Object.entries(providerMap)) {
    handlers.set(
      key,
      createWebhookHandler({
        provider,
        maxBodyBytes: options.maxBodyBytes,
        onEvent: (event, request) => options.onEvent(event, request, key),
        onIgnored: options.onIgnored
          ? (error, request) => options.onIgnored!(error, request, key)
          : undefined,
        onError: options.onError
          ? (error, request) => options.onError!(error, request, key)
          : undefined,
        successResponse: options.successResponse
          ? (event) => options.successResponse!(event, key)
          : undefined,
        ignoredResponse: options.ignoredResponse
          ? (error) => options.ignoredResponse!(error, key)
          : undefined,
        errorResponse: options.errorResponse
          ? (error, status) => options.errorResponse!(error, status, key)
          : undefined,
      }),
    );
  }

  const resolveKey = options.resolveProviderKey ?? extractTrailingPathSegment;

  return async (request: Request): Promise<Response> => {
    let rawKey: string | undefined;
    try {
      rawKey = resolveKey(request);
    } catch (error) {
      await safeInvokeRouterErrorHook(options.onError, error, request, undefined);
      const status = mapErrorToHttpStatus(error);
      return options.errorResponse
        ? options.errorResponse(error, status, undefined)
        : defaultErrorResponse("router", error, status);
    }

    const providerKey =
      typeof rawKey === "string" && rawKey.trim().length > 0 ? rawKey.trim() : undefined;
    const handler = providerKey ? handlers.get(providerKey) : undefined;

    if (handler) {
      return handler(request);
    }

    if (request.method.toUpperCase() !== "POST") {
      const methodError = new Error("Method Not Allowed");
      return options.errorResponse
        ? options.errorResponse(methodError, 405, providerKey)
        : defaultErrorResponse("router", methodError, 405, { Allow: "POST" });
    }

    const notFoundError = new PaymentError({
      code: "not_found",
      statusCode: 404,
      provider: providerKey,
      message: providerKey
        ? `Unknown webhook provider "${providerKey}".`
        : "Missing webhook provider route parameter.",
    });
    await safeInvokeRouterErrorHook(options.onError, notFoundError, request, providerKey);
    return options.errorResponse
      ? options.errorResponse(notFoundError, 404, providerKey)
      : defaultErrorResponse("router", notFoundError, 404);
  };
}

/** Minimal structural type matching Hono `Context` with optional route `param()` accessor. */
export interface HonoWebhookRouterContextLike extends HonoContextLike {
  req: {
    raw: Request;
    param?: (name: string) => string | undefined;
  };
}

/**
 * Multi-provider Hono webhook route adapter:
 * `app.post("/api/webhooks/pay/:provider", createHonoWebhookRouter({ providers: router, ... }))`.
 */
export function createHonoWebhookRouter(
  options: WebhookRouterOptions,
): (context: HonoWebhookRouterContextLike) => Promise<Response> {
  if (options.resolveProviderKey) {
    const handle = createWebhookRouter(options);
    return (context: HonoWebhookRouterContextLike) => handle(context.req.raw);
  }
  const paramOverrides = new WeakMap<Request, string>();
  const handle = createWebhookRouter({
    ...options,
    resolveProviderKey: (request) =>
      paramOverrides.get(request) ?? extractTrailingPathSegment(request),
  });
  return (context: HonoWebhookRouterContextLike) => {
    const routeParam =
      context.req.param?.("provider")?.trim() || context.req.param?.("channel")?.trim();
    if (routeParam) {
      paramOverrides.set(context.req.raw, routeParam);
    }
    return handle(context.req.raw);
  };
}

/** Minimal structural type matching TanStack Start server route handler input with optional route `params`. */
export interface TanStackWebhookRouterContextLike extends TanStackRouteContextLike {
  params?: Record<string, string | undefined>;
}

/**
 * Multi-provider TanStack Start server route adapter:
 * `handlers: { POST: createTanStackWebhookRouter({ providers: router, ... }) }`.
 */
export function createTanStackWebhookRouter(
  options: WebhookRouterOptions,
): (context: TanStackWebhookRouterContextLike) => Promise<Response> {
  if (options.resolveProviderKey) {
    const handle = createWebhookRouter(options);
    return (context: TanStackWebhookRouterContextLike) => handle(context.request);
  }
  const paramOverrides = new WeakMap<Request, string>();
  const handle = createWebhookRouter({
    ...options,
    resolveProviderKey: (request) =>
      paramOverrides.get(request) ?? extractTrailingPathSegment(request),
  });
  return (context: TanStackWebhookRouterContextLike) => {
    const routeParam = context.params?.provider?.trim() || context.params?.channel?.trim();
    if (routeParam) {
      paramOverrides.set(context.request, routeParam);
    }
    return handle(context.request);
  };
}

/** Minimal structural type matching Next.js App Router dynamic route context (sync or Next.js 15+ async `params`). */
export interface NextRouteContextLike {
  params?:
    | Record<string, string | readonly string[] | undefined>
    | Promise<Record<string, string | readonly string[] | undefined>>;
}

function extractFirstParamValue(value: string | readonly string[] | undefined): string | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === "string") {
        const trimmed = item.trim();
        if (trimmed.length > 0) return trimmed;
      }
    }
  }
  return undefined;
}

/**
 * Multi-provider Next.js App Router dynamic route adapter (`/api/webhooks/[provider]/route.ts`):
 * `export const POST = createNextWebhookRouter({ providers: router, ... })`.
 */
export function createNextWebhookRouter(
  options: WebhookRouterOptions,
): (request: Request, context?: NextRouteContextLike) => Promise<Response> {
  if (options.resolveProviderKey) {
    const handle = createWebhookRouter(options);
    return (request: Request) => handle(request);
  }
  const paramOverrides = new WeakMap<Request, string>();
  const handle = createWebhookRouter({
    ...options,
    resolveProviderKey: (request) =>
      paramOverrides.get(request) ?? extractTrailingPathSegment(request),
  });
  return async (request: Request, context?: NextRouteContextLike): Promise<Response> => {
    if (context?.params !== undefined) {
      let resolvedParams: Record<string, string | readonly string[] | undefined> | undefined;
      try {
        resolvedParams = await context.params;
      } catch (error) {
        await safeInvokeRouterErrorHook(options.onError, error, request, undefined);
        const status = mapErrorToHttpStatus(error);
        return options.errorResponse
          ? options.errorResponse(error, status, undefined)
          : defaultErrorResponse("router", error, status);
      }
      const routeParam =
        extractFirstParamValue(resolvedParams?.provider) ??
        extractFirstParamValue(resolvedParams?.channel);
      if (routeParam) {
        paramOverrides.set(request, routeParam);
      }
    }
    return handle(request);
  };
}

export {
  createNodeWebhookHandler,
  createNodeWebhookRouter,
  type NodeIncomingMessageLike,
  type NodeServerResponseLike,
} from "./node.js";
