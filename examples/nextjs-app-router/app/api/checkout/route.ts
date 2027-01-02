import { type CheckoutMode, isPaymentError } from "paykeel";
import { getDb } from "../../../lib/database";
import { getPaymentRouter, PRODUCT_CATALOG } from "../../../lib/paykeel";
import { getRequestUserId } from "../../../lib/session";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

interface CheckoutRequestBody {
  sku?: string;
  channel?: string;
  mode?: CheckoutMode;
  customerEmail?: string;
}

export async function POST(request: Request): Promise<Response> {
  const userId = await getRequestUserId(request);
  if (!userId) return Response.json({ error: "Authentication required." }, { status: 401 });

  let body: CheckoutRequestBody;
  try {
    const parsed: unknown = await request.json();
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return Response.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    body = parsed as CheckoutRequestBody;
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const sku = typeof body.sku === "string" ? body.sku.trim() : "";
  const product = Object.hasOwn(PRODUCT_CATALOG, sku) ? PRODUCT_CATALOG[sku] : undefined;
  if (!product) {
    return Response.json(
      { error: `Unknown product sku "${sku}".`, availableSkus: Object.keys(PRODUCT_CATALOG) },
      { status: 400 },
    );
  }

  const router = getPaymentRouter();
  const channel =
    typeof body.channel === "string" && body.channel.trim()
      ? body.channel.trim()
      : router.defaultProvider;

  if (!channel || !router.has(channel)) {
    return Response.json(
      { error: `Unsupported or unconfigured channel "${String(channel ?? "")}".` },
      { status: 400 },
    );
  }

  const rawAppUrl = process.env.NEXT_PUBLIC_APP_URL ?? "http://localhost:3000";
  let urlEnd = rawAppUrl.length;
  while (urlEnd > 0 && rawAppUrl.charCodeAt(urlEnd - 1) === 47) {
    urlEnd -= 1;
  }
  const appUrl = rawAppUrl.slice(0, urlEnd);
  const orderId = `ord_${crypto.randomUUID().replaceAll("-", "")}`;
  const db = getDb();

  await db.unsafe(
    "INSERT INTO orders (order_id, user_id, provider, sku, amount, currency, status) VALUES ($1, $2, $3, $4, $5, $6, 'pending')",
    [orderId, userId, channel, product.sku, product.money.amount, product.money.currency],
  );

  try {
    const productId =
      channel === "creem"
        ? product.creemProductId
        : channel === "stripe"
          ? product.stripePriceId
          : undefined;

    const session = await router.createCheckout(channel, {
      orderId,
      subject: product.name,
      paymentType: product.paymentType,
      mode: body.mode,
      money: product.money,
      productId,
      customerEmail: body.customerEmail,
      successUrl: `${appUrl}/checkout/return?orderId=${encodeURIComponent(orderId)}`,
      cancelUrl: `${appUrl}/?canceled=1&orderId=${encodeURIComponent(orderId)}`,
      metadata: {
        sku: product.sku,
        order_id: orderId,
        user_id: userId,
      },
    });

    await db.unsafe(
      "UPDATE orders SET provider_order_id = $1, updated_at = NOW() WHERE order_id = $2 AND user_id = $3",
      [session.providerOrderId ?? null, orderId, userId],
    );

    return Response.json({
      orderId: session.orderId,
      provider: session.provider,
      mode: session.mode,
      checkoutUrl: session.checkoutUrl,
      qrCodeUrl: session.qrCodeUrl,
      clientParams: session.clientParams,
      expiresAt: session.expiresAt,
    });
  } catch (error) {
    if (!isPaymentError(error) || error.isWriteUnknown !== true) {
      await db.unsafe(
        "UPDATE orders SET status = 'failed', updated_at = NOW() WHERE order_id = $1 AND user_id = $2 AND status = 'pending'",
        [orderId, userId],
      );
    }
    if (isPaymentError(error)) {
      const status =
        error.code === "validation" || error.code === "unsupported"
          ? 400
          : error.code === "conflict"
            ? 409
            : 502;
      return Response.json(
        {
          error: error.message,
          code: error.code,
          isWriteUnknown: error.isWriteUnknown,
        },
        { status },
      );
    }
    return Response.json({ error: "Failed to create checkout session." }, { status: 500 });
  }
}
