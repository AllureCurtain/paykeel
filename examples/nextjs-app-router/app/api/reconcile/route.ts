import { reconcileStalePendingOrders } from "../../../lib/billing";
import { constantTimeEqual } from "../../../lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request: Request): Promise<Response> {
  const expectedToken = process.env.RECONCILE_AUTH_TOKEN?.trim();
  if (!expectedToken) {
    return Response.json({ error: "RECONCILE_AUTH_TOKEN is not configured." }, { status: 500 });
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  const providedToken = match?.[1]?.trim();

  if (!providedToken || !(await constantTimeEqual(expectedToken, providedToken))) {
    return Response.json({ error: "Unauthorized." }, { status: 401 });
  }

  const summary = await reconcileStalePendingOrders();
  return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
}
