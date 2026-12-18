import { PaymentError } from "./errors.js";

export type CheckoutMode = "redirect" | "qrcode" | "jsapi" | "h5";

export type WebhookVerifyAlgorithm = "hmac-sha256" | "rsa-sha256" | "rsa-sha256+aes-256-gcm";

export interface ProviderCapabilities {
  readonly checkoutModes: readonly CheckoutMode[];
  readonly oneTimePayment: boolean;
  readonly subscription: boolean;
  readonly customerPortal: boolean;
  readonly refund: boolean;
  readonly closeOrder: boolean;
  readonly webhookVerify: WebhookVerifyAlgorithm;
}

export function freezeCapabilities(
  capabilities: ProviderCapabilities,
): Readonly<ProviderCapabilities> {
  return Object.freeze({
    ...capabilities,
    checkoutModes: Object.freeze([...capabilities.checkoutModes]),
  });
}

export function assertCapability(
  provider: string,
  supported: boolean,
  capabilityName: string,
): void {
  if (!supported) {
    throw new PaymentError({
      code: "unsupported",
      provider,
      message: `Provider "${provider}" does not support capability "${capabilityName}".`,
    });
  }
}

export function assertCheckoutModeSupported(
  provider: string,
  capabilities: ProviderCapabilities,
  mode: CheckoutMode,
): void {
  if (!capabilities.checkoutModes.includes(mode)) {
    throw new PaymentError({
      code: "unsupported",
      provider,
      message: `Provider "${provider}" does not support checkout mode "${mode}". Supported modes: ${capabilities.checkoutModes.join(", ")}.`,
    });
  }
}
