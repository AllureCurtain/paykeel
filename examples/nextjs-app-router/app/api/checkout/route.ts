import { type CheckoutMode, isPaymentError } from "paykeel";
import { getPaymentRouter, PRODUCT_CATALOG } from "../../../lib/paykeel";

export const dynamic = "force-dynamic";

interface CheckoutRequestBody {
  sku?: string;
  channel?: string;
  mode?: CheckoutMode;
  customerEmail?: string;
}

export async function POST(request: Request): Promise<Response> {
  let body: CheckoutRequestBody;
  try {
    body = (await request.json()) as CheckoutRequestBody;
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

  // TODO: Persist the pending order in PostgreSQL BEFORE calling router.createCheckout():
  // INSERT INTO orders (order_id, provider, sku, amount, currency, status)
  // VALUES ($1, $2, $3, $4, $5, 'pending');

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
      cancelUrl: `${appUrl}/pricing?canceled=1`,
      metadata: {
        sku: product.sku,
        order_id: orderId,
      },
    });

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
