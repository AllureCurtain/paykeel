import { getPaymentRouter } from "../../../lib/paykeel";

export const dynamic = "force-dynamic";

export async function GET(): Promise<Response> {
  const router = getPaymentRouter();
  return Response.json(
    { channels: router.listChannels() },
    { headers: { "Cache-Control": "no-store" } },
  );
}
