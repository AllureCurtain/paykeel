import { createNextWebhookRouter, type NextRouteContextLike } from "paykeel/adapters";
import { processWebhookAtomically } from "../../../../lib/billing";
import { getPaymentRouter } from "../../../../lib/paykeel";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

type NextWebhookPostHandler = (
  request: Request,
  context?: NextRouteContextLike,
) => Promise<Response>;

const handlersByRouter = new WeakMap<object, NextWebhookPostHandler>();

function getWebhookPostHandler(): NextWebhookPostHandler {
  const router = getPaymentRouter();
  let handler = handlersByRouter.get(router);
  if (!handler) {
    handler = createNextWebhookRouter({
      providers: router,
      onEvent: async (event) => {
        await processWebhookAtomically(event);
      },
      onError: (error, _request, providerKey) => {
        console.error(`[paykeel:${providerKey ?? "router"}] webhook error:`, error);
      },
    });
    handlersByRouter.set(router, handler);
  }
  return handler;
}

export async function POST(request: Request, context?: NextRouteContextLike): Promise<Response> {
  return getWebhookPostHandler()(request, context);
}
