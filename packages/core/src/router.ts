import type { CheckoutMode, ProviderCapabilities } from "./capabilities.js";
import { createPaymentClient } from "./client.js";
import { PaymentError } from "./errors.js";
import type {
  CancelSubscriptionInput,
  CheckoutSession,
  CloseOrderInput,
  CloseOrderResult,
  CreateCheckoutInput,
  CreatePortalSessionInput,
  GetOrderInput,
  GetRefundInput,
  GetSubscriptionInput,
  NormalizedWebhookEvent,
  PaymentIntentType,
  PaymentOrder,
  PaymentProvider,
  PortalSession,
  RefundInput,
  RefundResult,
  ResumeSubscriptionInput,
  Subscription,
  UpdateSubscriptionInput,
  WebhookInput,
} from "./types.js";

export type ProviderRouteKey<TProviders extends Record<string, PaymentProvider>> =
  (keyof TProviders & string) | (string & {});

export interface PaymentChannelDescriptor {
  readonly key: string;
  readonly provider: string;
  readonly capabilities: Readonly<ProviderCapabilities>;
}

export interface ChannelEligibilityFilter {
  readonly paymentType?: PaymentIntentType;
  readonly checkoutMode?: CheckoutMode;
}

export interface PaymentRouterOptions<K extends string = string> {
  /**
   * Default provider route key used when `router.get()` / `router.resolve()` /
   * `router.capabilities()` is called without an explicit key. When omitted and exactly one
   * provider is registered, that sole provider becomes the default automatically.
   */
  defaultProvider?: K;
}

export interface PaymentRouter<
  TProviders extends Record<string, PaymentProvider> = Record<string, PaymentProvider>,
> {
  /** Frozen map of registered, validated provider instances keyed by route name. */
  readonly providers: Readonly<TProviders>;
  /** Frozen ordered list of registered provider route keys. */
  readonly names: readonly (keyof TProviders & string)[];
  /** Configured (or single-entry inferred) default provider route key, if any. */
  readonly defaultProvider: (keyof TProviders & string) | undefined;
  /** Returns true when `key` matches a registered provider route key. */
  has(key: string): key is keyof TProviders & string;
  /**
   * Returns a strongly-typed registered provider by route key (or `defaultProvider` when omitted).
   * Throws `PaymentError` (`code: "validation"`) if the key is unknown or missing.
   */
  get<K extends keyof TProviders & string>(key: K): TProviders[K];
  get(key?: string): TProviders[keyof TProviders & string];
  /**
   * Resolves a `PaymentProvider` from a dynamic runtime string (e.g. env var or URL parameter).
   * Throws `PaymentError` (`code: "validation"`) if unknown or missing.
   */
  resolve(key?: string): PaymentProvider;
  /** Returns frozen `capabilities` for the specified (or default) provider. */
  capabilities(key?: ProviderRouteKey<TProviders>): Readonly<ProviderCapabilities>;
  /** Returns a frozen list of registered channel descriptors in registration order. */
  listChannels(): readonly PaymentChannelDescriptor[];
  /**
   * Returns a frozen list of registered channel descriptors matching the optional
   * `paymentType` and `checkoutMode` eligibility criteria, preserving registration order.
   */
  listEligibleChannels(filter?: ChannelEligibilityFilter): readonly PaymentChannelDescriptor[];
  createCheckout(
    key: ProviderRouteKey<TProviders>,
    input: CreateCheckoutInput,
  ): Promise<CheckoutSession>;
  getOrder(key: ProviderRouteKey<TProviders>, input: GetOrderInput): Promise<PaymentOrder>;
  closeOrder(key: ProviderRouteKey<TProviders>, input: CloseOrderInput): Promise<CloseOrderResult>;
  refund(key: ProviderRouteKey<TProviders>, input: RefundInput): Promise<RefundResult>;
  getRefund(key: ProviderRouteKey<TProviders>, input: GetRefundInput): Promise<RefundResult>;
  getSubscription(
    key: ProviderRouteKey<TProviders>,
    input: GetSubscriptionInput,
  ): Promise<Subscription>;
  cancelSubscription(
    key: ProviderRouteKey<TProviders>,
    input: CancelSubscriptionInput,
  ): Promise<Subscription>;
  resumeSubscription(
    key: ProviderRouteKey<TProviders>,
    input: ResumeSubscriptionInput,
  ): Promise<Subscription>;
  updateSubscription(
    key: ProviderRouteKey<TProviders>,
    input: UpdateSubscriptionInput,
  ): Promise<Subscription>;
  createPortalSession(
    key: ProviderRouteKey<TProviders>,
    input: CreatePortalSessionInput,
  ): Promise<PortalSession>;
  verifyAndParseWebhook(
    key: ProviderRouteKey<TProviders>,
    input: WebhookInput,
  ): Promise<NormalizedWebhookEvent>;
}

/**
 * Filters out disabled (`undefined`, `null`, or `false`) entries from a provider map
 * so conditional env-driven router construction composes cleanly with `createPaymentRouter()`.
 */
export function compactProviders<
  TEntries extends Record<string, PaymentProvider | null | undefined | false>,
>(entries: TEntries): Record<string, PaymentProvider> {
  if (!entries || typeof entries !== "object" || Array.isArray(entries)) {
    throw new PaymentError({
      code: "validation",
      message: "compactProviders() requires a plain object of PaymentProviders.",
    });
  }

  const result: Record<string, PaymentProvider> = {};
  const seenKeys = new Set<string>();

  for (const [rawKey, provider] of Object.entries(entries)) {
    const key = rawKey.trim();
    if (!key) {
      throw new PaymentError({
        code: "validation",
        message: "compactProviders() route keys must be non-empty strings.",
      });
    }
    if (seenKeys.has(key)) {
      throw new PaymentError({
        code: "validation",
        message: `Duplicate payment provider key "${key}".`,
      });
    }
    seenKeys.add(key);
    if (provider === undefined || provider === null || provider === false) {
      continue;
    }
    result[key] = provider;
  }

  return result;
}

/**
 * Builds an immutable, validated multi-provider payment router that eliminates repetitive
 * `switch (channel)` boilerplate across multi-gateway applications.
 */
export function createPaymentRouter<TProviders extends Record<string, PaymentProvider>>(
  providers: TProviders,
  options: PaymentRouterOptions<keyof TProviders & string> = {},
): PaymentRouter<TProviders> {
  if (!providers || typeof providers !== "object" || Array.isArray(providers)) {
    throw new PaymentError({
      code: "validation",
      message: "createPaymentRouter() requires a non-empty plain object of PaymentProviders.",
    });
  }

  const normalizedMap: Record<string, PaymentProvider> = {};
  const names: (keyof TProviders & string)[] = [];
  const channels: PaymentChannelDescriptor[] = [];

  for (const [rawKey, provider] of Object.entries(providers)) {
    const key = rawKey.trim();
    if (!key) {
      throw new PaymentError({
        code: "validation",
        message: "createPaymentRouter() route keys must be non-empty strings.",
      });
    }
    if (Object.hasOwn(normalizedMap, key)) {
      throw new PaymentError({
        code: "validation",
        message: `Duplicate payment router key "${key}".`,
      });
    }
    const validated = createPaymentClient(provider);
    normalizedMap[key] = validated;
    names.push(key as keyof TProviders & string);
    channels.push(
      Object.freeze({
        key,
        provider: validated.name,
        capabilities: validated.capabilities,
      }),
    );
  }

  if (names.length === 0) {
    throw new PaymentError({
      code: "validation",
      message: "createPaymentRouter() requires at least one PaymentProvider.",
    });
  }

  let defaultProvider: (keyof TProviders & string) | undefined;
  if (options.defaultProvider !== undefined) {
    const trimmedDefault =
      typeof options.defaultProvider === "string" ? options.defaultProvider.trim() : "";
    if (!trimmedDefault || !Object.hasOwn(normalizedMap, trimmedDefault)) {
      throw new PaymentError({
        code: "validation",
        message: `Default payment provider "${String(options.defaultProvider)}" is not registered. Available providers: ${names.join(", ")}.`,
      });
    }
    defaultProvider = trimmedDefault as keyof TProviders & string;
  } else if (names.length === 1) {
    defaultProvider = names[0];
  }

  const frozenProviders = Object.freeze({ ...normalizedMap }) as Readonly<TProviders>;
  const frozenNames = Object.freeze([...names]);
  const frozenChannels = Object.freeze([...channels]);

  function has(key: string): key is keyof TProviders & string {
    if (typeof key !== "string") return false;
    const trimmed = key.trim();
    return trimmed.length > 0 && Object.hasOwn(normalizedMap, trimmed);
  }

  function resolve(key?: string): TProviders[keyof TProviders & string] {
    const candidate =
      key !== undefined ? (typeof key === "string" ? key.trim() : "") : defaultProvider;
    if (!candidate) {
      throw new PaymentError({
        code: "validation",
        message: `Payment provider key is required when no defaultProvider is configured. Available providers: ${frozenNames.join(", ")}.`,
      });
    }
    if (!Object.hasOwn(normalizedMap, candidate)) {
      throw new PaymentError({
        code: "validation",
        provider: candidate,
        message: `Unknown payment provider "${candidate}". Available providers: ${frozenNames.join(", ")}.`,
      });
    }
    return normalizedMap[candidate] as TProviders[keyof TProviders & string];
  }

  return Object.freeze({
    providers: frozenProviders,
    names: frozenNames,
    defaultProvider,
    has,
    get: resolve as PaymentRouter<TProviders>["get"],
    resolve,
    capabilities(key?: ProviderRouteKey<TProviders>): Readonly<ProviderCapabilities> {
      return resolve(key).capabilities;
    },
    listChannels(): readonly PaymentChannelDescriptor[] {
      return frozenChannels;
    },
    listEligibleChannels(filter?: ChannelEligibilityFilter): readonly PaymentChannelDescriptor[] {
      if (!filter || (filter.paymentType === undefined && filter.checkoutMode === undefined)) {
        return frozenChannels;
      }
      const matched = frozenChannels.filter((channel) => {
        if (filter.paymentType === "subscription" && !channel.capabilities.subscription) {
          return false;
        }
        if (filter.paymentType === "one_time" && !channel.capabilities.oneTimePayment) {
          return false;
        }
        if (
          filter.checkoutMode !== undefined &&
          !channel.capabilities.checkoutModes.includes(filter.checkoutMode)
        ) {
          return false;
        }
        return true;
      });
      return Object.freeze(matched);
    },
    createCheckout(
      key: ProviderRouteKey<TProviders>,
      input: CreateCheckoutInput,
    ): Promise<CheckoutSession> {
      return resolve(key).createCheckout(input);
    },
    getOrder(key: ProviderRouteKey<TProviders>, input: GetOrderInput): Promise<PaymentOrder> {
      return resolve(key).getOrder(input);
    },
    closeOrder(
      key: ProviderRouteKey<TProviders>,
      input: CloseOrderInput,
    ): Promise<CloseOrderResult> {
      return resolve(key).closeOrder(input);
    },
    refund(key: ProviderRouteKey<TProviders>, input: RefundInput): Promise<RefundResult> {
      return resolve(key).refund(input);
    },
    getRefund(key: ProviderRouteKey<TProviders>, input: GetRefundInput): Promise<RefundResult> {
      return resolve(key).getRefund(input);
    },
    getSubscription(
      key: ProviderRouteKey<TProviders>,
      input: GetSubscriptionInput,
    ): Promise<Subscription> {
      return resolve(key).getSubscription(input);
    },
    cancelSubscription(
      key: ProviderRouteKey<TProviders>,
      input: CancelSubscriptionInput,
    ): Promise<Subscription> {
      return resolve(key).cancelSubscription(input);
    },
    resumeSubscription(
      key: ProviderRouteKey<TProviders>,
      input: ResumeSubscriptionInput,
    ): Promise<Subscription> {
      return resolve(key).resumeSubscription(input);
    },
    updateSubscription(
      key: ProviderRouteKey<TProviders>,
      input: UpdateSubscriptionInput,
    ): Promise<Subscription> {
      return resolve(key).updateSubscription(input);
    },
    createPortalSession(
      key: ProviderRouteKey<TProviders>,
      input: CreatePortalSessionInput,
    ): Promise<PortalSession> {
      return resolve(key).createPortalSession(input);
    },
    verifyAndParseWebhook(
      key: ProviderRouteKey<TProviders>,
      input: WebhookInput,
    ): Promise<NormalizedWebhookEvent> {
      return resolve(key).verifyAndParseWebhook(input);
    },
  });
}
