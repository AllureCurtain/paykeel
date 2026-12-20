import { PaymentError } from "../errors.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// RFC 5208 / X.509 ASN.1 DER AlgorithmIdentifier for rsaEncryption (OID 1.2.840.113549.1.1.1) + NULL
const RSA_ALGORITHM_IDENTIFIER = new Uint8Array([
  0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00,
]);

const PKCS8_VERSION_ZERO = new Uint8Array([0x02, 0x01, 0x00]);

const MAX_CRYPTO_KEY_CACHE_SIZE = 256;
const cryptoKeyCache = new Map<string, Promise<CryptoKey>>();

function getCachedCryptoKey(cacheKey: string): Promise<CryptoKey> | undefined {
  const cached = cryptoKeyCache.get(cacheKey);
  if (cached) {
    // Refresh insertion order for lightweight LRU eviction
    cryptoKeyCache.delete(cacheKey);
    cryptoKeyCache.set(cacheKey, cached);
  }
  return cached;
}

function setCachedCryptoKey(cacheKey: string, keyPromise: Promise<CryptoKey>): void {
  if (cryptoKeyCache.size >= MAX_CRYPTO_KEY_CACHE_SIZE) {
    const oldestKey = cryptoKeyCache.keys().next().value;
    if (oldestKey !== undefined) {
      cryptoKeyCache.delete(oldestKey);
    }
  }
  cryptoKeyCache.set(cacheKey, keyPromise);
}

async function importWithGlobalCache(
  cacheKey: string,
  loader: () => Promise<CryptoKey>,
): Promise<CryptoKey> {
  const cached = getCachedCryptoKey(cacheKey);
  if (cached) return cached;
  const promise = loader();
  setCachedCryptoKey(cacheKey, promise);
  try {
    return await promise;
  } catch (error) {
    if (cryptoKeyCache.get(cacheKey) === promise) {
      cryptoKeyCache.delete(cacheKey);
    }
    throw error;
  }
}

/** Clears the internal WebCrypto `CryptoKey` cache (intended for tests). */
export function clearWebCryptoKeyCache(): void {
  cryptoKeyCache.clear();
}

function assertSubtleCrypto(provider?: string): SubtleCrypto {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) {
    throw new PaymentError({
      code: "unsupported",
      provider,
      message: "WebCrypto API (crypto.subtle) is required in this runtime.",
    });
  }
  return subtle;
}

export function utf8ToBytes(input: string | Uint8Array): Uint8Array {
  return typeof input === "string" ? textEncoder.encode(input) : input;
}

export function bytesToUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes);
}

export function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
  }
  return btoa(parts.join(""));
}

export function base64ToBytes(base64: string, provider?: string): Uint8Array {
  const normalized = base64
    .replace(/[\r\n\s]/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (normalized.length === 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Empty Base64 payload or cryptographic key.",
    });
  }
  const padded =
    normalized.length % 4 === 0 ? normalized : normalized + "=".repeat(4 - (normalized.length % 4));
  try {
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid Base64 encoded payload or cryptographic key.",
      cause,
    });
  }
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

export function hexToBytes(hex: string, provider?: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  if (clean.length === 0 || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
    throw new PaymentError({
      code: "signature_invalid",
      provider,
      message: "Malformed hexadecimal digest.",
    });
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

/**
 * Constant-time byte comparison to prevent timing side-channel leaks during signature checks.
 */
export function timingSafeEqual(a: Uint8Array | string, b: Uint8Array | string): boolean {
  const bytesA = utf8ToBytes(a);
  const bytesB = utf8ToBytes(b);
  const maxLen = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < maxLen; i++) {
    const byteA = i < bytesA.length ? bytesA[i]! : 0;
    const byteB = i < bytesB.length ? bytesB[i]! : 0;
    diff |= byteA ^ byteB;
  }
  return diff === 0;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength &&
    bytes.buffer instanceof ArrayBuffer
  ) {
    // Full-buffer view: WebCrypto reads the ArrayBuffer without mutating it, so zero-copy is safe.
    return bytes.buffer;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function encodeDerLength(length: number): Uint8Array {
  if (length < 0x80) {
    return new Uint8Array([length]);
  }
  const octets: number[] = [];
  let remaining = length;
  while (remaining > 0) {
    octets.unshift(remaining & 0xff);
    remaining >>>= 8;
  }
  return new Uint8Array([0x80 | octets.length, ...octets]);
}

function encodeDerTlv(tag: number, content: Uint8Array): Uint8Array {
  const lenBytes = encodeDerLength(content.length);
  const out = new Uint8Array(1 + lenBytes.length + content.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(content, 1 + lenBytes.length);
  return out;
}

interface DerElement {
  tag: number;
  start: number;
  contentStart: number;
  end: number;
}

function readDerElement(
  der: Uint8Array,
  offset: number,
  limit: number,
  provider?: string,
): DerElement {
  if (offset + 2 > limit) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Truncated ASN.1 DER structure.",
    });
  }
  const tag = der[offset]!;
  const lenByte = der[offset + 1]!;
  let length = 0;
  let contentStart = offset + 2;

  if ((lenByte & 0x80) === 0) {
    length = lenByte;
  } else {
    const numLenOctets = lenByte & 0x7f;
    if (numLenOctets === 0 || numLenOctets > 4 || contentStart + numLenOctets > limit) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Invalid ASN.1 DER length encoding.",
      });
    }
    // Canonical DER (ITU-T X.690 10.1): long form must be minimal — no leading 0x00 octet and
    // never used for lengths that fit in the short form (< 128).
    if (der[contentStart] === 0x00) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Non-canonical ASN.1 DER length encoding: leading zero octet.",
      });
    }
    for (let i = 0; i < numLenOctets; i++) {
      length = length * 256 + der[contentStart + i]!;
    }
    if (length < 0x80) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Non-canonical ASN.1 DER length encoding: long form used for short length.",
      });
    }
    contentStart += numLenOctets;
  }

  const end = contentStart + length;
  if (end < contentStart || end > limit) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "ASN.1 DER element length exceeds buffer bounds.",
    });
  }

  return { tag, start: offset, contentStart, end };
}

/**
 * Reads the byte offset immediately after the outer ASN.1 SEQUENCE header (`0x30 + DER length`)
 * and validates that the declared length fits cleanly within the DER buffer.
 */
function skipOuterDerSequenceHeader(der: Uint8Array, provider?: string): number {
  const outer = readDerElement(der, 0, der.length, provider);
  if (outer.tag !== 0x30 || outer.end !== der.length) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid RSA key DER structure: missing or mismatched outer ASN.1 SEQUENCE.",
    });
  }
  return outer.contentStart;
}

/**
 * Extracts the raw X.509 `SubjectPublicKeyInfo` (SPKI) DER slice from an ASN.1 DER-encoded
 * X.509 certificate (`-----BEGIN CERTIFICATE-----`) with zero external dependencies.
 *
 * RFC 5280 structure:
 *   Certificate ::= SEQUENCE {
 *     tbsCertificate SEQUENCE {
 *       version         [0] EXPLICIT Version DEFAULT v1,
 *       serialNumber    INTEGER,
 *       signature       AlgorithmIdentifier,
 *       issuer          Name,
 *       validity        Validity,
 *       subject         Name,
 *       subjectPublicKeyInfo SubjectPublicKeyInfo,
 *       ...
 *     }, ...
 *   }
 */
export function extractSpkiFromX509Certificate(certDer: Uint8Array, provider?: string): Uint8Array {
  const certSeq = readDerElement(certDer, 0, certDer.length, provider);
  if (certSeq.tag !== 0x30 || certSeq.start !== 0 || certSeq.end !== certDer.length) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid X.509 certificate DER: missing outer SEQUENCE or trailing bytes.",
    });
  }

  const tbs = readDerElement(certDer, certSeq.contentStart, certSeq.end, provider);
  if (tbs.tag !== 0x30) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid X.509 certificate DER: missing tbsCertificate SEQUENCE.",
    });
  }

  let cursor = tbs.contentStart;
  let field = readDerElement(certDer, cursor, tbs.end, provider);

  // Optional explicit [0] version tag (0xA0) present on X.509 v2/v3 certificates
  if (field.tag === 0xa0) {
    cursor = field.end;
    field = readDerElement(certDer, cursor, tbs.end, provider);
  }

  // Skip serialNumber (INTEGER), signature (SEQUENCE), issuer (SEQUENCE), validity (SEQUENCE), subject (SEQUENCE)
  const expectedTags = [0x02, 0x30, 0x30, 0x30, 0x30] as const;
  for (const expectedTag of expectedTags) {
    if (field.tag !== expectedTag) {
      throw new PaymentError({
        code: "validation",
        provider,
        message: "Invalid X.509 tbsCertificate structure while locating SubjectPublicKeyInfo.",
      });
    }
    cursor = field.end;
    field = readDerElement(certDer, cursor, tbs.end, provider);
  }

  if (field.tag !== 0x30) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid X.509 certificate DER: SubjectPublicKeyInfo is not an ASN.1 SEQUENCE.",
    });
  }

  return certDer.slice(field.start, field.end);
}

/**
 * Wraps a PKCS#1 `RSAPrivateKey` DER payload in a standard RFC 5208 PKCS#8 `PrivateKeyInfo`
 * envelope so `crypto.subtle.importKey("pkcs8", ...)` accepts it natively across all edge runtimes.
 */
export function wrapPkcs1PrivateKeyToPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const privateKeyOctetString = encodeDerTlv(0x04, pkcs1Der);
  const inner = concatBytes(PKCS8_VERSION_ZERO, RSA_ALGORITHM_IDENTIFIER, privateKeyOctetString);
  return encodeDerTlv(0x30, inner);
}

/**
 * Wraps a PKCS#1 `RSAPublicKey` DER payload in a standard X.509 SPKI `SubjectPublicKeyInfo`
 * envelope so `crypto.subtle.importKey("spki", ...)` accepts it natively.
 */
export function wrapPkcs1PublicKeyToSpki(pkcs1PubDer: Uint8Array): Uint8Array {
  const bitStringPayload = concatBytes(new Uint8Array([0x00]), pkcs1PubDer);
  const bitString = encodeDerTlv(0x03, bitStringPayload);
  return encodeDerTlv(0x30, concatBytes(RSA_ALGORITHM_IDENTIFIER, bitString));
}

// DER content octets of OID 1.2.840.113549.1.1.1 (rsaEncryption)
const RSA_ENCRYPTION_OID_CONTENT = new Uint8Array([
  0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01,
]);

function isCanonicalRsaSpkiDer(der: Uint8Array, provider?: string): boolean {
  const outer = readDerElement(der, 0, der.length, provider);
  if (outer.tag !== 0x30 || outer.end !== der.length) return false;
  const algorithm = readDerElement(der, outer.contentStart, outer.end, provider);
  if (algorithm.tag !== 0x30) return false;
  const oid = readDerElement(der, algorithm.contentStart, algorithm.end, provider);
  if (oid.tag !== 0x06 || oid.end - oid.contentStart !== RSA_ENCRYPTION_OID_CONTENT.length) {
    return false;
  }
  for (let i = 0; i < RSA_ENCRYPTION_OID_CONTENT.length; i++) {
    if (der[oid.contentStart + i] !== RSA_ENCRYPTION_OID_CONTENT[i]) return false;
  }
  const bitString = readDerElement(der, algorithm.end, outer.end, provider);
  return bitString.tag === 0x03 && bitString.end === outer.end;
}

function decodePemOrRawBase64(
  pemOrBase64: string,
  provider?: string,
): { label: string | null; der: Uint8Array } {
  // Normalize literal "\n" / "\r\n" escapes commonly produced by single-line env var editors
  // (Cloudflare Workers Secrets, Vercel, .dev.vars). Backslash is never valid in Base64.
  const trimmed = pemOrBase64.replace(/\\r\\n|\\n/g, "\n").trim();
  const beginCount = (trimmed.match(/-----BEGIN /g) ?? []).length;
  const endCount = (trimmed.match(/-----END /g) ?? []).length;
  if (beginCount > 1 || endCount > 1) {
    throw new PaymentError({
      code: "validation",
      provider,
      message:
        "Multiple PEM blocks detected. Provide only a single leaf/platform certificate or key, not a certificate chain.",
    });
  }
  // Tolerate optional OpenSSL bag attributes or comments outside the PEM block,
  // while strictly requiring matching BEGIN and END labels.
  const match = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]+?)-----END \1-----/.exec(trimmed);
  if (match) {
    return {
      label: match[1]!.trim(),
      der: base64ToBytes(match[2]!, provider),
    };
  }
  if (trimmed.includes("-----BEGIN") || trimmed.includes("-----END")) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Malformed PEM key header or mismatched BEGIN/END boundaries.",
    });
  }
  return {
    label: null,
    der: base64ToBytes(trimmed, provider),
  };
}

function normalizeToPkcs8Der(pemOrBase64: string, provider?: string): Uint8Array {
  const { label, der } = decodePemOrRawBase64(pemOrBase64, provider);
  if (label === "PRIVATE KEY") {
    return der;
  }
  if (label === "RSA PRIVATE KEY") {
    return wrapPkcs1PrivateKeyToPkcs8(der);
  }
  if (label !== null) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Unsupported private key PEM type "${label}". Expected PRIVATE KEY or RSA PRIVATE KEY.`,
    });
  }

  // Bare Base64 without PEM headers (common in Alipay Open Platform key tools):
  // Both PKCS#8 and PKCS#1 start with SEQUENCE -> INTEGER version (0x02, 0x01, 0x00 or 0x01).
  // In PKCS#8 the next tag is SEQUENCE (0x30 AlgorithmIdentifier); in PKCS#1 it is INTEGER (0x02 modulus).
  const bodyOffset = skipOuterDerSequenceHeader(der, provider);
  if (
    bodyOffset + 3 >= der.length ||
    der[bodyOffset] !== 0x02 ||
    der[bodyOffset + 1] !== 0x01 ||
    (der[bodyOffset + 2] !== 0x00 && der[bodyOffset + 2] !== 0x01)
  ) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Invalid RSA private key DER payload.",
    });
  }
  const nextTag = der[bodyOffset + 3];
  if (nextTag === 0x30) {
    return der;
  }
  if (nextTag === 0x02) {
    return wrapPkcs1PrivateKeyToPkcs8(der);
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: "Unrecognized RSA private key ASN.1 structure.",
  });
}

function normalizeToSpkiDer(pemOrBase64: string, provider?: string): Uint8Array {
  const { label, der } = decodePemOrRawBase64(pemOrBase64, provider);
  if (label === "PUBLIC KEY") {
    return der;
  }
  if (label === "RSA PUBLIC KEY") {
    return wrapPkcs1PublicKeyToSpki(der);
  }
  if (label === "CERTIFICATE" || label === "X509 CERTIFICATE") {
    return extractSpkiFromX509Certificate(der, provider);
  }
  if (label !== null) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: `Unsupported public key PEM type "${label}". Expected PUBLIC KEY, RSA PUBLIC KEY, or CERTIFICATE.`,
    });
  }

  // Bare Base64 public key: SPKI starts with SEQUENCE -> SEQUENCE (0x30 AlgorithmIdentifier),
  // PKCS#1 RSAPublicKey starts with SEQUENCE -> INTEGER (0x02 modulus), and a bare Base64
  // X.509 certificate also starts with SEQUENCE -> SEQUENCE (tbsCertificate), so disambiguate
  // the two nested structures by inspecting their first inner element.
  const bodyOffset = skipOuterDerSequenceHeader(der, provider);
  if (bodyOffset >= der.length) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Truncated RSA public key DER payload.",
    });
  }
  const nextTag = der[bodyOffset];
  if (nextTag === 0x02) {
    return wrapPkcs1PublicKeyToSpki(der);
  }
  if (nextTag === 0x30) {
    const first = readDerElement(der, bodyOffset, der.length, provider);
    const innerFirstTag = first.contentStart < first.end ? der[first.contentStart] : undefined;
    // tbsCertificate starts with optional [0] version (0xA0) or INTEGER serialNumber (0x02).
    // An SPKI AlgorithmIdentifier starts with OID (0x06) instead.
    if (innerFirstTag === 0xa0 || innerFirstTag === 0x02) {
      return extractSpkiFromX509Certificate(der, provider);
    }
    if (isCanonicalRsaSpkiDer(der, provider)) {
      return der;
    }
    throw new PaymentError({
      code: "validation",
      provider,
      message:
        "Unrecognized RSA public key ASN.1 structure: expected SPKI, PKCS#1, or X.509 certificate.",
    });
  }
  throw new PaymentError({
    code: "validation",
    provider,
    message: "Unrecognized RSA public key ASN.1 structure.",
  });
}

async function hashCryptoCacheKey(
  subtle: SubtleCrypto,
  namespace: string,
  material: string | Uint8Array,
): Promise<string> {
  // Store only an irreversible SHA-256 digest as the LRU map key so plaintext private keys,
  // webhook secrets, and AES APIv3 keys never remain pinned in module-level memory.
  const digest = await subtle.digest("SHA-256", toArrayBuffer(utf8ToBytes(material)));
  return `${namespace}:${bytesToHex(new Uint8Array(digest))}`;
}

async function loadRsaPrivateKey(
  subtle: SubtleCrypto,
  privateKeyPemOrBase64: string,
  provider?: string,
): Promise<CryptoKey> {
  const pkcs8Der = normalizeToPkcs8Der(privateKeyPemOrBase64, provider);
  try {
    return await subtle.importKey(
      "pkcs8",
      toArrayBuffer(pkcs8Der),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Failed to import RSA private key into WebCrypto.",
      cause,
    });
  }
}

async function loadRsaPublicKey(
  subtle: SubtleCrypto,
  publicKeyPemOrBase64: string,
  provider?: string,
): Promise<CryptoKey> {
  const spkiDer = normalizeToSpkiDer(publicKeyPemOrBase64, provider);
  try {
    return await subtle.importKey(
      "spki",
      toArrayBuffer(spkiDer),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
  } catch (cause) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "Failed to import RSA public key into WebCrypto.",
      cause,
    });
  }
}

async function loadHmacKey(
  subtle: SubtleCrypto,
  secretBytes: Uint8Array,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  return subtle.importKey(
    "raw",
    toArrayBuffer(secretBytes),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

async function loadAesGcmDecryptKey(
  subtle: SubtleCrypto,
  keyBytes: Uint8Array,
): Promise<CryptoKey> {
  return subtle.importKey("raw", toArrayBuffer(keyBytes), { name: "AES-GCM" }, false, ["decrypt"]);
}

async function importRsaPrivateKey(
  subtle: SubtleCrypto,
  privateKeyPemOrBase64: string,
  provider?: string,
): Promise<CryptoKey> {
  const cacheKey = await hashCryptoCacheKey(subtle, "rsa-sign", privateKeyPemOrBase64);
  return importWithGlobalCache(cacheKey, () =>
    loadRsaPrivateKey(subtle, privateKeyPemOrBase64, provider),
  );
}

async function importRsaPublicKey(
  subtle: SubtleCrypto,
  publicKeyPemOrBase64: string,
  provider?: string,
): Promise<CryptoKey> {
  const cacheKey = await hashCryptoCacheKey(subtle, "rsa-verify", publicKeyPemOrBase64);
  return importWithGlobalCache(cacheKey, () =>
    loadRsaPublicKey(subtle, publicKeyPemOrBase64, provider),
  );
}

async function importHmacKey(
  subtle: SubtleCrypto,
  secretBytes: Uint8Array,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  const cacheKey = await hashCryptoCacheKey(subtle, `hmac-${usage}`, secretBytes);
  return importWithGlobalCache(cacheKey, () => loadHmacKey(subtle, secretBytes, usage));
}

async function importAesGcmDecryptKey(
  subtle: SubtleCrypto,
  keyBytes: Uint8Array,
): Promise<CryptoKey> {
  const cacheKey = await hashCryptoCacheKey(subtle, "aes-gcm-decrypt", keyBytes);
  return importWithGlobalCache(cacheKey, () => loadAesGcmDecryptKey(subtle, keyBytes));
}

export async function rsaSignSha256(
  privateKeyPemOrBase64: string,
  message: string | Uint8Array,
  provider?: string,
): Promise<string> {
  const subtle = assertSubtleCrypto(provider);
  const cryptoKey = await importRsaPrivateKey(subtle, privateKeyPemOrBase64, provider);
  const sigBuffer = await subtle.sign(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    toArrayBuffer(utf8ToBytes(message)),
  );
  return bytesToBase64(new Uint8Array(sigBuffer));
}

export async function rsaVerifySha256(
  publicKeyPemOrBase64: string,
  message: string | Uint8Array,
  signatureBase64: string,
  provider?: string,
): Promise<boolean> {
  const subtle = assertSubtleCrypto(provider);
  const cryptoKey = await importRsaPublicKey(subtle, publicKeyPemOrBase64, provider);

  let signatureBytes: Uint8Array;
  try {
    signatureBytes = base64ToBytes(signatureBase64, provider);
  } catch {
    return false;
  }

  return subtle.verify(
    "RSASSA-PKCS1-v1_5",
    cryptoKey,
    toArrayBuffer(signatureBytes),
    toArrayBuffer(utf8ToBytes(message)),
  );
}

export async function hmacSha256Sign(
  secret: string | Uint8Array,
  message: string | Uint8Array,
  provider?: string,
): Promise<Uint8Array> {
  const subtle = assertSubtleCrypto(provider);
  const secretBytes = utf8ToBytes(secret);
  if (secretBytes.length === 0) {
    throw new PaymentError({
      code: "validation",
      provider,
      message: "HMAC secret key must not be empty.",
    });
  }
  const key = await importHmacKey(subtle, secretBytes, "sign");
  const mac = await subtle.sign("HMAC", key, toArrayBuffer(utf8ToBytes(message)));
  return new Uint8Array(mac);
}

export async function hmacSha256Verify(
  secret: string | Uint8Array,
  message: string | Uint8Array,
  expectedMac: Uint8Array,
  provider?: string,
): Promise<boolean> {
  const subtle = assertSubtleCrypto(provider);
  const secretBytes = utf8ToBytes(secret);
  if (secretBytes.length === 0 || expectedMac.length === 0) {
    return false;
  }
  const key = await importHmacKey(subtle, secretBytes, "verify");
  return subtle.verify(
    "HMAC",
    key,
    toArrayBuffer(expectedMac),
    toArrayBuffer(utf8ToBytes(message)),
  );
}

export interface Aes256GcmDecryptInput {
  /** 32-byte key (e.g. WeChat Pay APIv3 32-character ASCII key). */
  key: string | Uint8Array;
  /** 12-byte initialization vector / nonce. */
  nonce: string | Uint8Array;
  /** Base64-encoded ciphertext concatenated with 16-byte GCM authentication tag. */
  ciphertextBase64: string;
  /** Optional AEAD additional authenticated data (AAD). */
  associatedData?: string | Uint8Array;
  provider?: string;
}

interface PreparedAesGcmDecrypt {
  subtle: SubtleCrypto;
  keyBytes: Uint8Array;
  ivBytes: Uint8Array;
  ciphertextBytes: Uint8Array;
  associatedDataBytes?: Uint8Array;
}

function prepareAes256GcmDecrypt(input: Aes256GcmDecryptInput): PreparedAesGcmDecrypt {
  const subtle = assertSubtleCrypto(input.provider);
  const keyBytes = utf8ToBytes(input.key);
  if (keyBytes.length !== 32) {
    throw new PaymentError({
      code: "validation",
      provider: input.provider,
      message: `AES-256-GCM key must be exactly 32 bytes (received ${keyBytes.length} bytes).`,
    });
  }
  const ivBytes = utf8ToBytes(input.nonce);
  if (ivBytes.length === 0) {
    throw new PaymentError({
      code: "validation",
      provider: input.provider,
      message: "AES-256-GCM nonce must not be empty.",
    });
  }
  let ciphertextBytes: Uint8Array;
  try {
    ciphertextBytes = base64ToBytes(input.ciphertextBase64, input.provider);
  } catch (cause) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: input.provider,
      message: "Malformed Base64 AES-256-GCM ciphertext.",
      cause,
    });
  }
  if (ciphertextBytes.length < 16) {
    throw new PaymentError({
      code: "signature_invalid",
      provider: input.provider,
      message: "AES-256-GCM ciphertext is shorter than the 16-byte authentication tag.",
    });
  }
  return {
    subtle,
    keyBytes,
    ivBytes,
    ciphertextBytes,
    ...(input.associatedData !== undefined
      ? { associatedDataBytes: utf8ToBytes(input.associatedData) }
      : {}),
  };
}

async function decryptAes256Gcm(
  prepared: PreparedAesGcmDecrypt,
  cryptoKeyPromise: Promise<CryptoKey>,
  provider?: string,
): Promise<Uint8Array> {
  const cryptoKey = await cryptoKeyPromise;
  const algorithm: AesGcmParams = {
    name: "AES-GCM",
    iv: toArrayBuffer(prepared.ivBytes),
    tagLength: 128,
    ...(prepared.associatedDataBytes !== undefined
      ? { additionalData: toArrayBuffer(prepared.associatedDataBytes) }
      : {}),
  };

  try {
    const plainBuffer = await prepared.subtle.decrypt(
      algorithm,
      cryptoKey,
      toArrayBuffer(prepared.ciphertextBytes),
    );
    return new Uint8Array(plainBuffer);
  } catch (cause) {
    throw new PaymentError({
      code: "signature_invalid",
      provider,
      message: "AES-256-GCM authentication tag verification or decryption failed.",
      cause,
    });
  }
}

export async function aes256GcmDecrypt(input: Aes256GcmDecryptInput): Promise<Uint8Array> {
  const prepared = prepareAes256GcmDecrypt(input);
  const cryptoKeyPromise = importAesGcmDecryptKey(prepared.subtle, prepared.keyBytes);
  return decryptAes256Gcm(prepared, cryptoKeyPromise, input.provider);
}

function getCryptoStoreMaterialKey(material: string | Uint8Array): string {
  return typeof material === "string" ? `s:${material}` : `b:${bytesToHex(material)}`;
}

/**
 * Per-provider-instance lazy WebCrypto key store.
 *
 * Keys are resolved once per distinct configured key material and cached as `Promise<CryptoKey>`
 * (also deduplicating concurrent first-use imports). Because the store lives inside the provider
 * instance closure, there is no cross-tenant eviction thrash, no SHA-256 cache-key hashing, and
 * keys are naturally reclaimed when the provider instance is garbage collected.
 *
 * Use the module-level `rsaSignSha256` / `rsaVerifySha256` / ... functions when providers are
 * constructed per request; they share a bounded global LRU cache keyed by SHA-256 digests.
 */
export interface CryptoKeyStore {
  rsaSignSha256(
    privateKeyPemOrBase64: string,
    message: string | Uint8Array,
    provider?: string,
  ): Promise<string>;
  rsaVerifySha256(
    publicKeyPemOrBase64: string,
    message: string | Uint8Array,
    signatureBase64: string,
    provider?: string,
  ): Promise<boolean>;
  hmacSha256Sign(
    secret: string | Uint8Array,
    message: string | Uint8Array,
    provider?: string,
  ): Promise<Uint8Array>;
  hmacSha256Verify(
    secret: string | Uint8Array,
    message: string | Uint8Array,
    expectedMac: Uint8Array,
    provider?: string,
  ): Promise<boolean>;
  aes256GcmDecrypt(input: Aes256GcmDecryptInput): Promise<Uint8Array>;
}

export function createCryptoKeyStore(): CryptoKeyStore {
  const keyCache = new Map<string, Promise<CryptoKey>>();

  const getKey = (cacheKey: string, loader: () => Promise<CryptoKey>): Promise<CryptoKey> => {
    const existing = keyCache.get(cacheKey);
    if (existing) return existing;
    const promise = loader();
    keyCache.set(cacheKey, promise);
    promise.catch(() => {
      if (keyCache.get(cacheKey) === promise) {
        keyCache.delete(cacheKey);
      }
    });
    return promise;
  };

  return {
    async rsaSignSha256(privateKeyPemOrBase64, message, provider) {
      const subtle = assertSubtleCrypto(provider);
      const cryptoKey = getKey(`rsa-sign:${privateKeyPemOrBase64}`, () =>
        loadRsaPrivateKey(subtle, privateKeyPemOrBase64, provider),
      );
      const sigBuffer = await subtle.sign(
        "RSASSA-PKCS1-v1_5",
        await cryptoKey,
        toArrayBuffer(utf8ToBytes(message)),
      );
      return bytesToBase64(new Uint8Array(sigBuffer));
    },

    async rsaVerifySha256(publicKeyPemOrBase64, message, signatureBase64, provider) {
      const subtle = assertSubtleCrypto(provider);
      const cryptoKey = getKey(`rsa-verify:${publicKeyPemOrBase64}`, () =>
        loadRsaPublicKey(subtle, publicKeyPemOrBase64, provider),
      );
      let signatureBytes: Uint8Array;
      try {
        signatureBytes = base64ToBytes(signatureBase64, provider);
      } catch {
        return false;
      }
      return subtle.verify(
        "RSASSA-PKCS1-v1_5",
        await cryptoKey,
        toArrayBuffer(signatureBytes),
        toArrayBuffer(utf8ToBytes(message)),
      );
    },

    async hmacSha256Sign(secret, message, provider) {
      const subtle = assertSubtleCrypto(provider);
      const secretBytes = utf8ToBytes(secret);
      if (secretBytes.length === 0) {
        throw new PaymentError({
          code: "validation",
          provider,
          message: "HMAC secret key must not be empty.",
        });
      }
      const cryptoKey = getKey(`hmac-sign:${getCryptoStoreMaterialKey(secret)}`, () =>
        loadHmacKey(subtle, secretBytes, "sign"),
      );
      const mac = await subtle.sign("HMAC", await cryptoKey, toArrayBuffer(utf8ToBytes(message)));
      return new Uint8Array(mac);
    },

    async hmacSha256Verify(secret, message, expectedMac, provider) {
      const subtle = assertSubtleCrypto(provider);
      const secretBytes = utf8ToBytes(secret);
      if (secretBytes.length === 0 || expectedMac.length === 0) {
        return false;
      }
      const cryptoKey = getKey(`hmac-verify:${getCryptoStoreMaterialKey(secret)}`, () =>
        loadHmacKey(subtle, secretBytes, "verify"),
      );
      return subtle.verify(
        "HMAC",
        await cryptoKey,
        toArrayBuffer(expectedMac),
        toArrayBuffer(utf8ToBytes(message)),
      );
    },

    async aes256GcmDecrypt(input) {
      const prepared = prepareAes256GcmDecrypt(input);
      const cryptoKeyPromise = getKey(
        `aes-gcm-decrypt:${getCryptoStoreMaterialKey(input.key)}`,
        () => loadAesGcmDecryptKey(prepared.subtle, prepared.keyBytes),
      );
      return decryptAes256Gcm(prepared, cryptoKeyPromise, input.provider);
    },
  };
}
