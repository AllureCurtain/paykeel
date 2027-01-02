import { getDb } from "../../../../lib/database";
import { getRequestUserId } from "../../../../lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface OrderQueryRow extends Record<string, unknown> {
  order_id: string;
  provider: string;
  sku: string;
  status: string;
  amount: string | number;
  currency: string;
  refunded_amount: string | number;
  paid_at: Date | string | null;
  entitlement_expires_at: Date | string | null;
}

function toIsoString(value: Date | string | null | undefined): string | undefined {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString() : value;
}

export async function GET(
  request: Request,
  context: { params: Promise<{ orderId: string }> },
): Promise<Response> {
  const userId = await getRequestUserId(request);
  if (!userId) return Response.json({ error: "Authentication required." }, { status: 401 });

  const { orderId } = await context.params;
  const query =
    "SELECT o.order_id, o.provider, o.sku, o.status, o.amount, o.currency, o.refunded_amount, o.paid_at, e.expires_at AS entitlement_expires_at FROM orders o LEFT JOIN entitlements e ON e.user_id = o.user_id WHERE o.order_id = $1 AND o.user_id = $2";
  const rows = await getDb().unsafe<OrderQueryRow>(query, [orderId, userId]);
  const order = rows[0];
  if (!order) return Response.json({ error: "Order not found." }, { status: 404 });

  return Response.json(
    {
      orderId: order.order_id,
      provider: order.provider,
      sku: order.sku,
      status: order.status,
      amount: Number(order.amount),
      currency: order.currency.trim(),
      refundedAmount: Number(order.refunded_amount),
      paidAt: toIsoString(order.paid_at),
      entitlementExpiresAt: toIsoString(order.entitlement_expires_at),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
