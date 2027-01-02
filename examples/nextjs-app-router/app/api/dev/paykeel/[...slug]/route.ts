import { getDevCheckoutHandler, isMockCheckoutEnabled } from "../../../../../lib/paykeel";
import { POST as handleWebhookPost } from "../../../webhooks/[provider]/route";

export const dynamic = "force-dynamic";

function handleDevRequest(request: Request): Promise<Response> | Response {
  // Hard production guard: never expose the local mock checkout simulator in production.
  if (!isMockCheckoutEnabled()) {
    return new Response("Not Found", { status: 404 });
  }

  const handler = getDevCheckoutHandler((signedWebhookRequest) =>
    handleWebhookPost(signedWebhookRequest, {
      params: Promise.resolve({ provider: "mock" }),
    }),
  );

  if (!handler) {
    return new Response("Not Found", { status: 404 });
  }

  return handler(request);
}

export async function GET(request: Request): Promise<Response> {
  return handleDevRequest(request);
}

export async function POST(request: Request): Promise<Response> {
  return handleDevRequest(request);
}
