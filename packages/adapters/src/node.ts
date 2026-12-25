import { DEFAULT_MAX_WEBHOOK_BODY_BYTES, isPaymentError, PaymentError } from "@paykeel/core";
import {
  concatBytes,
  getProviderMaxWebhookBodyBytes,
  utf8ToBytes,
  validateMaxBodyBytes,
} from "@paykeel/core/internal";
import {
  createWebhookHandler,
  createWebhookRouter,
  type WebhookHandlerOptions,
  type WebhookProviderLike,
  type WebhookRouterOptions,
  type WebhookRouterProviders,
} from "./index.js";

/**
 * Minimal structural interface matching Node.js `http.IncomingMessage`, Express `Request`,
 * Fastify `req.raw` / `FastifyRequest`, Koa `ctx.req`, and NestJS request objects without
 * importing `node:http` or referencing Node-only globals.
 */
export interface NodeIncomingMessageLike extends AsyncIterable<Uint8Array | string> {
  method?: string;
  url?: string;
  originalUrl?: string;
  headers: Record<string, string | readonly string[] | undefined>;
  /** Express / Fastify route params (e.g. `req.params.provider` or `req.params.channel`). */
  params?: Record<string, string | undefined>;
  /** Pre-captured unmodified raw body (e.g. from Express `verify` hook or Fastify rawBody plugin). */
  rawBody?: Uint8Array | ArrayBuffer | string;
  /** Parsed body property (e.g. Express `express.raw()` puts a Uint8Array here, while `express.json()` puts a parsed object). */
  body?: unknown;
  /** Node Readable flag indicating the stream has already been drained. */
  readableEnded?: boolean;
  /** Optional stream destruction hook invoked on payload overflow. */
  destroy?: (error?: Error) => void;
}

/**
 * Minimal structural interface matching Node.js `http.ServerResponse`, Express `Response`,
 * and Fastify `reply.raw` without importing `node:http`.
 */
export interface NodeServerResponseLike {
  statusCode: number;
  setHeader(name: string, value: string | readonly string[]): unknown;
  end(chunk?: Uint8Array | string): unknown;
}

function normalizeNodeHeaders(
  rawHeaders: Record<string, string | readonly string[] | undefined> | undefined,
): Headers {
  const headers = new Headers();
  if (!rawHeaders || typeof rawHeaders !== "object") {
    return headers;
  }
  for (const [name, value] of Object.entries(rawHeaders)) {
    if (typeof value === "string") {
      headers.append(name, value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string") {
          headers.append(name, item);
        }
      }
    }
  }
  return headers;
}

function buildNodeRequestUrl(req: NodeIncomingMessageLike): string {
  const candidate = req.originalUrl ?? req.url ?? "/";
  try {
    return new URL(candidate, "http://localhost").toString();
  } catch {
    return "http://localhost/";
  }
}

function extractTrailingPathSegmentFromUrl(url: string): string | undefined {
  try {
    const pathname = new URL(url).pathname;
    const segments = pathname.split("/").filter((segment) => segment.length > 0);
    const tail = segments[segments.length - 1];
    if (!tail) return undefined;
    const decoded = decodeURIComponent(tail).trim();
    return decoded.length > 0 ? decoded : undefined;
  } catch {
    return undefined;
  }
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.slice().buffer;
}

function createPayloadTooLargeError(providerName: string, maxBodyBytes: number): PaymentError {
  return new PaymentError({
    code: "validation",
    statusCode: 413,
    provider: providerName,
    message: `Webhook payload exceeds maximum allowed size (${maxBodyBytes} bytes).`,
  });
}

function mapNodeBodyErrorToHttpStatus(error: unknown): number {
  if (!isPaymentError(error)) return 500;
  if (error.statusCode === 413) return 413;
  return 400;
}

function buildNodeBodyErrorResponse(
  providerName: string,
  error: unknown,
  status: number,
): Response {
  if (providerName === "alipay") {
    return new Response("failure", {
      status,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  const safeMessage =
    status === 413
      ? "Webhook payload too large."
      : status === 400
        ? "Invalid webhook payload."
        : "Webhook processing failed.";
  if (providerName === "wechat") {
    return new Response(JSON.stringify({ code: "FAIL", message: safeMessage }), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  }
  const code =
    status === 413 ? "payload_too_large" : isPaymentError(error) ? error.code : "internal_error";
  return new Response(JSON.stringify({ received: false, code, message: safeMessage }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

async function writeWebResponseToNode(
  response: Response,
  res: NodeServerResponseLike,
): Promise<void> {
  res.statusCode = response.status;
  response.headers.forEach((value, key) => {
    res.setHeader(key, value);
  });
  const bodyBytes = new Uint8Array(await response.arrayBuffer());
  res.end(bodyBytes);
}

async function readNodeRawBody(
  req: NodeIncomingMessageLike,
  headers: Headers,
  maxBodyBytes: number,
  providerName: string,
): Promise<Uint8Array> {
  if (maxBodyBytes > 0) {
    const contentLength = headers.get("content-length")?.trim();
    if (contentLength && /^\d+$/.test(contentLength)) {
      const declaredBytes = Number.parseInt(contentLength, 10);
      if (declaredBytes > maxBodyBytes) {
        req.destroy?.();
        throw createPayloadTooLargeError(providerName, maxBodyBytes);
      }
    }
  }

  if (req.rawBody !== undefined) {
    let bytes: Uint8Array;
    if (req.rawBody instanceof Uint8Array) {
      bytes = new Uint8Array(req.rawBody.buffer, req.rawBody.byteOffset, req.rawBody.byteLength);
    } else if (req.rawBody instanceof ArrayBuffer) {
      bytes = new Uint8Array(req.rawBody);
    } else if (typeof req.rawBody === "string") {
      bytes = utf8ToBytes(req.rawBody);
    } else {
      throw new PaymentError({
        code: "validation",
        provider: providerName,
        message: "Unsupported req.rawBody type. Expected Uint8Array, ArrayBuffer, or string.",
      });
    }
    if (maxBodyBytes > 0 && bytes.byteLength > maxBodyBytes) {
      req.destroy?.();
      throw createPayloadTooLargeError(providerName, maxBodyBytes);
    }
    return bytes;
  }

  if (req.body instanceof Uint8Array) {
    const bytes = new Uint8Array(req.body.buffer, req.body.byteOffset, req.body.byteLength);
    if (maxBodyBytes > 0 && bytes.byteLength > maxBodyBytes) {
      req.destroy?.();
      throw createPayloadTooLargeError(providerName, maxBodyBytes);
    }
    return bytes;
  }

  if (
    req.readableEnded === true ||
    (req.body !== undefined && typeof req.body === "object" && req.body !== null)
  ) {
    throw new PaymentError({
      code: "validation",
      provider: providerName,
      message:
        'Request body stream was already consumed (e.g. by express.json()). Mount this webhook route before JSON body-parsing middleware, use express.raw({ type: "*/*" }), or preserve req.rawBody.',
    });
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req) {
    let bytes: Uint8Array;
    if (typeof chunk === "string") {
      bytes = utf8ToBytes(chunk);
    } else if (chunk instanceof Uint8Array) {
      bytes = new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    } else if (ArrayBuffer.isView(chunk)) {
      const view = chunk as ArrayBufferView;
      bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
    } else {
      throw new PaymentError({
        code: "validation",
        provider: providerName,
        message: "Unsupported request stream chunk type. Expected Uint8Array or string.",
      });
    }
    total += bytes.byteLength;
    if (maxBodyBytes > 0 && total > maxBodyBytes) {
      req.destroy?.();
      throw createPayloadTooLargeError(providerName, maxBodyBytes);
    }
    chunks.push(bytes);
  }
  return concatBytes(...chunks);
}

function resolveProviderMap(input: WebhookRouterProviders): Map<string, WebhookProviderLike> {
  const maybeContainer = (input as { providers?: unknown }).providers;
  const isContainer =
    maybeContainer !== null &&
    typeof maybeContainer === "object" &&
    !Array.isArray(maybeContainer) &&
    typeof (maybeContainer as { verifyAndParseWebhook?: unknown }).verifyAndParseWebhook !==
      "function";
  const rawRecord = isContainer
    ? (maybeContainer as Record<string, WebhookProviderLike>)
    : (input as Record<string, WebhookProviderLike>);
  const out = new Map<string, WebhookProviderLike>();
  for (const [rawKey, provider] of Object.entries(rawRecord)) {
    const key = rawKey.trim();
    if (key) {
      out.set(key, provider);
    }
  }
  return out;
}

/**
 * Pure-Web-Standard webhook adapter for Node.js `http.IncomingMessage`/`ServerResponse`,
 * Express, Fastify, Koa, and NestJS.
 */
export function createNodeWebhookHandler(
  options: WebhookHandlerOptions,
): (req: NodeIncomingMessageLike, res: NodeServerResponseLike) => Promise<void> {
  const handle = createWebhookHandler(options);
  const configuredMaxBodyBytes =
    options.maxBodyBytes !== undefined
      ? validateMaxBodyBytes(options.maxBodyBytes, options.provider.name)
      : undefined;
  const effectiveMaxBodyBytes =
    configuredMaxBodyBytes ??
    getProviderMaxWebhookBodyBytes(options.provider) ??
    DEFAULT_MAX_WEBHOOK_BODY_BYTES;

  return async (req: NodeIncomingMessageLike, res: NodeServerResponseLike): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = buildNodeRequestUrl(req);
    const headers = normalizeNodeHeaders(req.headers);

    if (method !== "POST") {
      const response = await handle(new Request(url, { method, headers }));
      await writeWebResponseToNode(response, res);
      return;
    }

    let rawBytes: Uint8Array;
    try {
      rawBytes = await readNodeRawBody(req, headers, effectiveMaxBodyBytes, options.provider.name);
    } catch (error) {
      const probeRequest = new Request(url, { method, headers });
      if (options.onError) {
        try {
          await options.onError(error, probeRequest);
        } catch {
          // Isolate logger failures.
        }
      }
      const status = mapNodeBodyErrorToHttpStatus(error);
      const response = options.errorResponse
        ? options.errorResponse(error, status)
        : buildNodeBodyErrorResponse(options.provider.name, error, status);
      await writeWebResponseToNode(response, res);
      return;
    }

    const request = new Request(url, {
      method,
      headers,
      body: toArrayBuffer(rawBytes),
    });
    const response = await handle(request);
    await writeWebResponseToNode(response, res);
  };
}

/**
 * Multi-provider pure-Web-Standard webhook router for Node.js `http`, Express, Fastify,
 * Koa, and NestJS. Resolves the provider key from `req.params.provider` / `req.params.channel`
 * when `options.resolveProviderKey` is omitted, falling back to the trailing URL path segment.
 */
export function createNodeWebhookRouter(
  options: WebhookRouterOptions,
): (req: NodeIncomingMessageLike, res: NodeServerResponseLike) => Promise<void> {
  const paramOverrides = new WeakMap<Request, string>();
  const handle = options.resolveProviderKey
    ? createWebhookRouter(options)
    : createWebhookRouter({
        ...options,
        resolveProviderKey: (request) =>
          paramOverrides.get(request) ?? extractTrailingPathSegmentFromUrl(request.url),
      });
  const providerMap = resolveProviderMap(options.providers);

  return async (req: NodeIncomingMessageLike, res: NodeServerResponseLike): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const url = buildNodeRequestUrl(req);
    const headers = normalizeNodeHeaders(req.headers);
    const probeRequest = new Request(url, { method, headers });

    const routeParam = req.params?.provider?.trim() || req.params?.channel?.trim();
    if (!options.resolveProviderKey && routeParam) {
      paramOverrides.set(probeRequest, routeParam);
    }

    if (method !== "POST") {
      const response = await handle(probeRequest);
      await writeWebResponseToNode(response, res);
      return;
    }

    let providerKey: string | undefined;
    if (options.resolveProviderKey) {
      try {
        const resolved = options.resolveProviderKey(probeRequest);
        providerKey =
          typeof resolved === "string" && resolved.trim().length > 0 ? resolved.trim() : undefined;
      } catch {
        // Delegate resolver error handling to `createWebhookRouter`.
        const response = await handle(probeRequest);
        await writeWebResponseToNode(response, res);
        return;
      }
    } else {
      providerKey = routeParam || extractTrailingPathSegmentFromUrl(url);
    }

    const provider = providerKey ? providerMap.get(providerKey) : undefined;
    if (!provider) {
      const response = await handle(probeRequest);
      await writeWebResponseToNode(response, res);
      return;
    }

    const effectiveMaxBodyBytes =
      options.maxBodyBytes !== undefined
        ? validateMaxBodyBytes(options.maxBodyBytes, provider.name)
        : (getProviderMaxWebhookBodyBytes(provider) ?? DEFAULT_MAX_WEBHOOK_BODY_BYTES);

    let rawBytes: Uint8Array;
    try {
      rawBytes = await readNodeRawBody(req, headers, effectiveMaxBodyBytes, provider.name);
    } catch (error) {
      if (options.onError) {
        try {
          await options.onError(error, probeRequest, providerKey);
        } catch {
          // Isolate logger failures.
        }
      }
      const status = mapNodeBodyErrorToHttpStatus(error);
      const response = options.errorResponse
        ? options.errorResponse(error, status, providerKey)
        : buildNodeBodyErrorResponse(provider.name, error, status);
      await writeWebResponseToNode(response, res);
      return;
    }

    const request = new Request(url, {
      method,
      headers,
      body: toArrayBuffer(rawBytes),
    });
    if (!options.resolveProviderKey && routeParam) {
      paramOverrides.set(request, routeParam);
    }
    const response = await handle(request);
    await writeWebResponseToNode(response, res);
  };
}
