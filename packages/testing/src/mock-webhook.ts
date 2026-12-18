import type { NormalizedWebhookEvent } from "@paykeel/core";
import { bytesToHex, hmacSha256Sign } from "@paykeel/core/internal";

export const MOCK_WEBHOOK_SIGNATURE_HEADER = "x-paykeel-mock-signature";

export const DEFAULT_MOCK_WEBHOOK_SECRET = "whsec_paykeel_mock_default_secret";

export interface SignMockWebhookOptions {
  payload: string;
  secret?: string;
  /** Unix epoch timestamp in seconds. Defaults to `Math.floor(Date.now() / 1000)`. */
  timestampSeconds?: number;
}

export async function signMockWebhook(options: SignMockWebhookOptions): Promise<string> {
  const secret = options.secret ?? DEFAULT_MOCK_WEBHOOK_SECRET;
  const timestamp = options.timestampSeconds ?? Math.floor(Date.now() / 1000);
  const signedPayload = `${timestamp}.${options.payload}`;
  const mac = await hmacSha256Sign(secret, signedPayload, "mock");
  return `t=${timestamp},v1=${bytesToHex(mac)}`;
}

export interface CreateMockWebhookRequestOptions {
  event: NormalizedWebhookEvent | string;
  secret?: string;
  url?: string;
  timestampSeconds?: number;
  headers?: Record<string, string>;
}

export async function createMockWebhookRequest(
  options: CreateMockWebhookRequestOptions,
): Promise<Request> {
  const rawBody = typeof options.event === "string" ? options.event : JSON.stringify(options.event);
  const signature = await signMockWebhook({
    payload: rawBody,
    secret: options.secret,
    timestampSeconds: options.timestampSeconds,
  });

  return new Request(options.url ?? "https://example.test/api/webhooks/pay/mock", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      [MOCK_WEBHOOK_SIGNATURE_HEADER]: signature,
      ...options.headers,
    },
    body: rawBody,
  });
}
