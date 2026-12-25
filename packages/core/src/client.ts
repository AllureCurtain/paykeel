import { PaymentError } from "./errors.js";
import type { PaymentProvider } from "./types.js";

const REQUIRED_PROVIDER_METHODS = [
  "createCheckout",
  "getOrder",
  "closeOrder",
  "refund",
  "getRefund",
  "getSubscription",
  "cancelSubscription",
  "resumeSubscription",
  "updateSubscription",
  "createPortalSession",
  "verifyAndParseWebhook",
] as const;

/**
 * Validates and returns a strongly-typed `PaymentProvider` client instance.
 * Preserves provider-specific helper methods (such as `MockProvider.completeOrder`) via generic `T`.
 */
export function createPaymentClient<T extends PaymentProvider>(provider: T): T {
  if (!provider || typeof provider !== "object") {
    throw new PaymentError({
      code: "validation",
      message: "createPaymentClient() requires a valid PaymentProvider instance.",
    });
  }
  if (typeof provider.name !== "string" || !provider.name.trim()) {
    throw new PaymentError({
      code: "validation",
      message: "PaymentProvider is missing a non-empty name.",
    });
  }
  if (!provider.capabilities || !Array.isArray(provider.capabilities.checkoutModes)) {
    throw new PaymentError({
      code: "validation",
      provider: provider.name,
      message: `PaymentProvider "${provider.name}" is missing a valid capabilities declaration.`,
    });
  }
  for (const method of REQUIRED_PROVIDER_METHODS) {
    if (typeof provider[method] !== "function") {
      throw new PaymentError({
        code: "validation",
        provider: provider.name,
        message: `PaymentProvider "${provider.name}" is missing required method "${method}".`,
      });
    }
  }
  return provider;
}
