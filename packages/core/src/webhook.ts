import { PaymentError } from "./errors.js";
import type { WebhookInput } from "./types.js";

export interface ExtractedRawWebhook {
  headers: Headers;
  rawBytes: Uint8Array;
  rawText: string;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function toHeaders(headers: Headers | Record<string, string | undefined>): Headers {
  if (headers instanceof Headers) {
    return headers;
  }
  const out = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") {
      out.set(key, value);
    }
  }
  return out;
}

/**
 * Extracts unmodified raw bytes and headers from a Web Standard `Request` or `RawWebhookInput`
 * prior to JSON parsing so cryptographic signature checks always run on exact wire bytes.
 */
export async function extractRawWebhook(
  input: WebhookInput,
  provider?: string,
): Promise<ExtractedRawWebhook> {
  if (typeof Request !== "undefined" && input instanceof Request) {
    if (input.bodyUsed) {
      throw new PaymentError({
        code: "validation",
        provider,
        message:
          "Webhook Request body has already been consumed. Pass the untouched Request directly to verifyAndParseWebhook without calling request.json() first.",
      });
    }
    const buffer = await input.arrayBuffer();
    const rawBytes = new Uint8Array(buffer);
    return {
      headers: input.headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
    };
  }

  if (!input || typeof input !== "object" || !("rawBody" in input) || !("headers" in input)) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid webhook input: expected a Web Standard Request or { headers, rawBody }.",
    });
  }

  const headers = toHeaders(input.headers);
  const { rawBody } = input;

  if (typeof rawBody === "string") {
    return {
      headers,
      rawBytes: textEncoder.encode(rawBody),
      rawText: rawBody,
    };
  }
  if (rawBody instanceof Uint8Array) {
    return {
      headers,
      rawBytes: rawBody,
      rawText: textDecoder.decode(rawBody),
    };
  }
  if (rawBody instanceof ArrayBuffer) {
    const rawBytes = new Uint8Array(rawBody);
    return {
      headers,
      rawBytes,
      rawText: textDecoder.decode(rawBytes),
    };
  }

  throw new PaymentError({
    code: "validation",
    provider,
    message: "Invalid rawBody type: expected string, Uint8Array, or ArrayBuffer.",
  });
}
