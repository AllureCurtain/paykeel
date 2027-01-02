const SESSION_COOKIE = "paykeel_example_session";
const encoder = new TextEncoder();

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function base64UrlDecode(value: string): Uint8Array {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/");
  const padding = "=".repeat((4 - (base64.length % 4)) % 4);
  const binary = atob(base64 + padding);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function getSessionSecret(): string {
  const secret = process.env.PAYKEEL_SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("PAYKEEL_SESSION_SECRET must contain at least 32 characters.");
  }
  return secret;
}

async function sign(payload: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(getSessionSecret()),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(payload)));
}

/**
 * Constant-time string comparison backed by WebCrypto SHA-256 digests so lengths never leak.
 */
export async function constantTimeEqual(expected: string, actual: string): Promise<boolean> {
  const [expectedDigest, actualDigest] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(expected)),
    crypto.subtle.digest("SHA-256", encoder.encode(actual)),
  ]);
  const expectedBytes = new Uint8Array(expectedDigest);
  const actualBytes = new Uint8Array(actualDigest);
  let mismatch = expectedBytes.length ^ actualBytes.length;
  for (let index = 0; index < expectedBytes.length; index += 1) {
    mismatch |= expectedBytes[index]! ^ actualBytes[index]!;
  }
  return mismatch === 0;
}

export async function createSessionCookie(userId: string): Promise<string> {
  const payload = base64UrlEncode(
    encoder.encode(JSON.stringify({ userId, expiresAt: Date.now() + 86_400_000 })),
  );
  return `${payload}.${base64UrlEncode(await sign(payload))}`;
}

export async function getUserIdFromCookie(value: string | undefined): Promise<string | undefined> {
  if (!value) return undefined;
  const separator = value.indexOf(".");
  if (separator <= 0) return undefined;

  const payload = value.slice(0, separator);
  const encodedSignature = value.slice(separator + 1);
  if (!encodedSignature) return undefined;

  let signature: Uint8Array;
  try {
    signature = base64UrlDecode(encodedSignature);
  } catch {
    return undefined;
  }

  const expected = await sign(payload);
  if (signature.length !== expected.length) return undefined;

  let mismatch = 0;
  for (let index = 0; index < expected.length; index += 1) {
    mismatch |= expected[index]! ^ signature[index]!;
  }
  if (mismatch !== 0) return undefined;

  try {
    const decoded = new TextDecoder().decode(base64UrlDecode(payload));
    const session = JSON.parse(decoded) as {
      userId?: unknown;
      expiresAt?: unknown;
    };
    if (
      typeof session.userId !== "string" ||
      session.userId.length === 0 ||
      typeof session.expiresAt !== "number"
    ) {
      return undefined;
    }
    return session.expiresAt > Date.now() ? session.userId : undefined;
  } catch {
    return undefined;
  }
}

export async function getRequestUserId(request: Request): Promise<string | undefined> {
  const cookie = request.headers.get("cookie");
  if (!cookie) return undefined;

  const rawToken = cookie
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${SESSION_COOKIE}=`))
    ?.slice(SESSION_COOKIE.length + 1);
  if (!rawToken) return undefined;

  let decodedToken: string;
  try {
    decodedToken = decodeURIComponent(rawToken);
  } catch {
    return undefined;
  }

  return getUserIdFromCookie(decodedToken);
}

export function sessionCookieHeader(value: string): string {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  return (
    SESSION_COOKIE +
    "=" +
    encodeURIComponent(value) +
    "; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400" +
    secure
  );
}
