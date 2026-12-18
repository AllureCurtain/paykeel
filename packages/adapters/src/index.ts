import {
  isPaymentError,
  type NormalizedWebhookEvent,
  type PaymentError,
  type PaymentProvider,
} from "@paykeel/core";

export interface WebhookHandlerOptions {
  provider: Pick<PaymentProvider, "name" | "verifyAndParseWebhook">;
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
  /** Optional custom HTTP response returned when verification or handling fails. */
  errorResponse?: (error: unknown, defaultStatus: number) => Response;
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
  if (!isPaymentError(error)) return "Webhook processing failed.";
  switch (error.code) {
    case "signature_invalid":
      return "Invalid webhook signature.";
    case "validation":
      return "Invalid webhook payload.";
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
    status === 405 ? "method_not_allowed" : isPaymentError(error) ? error.code : "internal_error";
  return new Response(JSON.stringify({ received: false, code, message: safeMessage }), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function mapErrorToHttpStatus(error: unknown): number {
  if (!isPaymentError(error)) return 500;
  switch (error.code) {
    case "signature_invalid":
    case "validation":
      return 400;
    case "unauthorized":
      return 401;
    case "forbidden":
      return 403;
    case "unsupported":
      // Return 200 for ignored/unhandled webhook event types so providers do not retry forever.
      return 200;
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
  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== "POST") {
      const methodError = new Error("Method Not Allowed");
      return options.errorResponse
        ? options.errorResponse(methodError, 405)
        : defaultErrorResponse(options.provider.name, methodError, 405, { Allow: "POST" });
    }

    let event: NormalizedWebhookEvent;
    try {
      event = await options.provider.verifyAndParseWebhook(request);
    } catch (error) {
      if (isPaymentError(error) && error.code === "unsupported") {
        // Safely acknowledge valid-signature events that Paykeel intentionally ignores.
        await safeInvokeHook(options.onIgnored, error, request);
        return options.errorResponse
          ? options.errorResponse(error, 200)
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
