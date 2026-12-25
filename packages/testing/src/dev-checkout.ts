import {
  type FetchLike,
  formatMoney,
  isPaymentError,
  type NormalizedWebhookEvent,
  PaymentError,
  type PaymentOrder,
  type WebhookEventType,
} from "@paykeel/core";
import { stripTrailingSlashes, trimString } from "@paykeel/core/internal";
import type { MockCheckoutRecord, MockProvider } from "./mock-provider.js";

export type MockCheckoutAction =
  "complete" | "fail" | "expire" | "replay" | "refund" | "dispute" | "fraud";

export interface MockWebhookDeliveryLog {
  orderId: string;
  action: MockCheckoutAction;
  eventId: string;
  eventType: WebhookEventType;
  targetUrl: string;
  status: number;
  ok: boolean;
  responseBody: string;
  deliveredAt: string;
  replayed: boolean;
  error?: string;
}

export interface MockCheckoutServerOptions {
  provider: MockProvider;
  /** Route prefix for the mock checkout endpoints. Defaults to `"/api/dev/paykeel"`. */
  basePath?: string;
  /** Optional target URL for signed webhook POST requests. */
  webhookUrl?: string;
  /**
   * In-process webhook dispatcher (preferred for Cloudflare Workers, Next.js App Router, and unit tests
   * to avoid loopback HTTP deadlocks). When omitted and `webhookUrl` (or checkout `notifyUrl`) is set,
   * falls back to `options.fetch ?? globalThis.fetch`.
   */
  onWebhookRequest?: (request: Request) => Promise<Response>;
  /** Optional custom Web Standard fetch implementation for external webhook delivery. */
  fetch?: FetchLike;
}

const VALID_ACTIONS = new Set<MockCheckoutAction>([
  "complete",
  "fail",
  "expire",
  "replay",
  "refund",
  "dispute",
  "fraud",
]);

const DEFAULT_BASE_PATH = "/api/dev/paykeel";
const MAX_STORED_RESPONSE_BODY_CHARS = 1000;

const HTML_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'",
};

const JSON_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function sanitizeHttpUrl(raw?: string): string | undefined {
  const trimmed = trimString(raw);
  if (!trimmed) return undefined;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.href;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function normalizeBasePath(raw: string | undefined, provider: string): string {
  if (raw === undefined) return DEFAULT_BASE_PATH;
  const trimmed = trimString(raw);
  if (!trimmed?.startsWith("/") || trimmed.startsWith("//")) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: 'basePath must be a root-relative path starting with a single "/".',
    });
  }
  return stripTrailingSlashes(trimmed);
}

function normalizeConfiguredWebhookUrl(
  raw: string | undefined,
  provider: string,
): string | undefined {
  if (raw === undefined) return undefined;
  const safe = sanitizeHttpUrl(raw);
  if (!safe) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "webhookUrl must be a valid http:// or https:// URL.",
    });
  }
  return safe;
}

function truncateText(text: string, maxChars = MAX_STORED_RESPONSE_BODY_CHARS): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

function wantsJsonResponse(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  return accept.includes("application/json") || contentType.includes("application/json");
}

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

function htmlResponse(html: string, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(html, {
    status,
    headers: { ...HTML_HEADERS, ...extraHeaders },
  });
}

function safePublicErrorMessage(error: unknown, fallback: string): string {
  if (!isPaymentError(error)) return fallback;
  switch (error.code) {
    case "not_found":
      return "Order not found.";
    case "conflict":
      return "Order state does not allow the requested action.";
    case "validation":
      return "Invalid mock checkout request.";
    case "unsupported":
      return "Unsupported mock checkout action.";
    default:
      return fallback;
  }
}

function mapErrorStatus(error: unknown): number {
  if (!isPaymentError(error)) return 500;
  switch (error.code) {
    case "not_found":
      return 404;
    case "conflict":
      return 409;
    case "validation":
    case "unsupported":
      return 400;
    default:
      return 500;
  }
}

function renderErrorPage(title: string, message: string, status: number): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} — Paykeel Dev Mock Checkout</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 32px 16px; }
  .card { max-width: 560px; margin: 0 auto; background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 24px; }
  .badge { display: inline-block; font-size: 12px; font-weight: 600; padding: 3px 10px; border-radius: 999px; background: #7f1d1d; color: #fecaca; }
  h1 { font-size: 20px; margin: 12px 0 8px; color: #f8fafc; }
  p { margin: 0; color: #cbd5e1; line-height: 1.5; }
</style>
</head>
<body>
  <main class="card">
    <span class="badge">HTTP ${status}</span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(message)}</p>
  </main>
</body>
</html>`;
  return htmlResponse(html, status);
}

function statusBadgeColors(status: PaymentOrder["status"]): { bg: string; fg: string } {
  switch (status) {
    case "succeeded":
      return { bg: "#14532d", fg: "#bbf7d0" };
    case "failed":
      return { bg: "#7f1d1d", fg: "#fecaca" };
    case "closed":
      return { bg: "#334155", fg: "#cbd5e1" };
    case "refunded":
    case "partially_refunded":
      return { bg: "#4c1d95", fg: "#ddd6fe" };
    default:
      return { bg: "#78350f", fg: "#fde68a" };
  }
}

function renderCheckoutPage(params: {
  order: PaymentOrder;
  checkout?: MockCheckoutRecord;
  lastDelivery?: MockWebhookDeliveryLog;
  hasReplayableEvent: boolean;
  basePath: string;
}): Response {
  const { order, checkout, lastDelivery, hasReplayableEvent, basePath } = params;
  const formattedAmount = formatMoney(order.money);
  const formattedRefunded =
    order.refundedAmount && order.refundedAmount > 0
      ? formatMoney({ amount: order.refundedAmount, currency: order.money.currency })
      : undefined;
  const subject = checkout?.subject ?? order.orderId;
  const actionUrl = `${basePath}/action/${encodeURIComponent(order.orderId)}`;
  const safeSuccessUrl = sanitizeHttpUrl(checkout?.successUrl);
  const safeCancelUrl = sanitizeHttpUrl(checkout?.cancelUrl);
  const colors = statusBadgeColors(order.status);
  const isPending = order.status === "pending";
  const canRefund = order.status === "succeeded" || order.status === "partially_refunded";

  const metadataEntries = Object.entries(order.metadata);
  const metadataRows =
    metadataEntries.length > 0
      ? metadataEntries
          .map(
            ([key, val]) =>
              `<tr><th>${escapeHtml(key)}</th><td><code>${escapeHtml(val)}</code></td></tr>`,
          )
          .join("")
      : `<tr><td colspan="2" class="muted">No metadata attached</td></tr>`;

  const returnLinks: string[] = [];
  if (safeSuccessUrl) {
    returnLinks.push(
      `<a class="link" href="${escapeHtml(safeSuccessUrl)}">Return to Merchant (Success URL)</a>`,
    );
  }
  if (safeCancelUrl) {
    returnLinks.push(
      `<a class="link" href="${escapeHtml(safeCancelUrl)}">Return to Merchant (Cancel URL)</a>`,
    );
  }

  const deliveryPanel = lastDelivery
    ? `<section class="panel">
        <h2>Last Webhook Delivery</h2>
        <dl class="kv">
          <dt>Status</dt><dd><span class="pill ${lastDelivery.ok ? "ok" : "err"}">${lastDelivery.status || "ERR"} ${lastDelivery.ok ? "OK" : "FAILED"}${lastDelivery.replayed ? " (REPLAY)" : ""}</span></dd>
          <dt>Event ID</dt><dd><code>${escapeHtml(lastDelivery.eventId)}</code></dd>
          <dt>Event Type</dt><dd><code>${escapeHtml(lastDelivery.eventType)}</code></dd>
          <dt>Target URL</dt><dd><code>${escapeHtml(lastDelivery.targetUrl)}</code></dd>
          ${lastDelivery.error ? `<dt>Error</dt><dd class="err-text">${escapeHtml(lastDelivery.error)}</dd>` : ""}
        </dl>
        <pre class="code-box">${escapeHtml(lastDelivery.responseBody || "(empty response body)")}</pre>
      </section>`
    : `<section class="panel">
        <h2>Last Webhook Delivery</h2>
        <p class="muted">No webhook dispatched yet for this order.</p>
      </section>`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(subject)} — Paykeel Dev Mock Checkout</title>
<style>
  * { box-sizing: border-box; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #e2e8f0; margin: 0; padding: 24px 16px; line-height: 1.5; }
  .wrap { max-width: 720px; margin: 0 auto; display: grid; gap: 16px; }
  .panel { background: #1e293b; border: 1px solid #334155; border-radius: 12px; padding: 20px; }
  .header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .dev-badge { display: inline-block; font-size: 12px; font-weight: 700; letter-spacing: 0.03em; padding: 4px 10px; border-radius: 999px; background: #1d4ed8; color: #dbeafe; }
  .status-badge { display: inline-block; font-size: 12px; font-weight: 700; text-transform: uppercase; padding: 4px 10px; border-radius: 999px; background: ${colors.bg}; color: ${colors.fg}; }
  h1 { margin: 0 0 4px; font-size: 22px; color: #f8fafc; }
  h2 { margin: 0 0 12px; font-size: 15px; color: #f8fafc; }
  .amount { font-size: 28px; font-weight: 700; color: #38bdf8; margin: 8px 0 16px; }
  .kv { display: grid; grid-template-columns: 140px 1fr; gap: 6px 12px; margin: 0; font-size: 14px; }
  .kv dt { color: #94a3b8; }
  .kv dd { margin: 0; word-break: break-all; }
  code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 13px; background: #0f172a; padding: 2px 6px; border-radius: 4px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th, td { text-align: left; padding: 8px; border-bottom: 1px solid #334155; }
  th { color: #94a3b8; width: 35%; font-weight: 600; }
  .actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
  button { cursor: pointer; border: 1px solid transparent; border-radius: 8px; padding: 10px 14px; font-size: 14px; font-weight: 600; color: #f8fafc; background: #334155; text-align: left; }
  button:hover:not(:disabled) { filter: brightness(1.12); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-success { background: #15803d; }
  .btn-danger { background: #b91c1c; }
  .btn-warn { background: #b45309; }
  .btn-info { background: #1d4ed8; }
  .btn-purple { background: #6d28d9; }
  .redirect-opt { display: flex; align-items: center; gap: 8px; margin-bottom: 14px; font-size: 13px; color: #cbd5e1; }
  .links { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 12px; }
  .link { color: #38bdf8; text-decoration: none; font-size: 14px; }
  .link:hover { text-decoration: underline; }
  .muted { color: #94a3b8; margin: 0; font-size: 13px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .pill.ok { background: #14532d; color: #bbf7d0; }
  .pill.err { background: #7f1d1d; color: #fecaca; }
  .err-text { color: #fca5a5; }
  .code-box { margin: 12px 0 0; padding: 12px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; overflow-x: auto; font-size: 12px; color: #cbd5e1; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
  <main class="wrap">
    <section class="panel">
      <div class="header">
        <span class="dev-badge">Paykeel Dev Mock Checkout</span>
        <span class="status-badge">${escapeHtml(order.status)}</span>
      </div>
      <h1>${escapeHtml(subject)}</h1>
      <div class="amount">${escapeHtml(formattedAmount)}</div>
      <dl class="kv">
        <dt>Provider</dt><dd><code>${escapeHtml(order.provider)}</code></dd>
        <dt>Order ID</dt><dd><code>${escapeHtml(order.orderId)}</code></dd>
        <dt>Provider Order</dt><dd><code>${escapeHtml(order.providerOrderId)}</code></dd>
        <dt>Payment Type</dt><dd><code>${escapeHtml(checkout?.paymentType ?? "one_time")}</code></dd>
        <dt>Checkout Mode</dt><dd><code>${escapeHtml(checkout?.mode ?? "redirect")}</code></dd>
        ${checkout ? `<dt>Quantity</dt><dd>${checkout.quantity}</dd>` : ""}
        ${checkout?.productId ? `<dt>Product ID</dt><dd><code>${escapeHtml(checkout.productId)}</code></dd>` : ""}
        ${formattedRefunded ? `<dt>Refunded</dt><dd>${escapeHtml(formattedRefunded)}</dd>` : ""}
      </dl>
      ${returnLinks.length > 0 ? `<div class="links">${returnLinks.join("")}</div>` : ""}
    </section>

    <section class="panel">
      <h2>Simulate Gateway Actions</h2>
      <form method="POST" action="${escapeHtml(actionUrl)}">
        ${
          safeSuccessUrl || safeCancelUrl
            ? `<label class="redirect-opt"><input type="checkbox" name="redirect" value="1"> Redirect to merchant return URL after completing/failing/expiring</label>`
            : ""
        }
        <div class="actions">
          <button type="submit" name="action" value="complete" class="btn-success"${isPending ? "" : " disabled"}>Simulate Payment Succeeded</button>
          <button type="submit" name="action" value="fail" class="btn-danger"${isPending ? "" : " disabled"}>Simulate Payment Failed</button>
          <button type="submit" name="action" value="expire" class="btn-warn"${isPending ? "" : " disabled"}>Simulate Order Expired / Closed</button>
          <button type="submit" name="action" value="replay" class="btn-info"${hasReplayableEvent ? "" : " disabled"}>Replay Last Webhook (Test Idempotency)</button>
          <button type="submit" name="action" value="refund" class="btn-purple"${canRefund ? "" : " disabled"}>Simulate Full Refund</button>
          <button type="submit" name="action" value="dispute">Simulate Dispute Created</button>
          <button type="submit" name="action" value="fraud">Simulate Fraud Warning</button>
        </div>
      </form>
    </section>

    <section class="panel">
      <h2>Metadata</h2>
      <table>
        <tbody>${metadataRows}</tbody>
      </table>
    </section>

    ${deliveryPanel}
  </main>
</body>
</html>`;

  return htmlResponse(html, 200);
}

interface ParsedActionBody {
  action?: string;
  redirect?: string;
  amount?: number;
}

async function parseActionBody(request: Request, provider: string): Promise<ParsedActionBody> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("application/json")) {
    let parsed: unknown;
    try {
      parsed = await request.json();
    } catch (cause) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Action request body is not valid JSON.",
        cause,
      });
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Action JSON body must be a plain object.",
      });
    }
    const obj = parsed as Record<string, unknown>;
    let amount: number | undefined;
    if (obj.amount !== undefined) {
      if (typeof obj.amount !== "number" || !Number.isSafeInteger(obj.amount) || obj.amount <= 0) {
        throw new PaymentError({
          code: "validation",
          provider,
          message: "amount must be a positive safe integer in minor currency units.",
        });
      }
      amount = obj.amount;
    }
    const redirect =
      obj.redirect === true || obj.redirect === "1" || obj.redirect === "true"
        ? "1"
        : typeof obj.redirect === "string"
          ? obj.redirect
          : undefined;
    return {
      action: typeof obj.action === "string" ? obj.action.trim() : undefined,
      redirect,
      amount,
    };
  }

  const rawText = await request.text();
  const params = new URLSearchParams(rawText);
  const rawAmount = params.get("amount")?.trim();
  let amount: number | undefined;
  if (rawAmount) {
    if (!/^\d+$/.test(rawAmount)) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "amount must be a positive safe integer in minor currency units.",
      });
    }
    const parsedAmount = Number.parseInt(rawAmount, 10);
    if (!Number.isSafeInteger(parsedAmount) || parsedAmount <= 0) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "amount must be a positive safe integer in minor currency units.",
      });
    }
    amount = parsedAmount;
  }

  return {
    action: params.get("action")?.trim() || undefined,
    redirect: params.get("redirect")?.trim() || undefined,
    amount,
  };
}

/**
 * Pure Web Standard local visual checkout simulator `(request: Request) => Promise<Response>`.
 * Mount under a dev-only route prefix (default `"/api/dev/paykeel"`) to render interactive
 * HTML checkout pages, JSON order-polling responses, and signed webhook deliveries with zero
 * merchant credentials or Node.js dependencies.
 */
export function createMockCheckoutServer(
  options: MockCheckoutServerOptions,
): (request: Request) => Promise<Response> {
  const { provider, onWebhookRequest } = options;
  const basePath = normalizeBasePath(options.basePath, provider.name);
  const configuredWebhookUrl = normalizeConfiguredWebhookUrl(options.webhookUrl, provider.name);
  const fetchImpl = options.fetch;

  const lastEventByOrderId = new Map<string, NormalizedWebhookEvent>();
  const lastDeliveryByOrderId = new Map<string, MockWebhookDeliveryLog>();
  let refundSequence = 0;

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const pathname = url.pathname;
    const method = request.method.toUpperCase();
    const prefersJson = wantsJsonResponse(request);

    if (pathname !== basePath && !pathname.startsWith(`${basePath}/`)) {
      return prefersJson
        ? jsonResponse({ ok: false, code: "not_found", message: "Route not found." }, 404)
        : renderErrorPage("Not Found", "Mock checkout route not found.", 404);
    }

    const relativePath = pathname.slice(basePath.length);
    const segments = relativePath.split("/").filter((s) => s.length > 0);

    // GET ${basePath}/checkout/:orderId
    if (segments.length === 2 && segments[0] === "checkout") {
      if (method !== "GET" && method !== "HEAD") {
        return renderErrorPage("Method Not Allowed", "Use GET to view mock checkout.", 405);
      }
      let orderId: string;
      try {
        orderId = decodeURIComponent(segments[1]!);
      } catch {
        return renderErrorPage("Bad Request", "Invalid orderId encoding.", 400);
      }
      try {
        const order = await provider.getOrder({ orderId });
        const checkout = provider.getCheckoutRecord(order.orderId);
        return renderCheckoutPage({
          order,
          checkout,
          lastDelivery: lastDeliveryByOrderId.get(order.orderId),
          hasReplayableEvent: lastEventByOrderId.has(order.orderId),
          basePath,
        });
      } catch (error) {
        const status = mapErrorStatus(error);
        const msg = safePublicErrorMessage(error, "Order lookup failed.");
        return renderErrorPage(status === 404 ? "Order Not Found" : "Error", msg, status);
      }
    }

    // GET ${basePath}/api/orders/:orderId
    if (segments.length === 3 && segments[0] === "api" && segments[1] === "orders") {
      if (method !== "GET") {
        return jsonResponse(
          { ok: false, code: "method_not_allowed", message: "Method Not Allowed." },
          405,
          { Allow: "GET" },
        );
      }
      let orderId: string;
      try {
        orderId = decodeURIComponent(segments[2]!);
      } catch {
        return jsonResponse({ ok: false, code: "validation", message: "Invalid orderId." }, 400);
      }
      try {
        const order = await provider.getOrder({ orderId });
        const checkout = provider.getCheckoutRecord(order.orderId);
        const lastDelivery = lastDeliveryByOrderId.get(order.orderId) ?? null;
        return jsonResponse({ order, checkout: checkout ?? null, lastDelivery }, 200);
      } catch (error) {
        const status = mapErrorStatus(error);
        return jsonResponse(
          {
            ok: false,
            code: isPaymentError(error) ? error.code : "internal_error",
            message: safePublicErrorMessage(error, "Order lookup failed."),
          },
          status,
        );
      }
    }

    // POST ${basePath}/action/:orderId
    if (segments.length === 2 && segments[0] === "action") {
      if (method !== "POST") {
        return prefersJson
          ? jsonResponse(
              { ok: false, code: "method_not_allowed", message: "Method Not Allowed." },
              405,
              { Allow: "POST" },
            )
          : renderErrorPage("Method Not Allowed", "Use POST to submit mock checkout actions.", 405);
      }

      let orderId: string;
      try {
        orderId = decodeURIComponent(segments[1]!);
      } catch {
        return prefersJson
          ? jsonResponse({ ok: false, code: "validation", message: "Invalid orderId." }, 400)
          : renderErrorPage("Bad Request", "Invalid orderId encoding.", 400);
      }

      try {
        const body = await parseActionBody(request, provider.name);
        if (!body.action || !VALID_ACTIONS.has(body.action as MockCheckoutAction)) {
          throw new PaymentError({
            code: "validation",
            provider: provider.name,
            message: `Invalid action "${String(body.action ?? "")}". Expected one of: complete, fail, expire, replay, refund, dispute, fraud.`,
          });
        }
        const action = body.action as MockCheckoutAction;

        const existingOrder = await provider.getOrder({ orderId });
        const checkout = provider.getCheckoutRecord(existingOrder.orderId);

        let event: NormalizedWebhookEvent;
        let replayed = false;

        switch (action) {
          case "complete":
            event = provider.completeOrder(existingOrder.orderId);
            break;
          case "fail":
            event = provider.failOrder(existingOrder.orderId);
            break;
          case "expire":
            event = provider.createCloseOrderEvent(existingOrder.orderId);
            break;
          case "replay": {
            const previous = lastEventByOrderId.get(existingOrder.orderId);
            if (!previous) {
              throw new PaymentError({
                code: "conflict",
                provider: provider.name,
                message: `No previous webhook event exists to replay for order "${existingOrder.orderId}".`,
              });
            }
            event = previous;
            replayed = true;
            break;
          }
          case "refund": {
            const remaining = existingOrder.money.amount - (existingOrder.refundedAmount ?? 0);
            const refundAmount = body.amount ?? remaining;
            if (refundAmount <= 0) {
              throw new PaymentError({
                code: "conflict",
                provider: provider.name,
                message: `Order "${existingOrder.orderId}" has no remaining refundable amount.`,
              });
            }
            refundSequence += 1;
            const refundId = `dev_ref_${existingOrder.orderId}_${refundSequence}`;
            const refundResult = await provider.refund({
              orderId: existingOrder.orderId,
              refundId,
              money: { amount: refundAmount, currency: existingOrder.money.currency },
            });
            event = provider.createRefundEvent(refundResult.refundId, "succeeded");
            break;
          }
          case "dispute":
            event = provider.createRiskEvent(existingOrder.orderId, "dispute.created");
            break;
          case "fraud":
            event = provider.createRiskEvent(existingOrder.orderId, "fraud.warning");
            break;
        }

        lastEventByOrderId.set(existingOrder.orderId, event);

        const targetWebhookUrl =
          configuredWebhookUrl ??
          sanitizeHttpUrl(checkout?.notifyUrl) ??
          `https://paykeel.local/api/webhooks/pay/${encodeURIComponent(provider.name)}`;

        const signedRequest = await provider.createSignedWebhookRequest(event, {
          url: targetWebhookUrl,
        });

        let delivery: MockWebhookDeliveryLog;
        const deliveredAt = new Date().toISOString();
        if (onWebhookRequest) {
          try {
            const webhookRes = await onWebhookRequest(signedRequest);
            const responseBody = truncateText(await webhookRes.text());
            delivery = {
              orderId: existingOrder.orderId,
              action,
              eventId: event.eventId,
              eventType: event.type,
              targetUrl: targetWebhookUrl,
              status: webhookRes.status,
              ok: webhookRes.ok,
              responseBody,
              deliveredAt,
              replayed,
            };
          } catch (dispatchError) {
            delivery = {
              orderId: existingOrder.orderId,
              action,
              eventId: event.eventId,
              eventType: event.type,
              targetUrl: targetWebhookUrl,
              status: 0,
              ok: false,
              responseBody: "",
              deliveredAt,
              replayed,
              error: isPaymentError(dispatchError)
                ? `Webhook dispatch failed (${dispatchError.code}).`
                : "Webhook dispatch failed.",
            };
          }
        } else if (configuredWebhookUrl || sanitizeHttpUrl(checkout?.notifyUrl)) {
          const activeFetch = fetchImpl ?? globalThis.fetch;
          try {
            const webhookRes = await activeFetch(signedRequest);
            const responseBody = truncateText(await webhookRes.text());
            delivery = {
              orderId: existingOrder.orderId,
              action,
              eventId: event.eventId,
              eventType: event.type,
              targetUrl: targetWebhookUrl,
              status: webhookRes.status,
              ok: webhookRes.ok,
              responseBody,
              deliveredAt,
              replayed,
            };
          } catch (dispatchError) {
            delivery = {
              orderId: existingOrder.orderId,
              action,
              eventId: event.eventId,
              eventType: event.type,
              targetUrl: targetWebhookUrl,
              status: 0,
              ok: false,
              responseBody: "",
              deliveredAt,
              replayed,
              error: isPaymentError(dispatchError)
                ? `Webhook dispatch failed (${dispatchError.code}).`
                : "Webhook dispatch failed.",
            };
          }
        } else {
          delivery = {
            orderId: existingOrder.orderId,
            action,
            eventId: event.eventId,
            eventType: event.type,
            targetUrl: targetWebhookUrl,
            status: 0,
            ok: false,
            responseBody: "",
            deliveredAt,
            replayed,
            error: "No webhookUrl or onWebhookRequest configured.",
          };
        }

        lastDeliveryByOrderId.set(existingOrder.orderId, delivery);
        const updatedOrder = await provider.getOrder({ orderId: existingOrder.orderId });

        if (prefersJson) {
          return jsonResponse({ ok: true, action, order: updatedOrder, event, delivery }, 200);
        }

        const safeSuccessUrl = sanitizeHttpUrl(checkout?.successUrl);
        const safeCancelUrl = sanitizeHttpUrl(checkout?.cancelUrl);
        let redirectTarget = `${basePath}/checkout/${encodeURIComponent(existingOrder.orderId)}`;
        if (body.redirect === "1") {
          if (action === "complete" && safeSuccessUrl) {
            redirectTarget = safeSuccessUrl;
          } else if ((action === "expire" || action === "fail") && safeCancelUrl) {
            redirectTarget = safeCancelUrl;
          }
        }

        return new Response(null, {
          status: 303,
          headers: {
            Location: redirectTarget,
            "Cache-Control": "no-store",
          },
        });
      } catch (error) {
        const status = mapErrorStatus(error);
        const message = safePublicErrorMessage(error, "Failed to execute action.");
        if (prefersJson) {
          return jsonResponse(
            {
              ok: false,
              code: isPaymentError(error) ? error.code : "internal_error",
              message,
            },
            status,
          );
        }
        return renderErrorPage("Action Failed", message, status);
      }
    }

    return prefersJson
      ? jsonResponse({ ok: false, code: "not_found", message: "Route not found." }, 404)
      : renderErrorPage("Not Found", "Mock checkout route not found.", 404);
  };
}
