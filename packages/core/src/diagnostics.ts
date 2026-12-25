import { isPaymentError } from "./errors.js";
import {
  isRecord,
  normalizeBaseUrl,
  normalizeSecretList,
  trimString,
  validateRuntimeMode,
} from "./internal/utils.js";
import { rsaSignSha256, rsaVerifySha256, utf8ToBytes } from "./internal/webcrypto.js";

export type DiagnosticLevel = "pass" | "warn" | "error";

export interface DiagnosticCheck {
  readonly id: string;
  readonly level: DiagnosticLevel;
  readonly message: string;
  readonly hint?: string;
}

export interface ConfigDiagnosticResult {
  readonly ok: boolean;
  readonly provider: string;
  readonly checks: readonly DiagnosticCheck[];
}

const KEYPAIR_CHALLENGE = "paykeel:keypair-check";
const DUMMY_BASE64_SIG = "AA==";

function buildResult(provider: string, checks: DiagnosticCheck[]): ConfigDiagnosticResult {
  return {
    ok: checks.every((check) => check.level !== "error"),
    provider,
    checks,
  };
}

function errorDetail(error: unknown): string {
  if (isPaymentError(error) || error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]" ||
    lower === "0.0.0.0" ||
    lower.endsWith(".localhost")
  );
}

function checkOptionalBaseUrl(
  baseUrl: string | undefined,
  defaultUrl: string,
  provider: string,
  checks: DiagnosticCheck[],
): void {
  if (baseUrl === undefined) return;
  try {
    normalizeBaseUrl(baseUrl, defaultUrl, provider);
    checks.push({
      id: "baseUrl.valid",
      level: "pass",
      message: "baseUrl is a valid http(s) URL.",
    });
  } catch (error) {
    checks.push({
      id: "baseUrl.invalid",
      level: "error",
      message: errorDetail(error),
      hint: `Provide a valid http(s) URL or omit baseUrl to use ${defaultUrl}.`,
    });
  }
}

/**
 * Signs a fixed challenge with `privateKey` and verifies it against `publicKey` using WebCrypto
 * RSASSA-PKCS1-v1_5 + SHA-256. Returns `true` when both keys belong to the same RSA key pair,
 * `false` when both keys are structurally valid but belong to different key pairs, and throws
 * `PaymentError` when either key cannot be imported.
 */
export async function verifyRsaKeyPair(
  privateKey: string,
  publicKey: string,
  provider?: string,
): Promise<boolean> {
  const signature = await rsaSignSha256(privateKey, KEYPAIR_CHALLENGE, provider);
  return rsaVerifySha256(publicKey, KEYPAIR_CHALLENGE, signature, provider);
}

export interface StripeDiagnosticConfig {
  apiKey?: string;
  webhookSecret?: string | readonly string[];
  mode?: string;
  baseUrl?: string;
  integrationIdentifier?: string;
}

export async function diagnoseStripeConfig(
  config: StripeDiagnosticConfig,
): Promise<ConfigDiagnosticResult> {
  const provider = "stripe";
  const checks: DiagnosticCheck[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return buildResult(provider, [
      { id: "config.invalid", level: "error", message: "Stripe config must be a plain object." },
    ]);
  }

  let parsedMode: "test" | "live" | undefined;
  let modeInvalid = false;
  if (config.mode !== undefined) {
    try {
      parsedMode = validateRuntimeMode(config.mode, provider);
    } catch (error) {
      modeInvalid = true;
      checks.push({
        id: "mode.invalid",
        level: "error",
        message: errorDetail(error),
        hint: 'Set mode to "test" or "live", or omit it to infer from the apiKey prefix.',
      });
    }
  }

  const apiKey = trimString(config.apiKey);
  let inferredMode: "test" | "live" | undefined;
  if (!apiKey) {
    checks.push({
      id: "apiKey.missing",
      level: "error",
      message: "Stripe apiKey is missing.",
      hint: "Provide a Stripe restricted key (rk_test_... / rk_live_...) or secret key.",
    });
  } else if (apiKey.startsWith("rk_test_") || apiKey.startsWith("rk_live_")) {
    inferredMode = apiKey.startsWith("rk_test_") ? "test" : "live";
    checks.push({
      id: "apiKey.format",
      level: "pass",
      message: `Stripe restricted API key detected (${inferredMode} mode).`,
    });
  } else if (apiKey.startsWith("sk_test_") || apiKey.startsWith("sk_live_")) {
    inferredMode = apiKey.startsWith("sk_test_") ? "test" : "live";
    checks.push({
      id: "apiKey.restrictedRecommended",
      level: "warn",
      message: `Stripe standard secret key (${inferredMode} mode) detected.`,
      hint: "Prefer a least-privilege Restricted Key (rk_test_... / rk_live_...) in production.",
    });
  } else if (parsedMode) {
    checks.push({
      id: "apiKey.prefixUnknown",
      level: "warn",
      message: `Unrecognized Stripe apiKey prefix; relying on explicit mode "${parsedMode}".`,
      hint: "Standard Stripe keys start with rk_test_, rk_live_, sk_test_, or sk_live_.",
    });
  } else {
    checks.push({
      id: "apiKey.prefixUnknown",
      level: "error",
      message: "Unrecognized Stripe apiKey prefix and no explicit mode provided.",
      hint: 'Use a key starting with rk_test_/rk_live_/sk_test_/sk_live_, or pass mode: "test" | "live".',
    });
  }

  if (!modeInvalid && parsedMode !== undefined) {
    if (inferredMode && parsedMode !== inferredMode) {
      checks.push({
        id: "mode.mismatch",
        level: "error",
        message: `Configured mode "${parsedMode}" conflicts with apiKey prefix ("${inferredMode}").`,
        hint: "Use matching test/live credentials and mode.",
      });
    } else {
      checks.push({
        id: "mode.valid",
        level: "pass",
        message: `Mode "${parsedMode}" matches configuration.`,
      });
    }
  }

  try {
    const secrets = normalizeSecretList(config.webhookSecret, "webhookSecret", provider);
    const nonWhsec = secrets.filter((s) => !s.startsWith("whsec_"));
    if (nonWhsec.length > 0) {
      checks.push({
        id: "webhookSecret.prefix",
        level: "warn",
        message: "One or more Stripe webhookSecret values do not start with 'whsec_'.",
        hint: "Copy the signing secret (whsec_...) from the Stripe Dashboard or Stripe CLI.",
      });
    } else {
      checks.push({
        id: "webhookSecret.format",
        level: "pass",
        message: `Stripe webhookSecret configured (${secrets.length} active signing secret${secrets.length === 1 ? "" : "s"}).`,
      });
    }
  } catch (error) {
    checks.push({
      id: "webhookSecret.missing",
      level: "error",
      message: errorDetail(error),
      hint: "Provide one or more Stripe webhook signing secrets (whsec_...).",
    });
  }

  checkOptionalBaseUrl(config.baseUrl, "https://api.stripe.com", provider, checks);

  if (config.integrationIdentifier !== undefined) {
    const trimmedId = trimString(config.integrationIdentifier);
    if (!trimmedId || trimmedId.length > 200 || !/^[A-Za-z0-9_.-]+$/.test(trimmedId)) {
      checks.push({
        id: "integrationIdentifier.invalid",
        level: "error",
        message:
          "integrationIdentifier must be 1-200 characters matching /^[A-Za-z0-9_.-]+$/ when provided.",
      });
    } else {
      checks.push({
        id: "integrationIdentifier.valid",
        level: "pass",
        message: "integrationIdentifier is configured.",
      });
    }
  }

  return buildResult(provider, checks);
}

export interface CreemDiagnosticConfig {
  apiKey?: string;
  webhookSecret?: string | readonly string[];
  mode?: string;
  baseUrl?: string;
}

export async function diagnoseCreemConfig(
  config: CreemDiagnosticConfig,
): Promise<ConfigDiagnosticResult> {
  const provider = "creem";
  const checks: DiagnosticCheck[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return buildResult(provider, [
      { id: "config.invalid", level: "error", message: "Creem config must be a plain object." },
    ]);
  }

  let parsedMode: "test" | "live" | undefined;
  let modeInvalid = false;
  if (config.mode !== undefined) {
    try {
      parsedMode = validateRuntimeMode(config.mode, provider);
    } catch (error) {
      modeInvalid = true;
      checks.push({
        id: "mode.invalid",
        level: "error",
        message: errorDetail(error),
        hint: 'Set mode to "test" or "live", or omit it to infer from the apiKey prefix.',
      });
    }
  }

  const apiKey = trimString(config.apiKey);
  let inferredMode: "test" | "live" | undefined;
  if (!apiKey) {
    checks.push({
      id: "apiKey.missing",
      level: "error",
      message: "Creem apiKey is missing.",
      hint: "Provide a Creem API key (creem_test_... or creem_live_...).",
    });
  } else if (apiKey.startsWith("creem_test_") || apiKey.startsWith("creem_live_")) {
    inferredMode = apiKey.startsWith("creem_test_") ? "test" : "live";
    checks.push({
      id: "apiKey.format",
      level: "pass",
      message: `Creem API key detected (${inferredMode} mode).`,
    });
  } else if (parsedMode) {
    checks.push({
      id: "apiKey.prefixUnknown",
      level: "warn",
      message: `Unrecognized Creem apiKey prefix; relying on explicit mode "${parsedMode}".`,
      hint: "Standard Creem keys start with creem_test_ or creem_live_.",
    });
  } else {
    checks.push({
      id: "apiKey.prefixUnknown",
      level: "error",
      message: "Unrecognized Creem apiKey prefix and no explicit mode provided.",
      hint: 'Use a key starting with creem_test_/creem_live_, or pass mode: "test" | "live".',
    });
  }

  if (!modeInvalid && parsedMode !== undefined) {
    if (inferredMode && parsedMode !== inferredMode) {
      checks.push({
        id: "mode.mismatch",
        level: "error",
        message: `Configured mode "${parsedMode}" conflicts with apiKey prefix ("${inferredMode}").`,
        hint: "Use matching test/live credentials and mode.",
      });
    } else {
      checks.push({
        id: "mode.valid",
        level: "pass",
        message: `Mode "${parsedMode}" matches configuration.`,
      });
    }
  }

  try {
    const secrets = normalizeSecretList(config.webhookSecret, "webhookSecret", provider);
    checks.push({
      id: "webhookSecret.present",
      level: "pass",
      message: `Creem webhookSecret configured (${secrets.length} active signing secret${secrets.length === 1 ? "" : "s"}).`,
    });
  } catch (error) {
    checks.push({
      id: "webhookSecret.missing",
      level: "error",
      message: errorDetail(error),
      hint: "Provide one or more non-empty Creem webhook signing secrets.",
    });
  }

  const defaultBaseUrl =
    (parsedMode ?? inferredMode) === "test" ? "https://test-api.creem.io" : "https://api.creem.io";
  checkOptionalBaseUrl(config.baseUrl, defaultBaseUrl, provider, checks);

  return buildResult(provider, checks);
}

export interface AlipayDiagnosticConfig {
  appId?: string;
  privateKey?: string;
  alipayPublicKey?: string | readonly string[];
  sellerId?: string;
  sandbox?: boolean;
  defaultNotifyUrl?: string;
  baseUrl?: string;
}

export async function diagnoseAlipayConfig(
  config: AlipayDiagnosticConfig,
): Promise<ConfigDiagnosticResult> {
  const provider = "alipay";
  const checks: DiagnosticCheck[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return buildResult(provider, [
      { id: "config.invalid", level: "error", message: "Alipay config must be a plain object." },
    ]);
  }

  if (!trimString(config.appId)) {
    checks.push({
      id: "appId.missing",
      level: "error",
      message: "Alipay appId is missing.",
      hint: "Copy your application APPID from Alipay Open Platform.",
    });
  } else {
    checks.push({
      id: "appId.present",
      level: "pass",
      message: "Alipay appId is configured.",
    });
  }

  const privateKey = trimString(config.privateKey);
  let privateKeyValid = false;
  if (!privateKey) {
    checks.push({
      id: "privateKey.missing",
      level: "error",
      message: "Alipay privateKey is missing.",
      hint: "Provide your RSA2 (PKCS#8 or PKCS#1) application private key.",
    });
  } else {
    try {
      await rsaSignSha256(privateKey, KEYPAIR_CHALLENGE, provider);
      privateKeyValid = true;
      checks.push({
        id: "privateKey.valid",
        level: "pass",
        message: "Alipay privateKey imported and signed a test challenge successfully.",
      });
    } catch (error) {
      checks.push({
        id: "privateKey.invalid",
        level: "error",
        message: `Alipay privateKey is invalid: ${errorDetail(error)}`,
        hint: "Ensure privateKey is a valid RSA2 PKCS#8/PKCS#1 PEM or Base64 string.",
      });
    }
  }

  let publicKeys: readonly string[] = [];
  try {
    publicKeys = normalizeSecretList(config.alipayPublicKey, "alipayPublicKey", provider);
  } catch (error) {
    checks.push({
      id: "alipayPublicKey.missing",
      level: "error",
      message: errorDetail(error),
      hint: "Provide Alipay's Platform Public Key (支付宝公钥), not your own App Public Key.",
    });
  }

  if (publicKeys.length > 0) {
    let allPublicKeysValid = true;
    let swappedDetected = false;

    for (let index = 0; index < publicKeys.length; index += 1) {
      const pubKey = publicKeys[index]!;
      try {
        await rsaVerifySha256(pubKey, KEYPAIR_CHALLENGE, DUMMY_BASE64_SIG, provider);
      } catch (error) {
        allPublicKeysValid = false;
        checks.push({
          id: "alipayPublicKey.invalid",
          level: "error",
          message: `alipayPublicKey[${index}] is invalid: ${errorDetail(error)}`,
          hint: "Ensure alipayPublicKey is a valid SPKI/PKCS#1/X.509 PEM or Base64 string.",
        });
        continue;
      }

      if (privateKeyValid && privateKey) {
        const matchesOwnPrivateKey = await verifyRsaKeyPair(privateKey, pubKey, provider);
        if (matchesOwnPrivateKey) {
          swappedDetected = true;
          checks.push({
            id: "keypair.swapped",
            level: "error",
            message: `alipayPublicKey[${index}] matches your own privateKey! You likely pasted your App Public Key (应用公钥) instead of Alipay's Platform Public Key (支付宝公钥).`,
            hint: "Download the Alipay Platform Public Key (支付宝公钥) from Alipay Open Platform after uploading your App Public Key.",
          });
        }
      }
    }

    if (allPublicKeysValid) {
      checks.push({
        id: "alipayPublicKey.valid",
        level: "pass",
        message: `All ${publicKeys.length} alipayPublicKey entr${publicKeys.length === 1 ? "y" : "ies"} imported cleanly.`,
      });
      if (privateKeyValid && !swappedDetected) {
        checks.push({
          id: "keypair.distinct",
          level: "pass",
          message: "alipayPublicKey is distinct from your application privateKey.",
        });
      }
    }
  }

  const notifyUrl = trimString(config.defaultNotifyUrl);
  if (!notifyUrl) {
    checks.push({
      id: "defaultNotifyUrl.missing",
      level: "warn",
      message: "defaultNotifyUrl is not set.",
      hint: "Set defaultNotifyUrl or pass notifyUrl on every createCheckout() call so Alipay can deliver asynchronous payment notifications.",
    });
  } else {
    let parsedNotify: URL | undefined;
    try {
      parsedNotify = new URL(notifyUrl);
    } catch {
      checks.push({
        id: "defaultNotifyUrl.invalid",
        level: "error",
        message: `defaultNotifyUrl ("${notifyUrl}") is not a valid URL.`,
        hint: "Provide a publicly reachable https:// webhook URL.",
      });
    }
    if (parsedNotify) {
      if (parsedNotify.protocol !== "https:" && parsedNotify.protocol !== "http:") {
        checks.push({
          id: "defaultNotifyUrl.invalid",
          level: "error",
          message: `defaultNotifyUrl uses unsupported protocol "${parsedNotify.protocol}".`,
          hint: "Use an https:// URL for Alipay webhook callbacks.",
        });
      } else if (
        !config.sandbox &&
        (parsedNotify.protocol !== "https:" || isLocalHostname(parsedNotify.hostname))
      ) {
        checks.push({
          id: "defaultNotifyUrl.insecure",
          level: "warn",
          message: `defaultNotifyUrl ("${notifyUrl}") is non-HTTPS or points to localhost in production mode.`,
          hint: "Alipay production webhooks should target a public https:// endpoint.",
        });
      } else {
        checks.push({
          id: "defaultNotifyUrl.valid",
          level: "pass",
          message: "defaultNotifyUrl is a valid callback URL.",
        });
      }
    }
  }

  if (!config.sandbox && !trimString(config.sellerId)) {
    checks.push({
      id: "sellerId.missing",
      level: "warn",
      message: "sellerId is omitted in production mode.",
      hint: "Configure sellerId (2088... PID) to enforce strict webhook recipient verification.",
    });
  } else if (trimString(config.sellerId)) {
    checks.push({
      id: "sellerId.present",
      level: "pass",
      message: "sellerId is configured for webhook recipient validation.",
    });
  }

  const defaultBaseUrl = config.sandbox
    ? "https://openapi-sandbox.dl.alipaydev.com"
    : "https://openapi.alipay.com";
  checkOptionalBaseUrl(config.baseUrl, defaultBaseUrl, provider, checks);

  return buildResult(provider, checks);
}

export interface WechatDiagnosticConfig {
  appId?: string;
  mchId?: string;
  mchSerialNo?: string;
  privateKey?: string;
  apiV3Key?: string;
  wechatpayPublicKey?: string;
  wechatpayPublicKeyId?: string;
  additionalPublicKeys?: Record<string, string>;
  defaultNotifyUrl?: string;
  baseUrl?: string;
}

export async function diagnoseWechatConfig(
  config: WechatDiagnosticConfig,
): Promise<ConfigDiagnosticResult> {
  const provider = "wechat";
  const checks: DiagnosticCheck[] = [];
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    return buildResult(provider, [
      {
        id: "config.invalid",
        level: "error",
        message: "WeChat Pay config must be a plain object.",
      },
    ]);
  }

  if (!trimString(config.appId)) {
    checks.push({
      id: "appId.missing",
      level: "error",
      message: "WeChat Pay appId is missing.",
    });
  } else {
    checks.push({
      id: "appId.present",
      level: "pass",
      message: "WeChat Pay appId is configured.",
    });
  }

  if (!trimString(config.mchId)) {
    checks.push({
      id: "mchId.missing",
      level: "error",
      message: "WeChat Pay mchId is missing.",
    });
  } else {
    checks.push({
      id: "mchId.present",
      level: "pass",
      message: "WeChat Pay mchId is configured.",
    });
  }

  if (!trimString(config.mchSerialNo)) {
    checks.push({
      id: "mchSerialNo.missing",
      level: "error",
      message: "WeChat Pay merchant certificate serial number (mchSerialNo) is missing.",
    });
  } else {
    checks.push({
      id: "mchSerialNo.present",
      level: "pass",
      message: "WeChat Pay mchSerialNo is configured.",
    });
  }

  const apiV3Key = typeof config.apiV3Key === "string" ? config.apiV3Key : undefined;
  if (!apiV3Key) {
    checks.push({
      id: "apiV3Key.missing",
      level: "error",
      message: "WeChat Pay apiV3Key is missing.",
      hint: "Configure your 32-byte APIv3 secret key from the WeChat Pay Merchant Console.",
    });
  } else {
    const byteLength = utf8ToBytes(apiV3Key).length;
    if (byteLength !== 32) {
      checks.push({
        id: "apiV3Key.length",
        level: "error",
        message: `WeChat Pay apiV3Key must be exactly 32 UTF-8 bytes (received ${byteLength} bytes).`,
        hint: "Check for missing characters, trailing newlines, or non-ASCII characters.",
      });
    } else {
      checks.push({
        id: "apiV3Key.valid",
        level: "pass",
        message: "WeChat Pay apiV3Key is exactly 32 UTF-8 bytes.",
      });
    }
  }

  const privateKey = trimString(config.privateKey);
  let privateKeyValid = false;
  if (!privateKey) {
    checks.push({
      id: "privateKey.missing",
      level: "error",
      message: "WeChat Pay merchant privateKey (apiclient_key.pem) is missing.",
    });
  } else {
    try {
      await rsaSignSha256(privateKey, KEYPAIR_CHALLENGE, provider);
      privateKeyValid = true;
      checks.push({
        id: "privateKey.valid",
        level: "pass",
        message: "WeChat Pay privateKey imported and signed a test challenge successfully.",
      });
    } catch (error) {
      checks.push({
        id: "privateKey.invalid",
        level: "error",
        message: `WeChat Pay privateKey is invalid: ${errorDetail(error)}`,
        hint: "Ensure privateKey is your merchant apiclient_key.pem (PKCS#8 or PKCS#1).",
      });
    }
  }

  const primaryPubKey = trimString(config.wechatpayPublicKey);
  const keyEntries: Array<{ label: string; key: string }> = [];
  if (!primaryPubKey) {
    checks.push({
      id: "wechatpayPublicKey.missing",
      level: "error",
      message: "WeChat Pay platform wechatpayPublicKey is missing.",
      hint: "Provide the WeChat Pay Public Key (pub_key.pem) or platform certificate PEM.",
    });
  } else {
    keyEntries.push({ label: "wechatpayPublicKey", key: primaryPubKey });
  }

  if (config.additionalPublicKeys !== undefined) {
    if (!isRecord(config.additionalPublicKeys)) {
      checks.push({
        id: "additionalPublicKeys.invalid",
        level: "error",
        message:
          "additionalPublicKeys must be a plain object mapping key IDs/serials to PEM strings.",
      });
    } else {
      for (const [serial, value] of Object.entries(config.additionalPublicKeys)) {
        const trimmed = trimString(value);
        if (!trimmed) {
          checks.push({
            id: "additionalPublicKeys.invalid",
            level: "error",
            message: `additionalPublicKeys["${serial}"] must be a non-empty PEM/Base64 string.`,
          });
        } else {
          keyEntries.push({ label: `additionalPublicKeys["${serial}"]`, key: trimmed });
        }
      }
    }
  }

  if (keyEntries.length > 0) {
    let allPubKeysValid = true;
    let swappedDetected = false;

    for (const entry of keyEntries) {
      try {
        await rsaVerifySha256(entry.key, KEYPAIR_CHALLENGE, DUMMY_BASE64_SIG, provider);
      } catch (error) {
        allPubKeysValid = false;
        checks.push({
          id: "wechatpayPublicKey.invalid",
          level: "error",
          message: `${entry.label} is invalid: ${errorDetail(error)}`,
          hint: "Ensure the key is a valid SPKI/PKCS#1 public key or X.509 platform certificate.",
        });
        continue;
      }

      if (privateKeyValid && privateKey) {
        const matchesMerchantKey = await verifyRsaKeyPair(privateKey, entry.key, provider);
        if (matchesMerchantKey) {
          swappedDetected = true;
          checks.push({
            id: "keypair.swapped",
            level: "error",
            message: `${entry.label} matches your merchant privateKey (apiclient_key)! You likely pasted your own apiclient_cert.pem instead of WeChat Pay's Platform Public Key.`,
            hint: "Download the WeChat Pay Public Key (pub_key.pem) or platform certificate from the WeChat Pay Merchant Console.",
          });
        }
      }
    }

    if (allPubKeysValid) {
      checks.push({
        id: "wechatpayPublicKey.valid",
        level: "pass",
        message: `All ${keyEntries.length} WeChat Pay public key entr${keyEntries.length === 1 ? "y" : "ies"} imported cleanly.`,
      });
      if (privateKeyValid && !swappedDetected) {
        checks.push({
          id: "keypair.distinct",
          level: "pass",
          message: "WeChat Pay public key(s) are distinct from merchant privateKey.",
        });
      }
    }
  }

  const pubKeyId = trimString(config.wechatpayPublicKeyId);
  if (!pubKeyId) {
    checks.push({
      id: "wechatpayPublicKeyId.missing",
      level: "warn",
      message: "wechatpayPublicKeyId is not set.",
      hint: "Set wechatpayPublicKeyId (e.g. PUB_KEY_ID_...) to lock webhook verification to WeChat Pay Public Key mode, or use platform certificate serials in additionalPublicKeys.",
    });
  } else if (pubKeyId.startsWith("PUB_KEY_ID_")) {
    checks.push({
      id: "wechatpayPublicKeyId.valid",
      level: "pass",
      message: "wechatpayPublicKeyId uses WeChat Pay Public Key mode (PUB_KEY_ID_...).",
    });
  } else {
    checks.push({
      id: "wechatpayPublicKeyId.prefix",
      level: "warn",
      message: `wechatpayPublicKeyId ("${pubKeyId}") does not start with "PUB_KEY_ID_".`,
      hint: "WeChat Pay Public Key IDs start with PUB_KEY_ID_; if you are using legacy platform certificates, pass the certificate serial number explicitly.",
    });
  }

  const notifyUrl = trimString(config.defaultNotifyUrl);
  if (!notifyUrl) {
    checks.push({
      id: "defaultNotifyUrl.missing",
      level: "warn",
      message: "defaultNotifyUrl is not set.",
      hint: "Set defaultNotifyUrl or pass notifyUrl on every createCheckout() call.",
    });
  } else {
    let parsedNotify: URL | undefined;
    try {
      parsedNotify = new URL(notifyUrl);
    } catch {
      checks.push({
        id: "defaultNotifyUrl.invalid",
        level: "error",
        message: `defaultNotifyUrl ("${notifyUrl}") is not a valid URL.`,
        hint: "WeChat Pay APIv3 requires a valid https:// webhook URL.",
      });
    }
    if (parsedNotify) {
      if (parsedNotify.protocol !== "https:") {
        checks.push({
          id: "defaultNotifyUrl.httpsRequired",
          level: "error",
          message: `defaultNotifyUrl ("${notifyUrl}") must use https:// for WeChat Pay APIv3.`,
          hint: "WeChat Pay rejects non-HTTPS notify_url callbacks.",
        });
      } else if (isLocalHostname(parsedNotify.hostname)) {
        checks.push({
          id: "defaultNotifyUrl.localhost",
          level: "warn",
          message: `defaultNotifyUrl ("${notifyUrl}") points to localhost.`,
          hint: "WeChat Pay servers must be able to reach your notify_url over the public internet.",
        });
      } else {
        checks.push({
          id: "defaultNotifyUrl.valid",
          level: "pass",
          message: "defaultNotifyUrl is a valid https:// callback URL.",
        });
      }
    }
  }

  checkOptionalBaseUrl(config.baseUrl, "https://api.mch.weixin.qq.com", provider, checks);

  return buildResult(provider, checks);
}
