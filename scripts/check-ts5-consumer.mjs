import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const npxCommand = process.platform === "win32" ? "npx.cmd" : "npx";

const PACKAGE_LINKS = [
  ["paykeel", "packages/paykeel"],
  ["@paykeel/core", "packages/core"],
  ["@paykeel/provider-stripe", "packages/provider-stripe"],
  ["@paykeel/provider-creem", "packages/provider-creem"],
  ["@paykeel/provider-alipay", "packages/provider-alipay"],
  ["@paykeel/provider-wechat", "packages/provider-wechat"],
  ["@paykeel/adapters", "packages/adapters"],
  ["@paykeel/testing", "packages/testing"],
];

const CONSUMER_TS = `import {
  CURRENCY_EXPONENTS,
  compactProviders,
  createPaymentClient,
  createPaymentRouter,
  createWebhookEventDispatcher,
  diagnoseAlipayConfig,
  diagnoseCreemConfig,
  diagnoseStripeConfig,
  diagnoseWechatConfig,
  dispatchWebhookEvent,
  edgeFetchRaw,
  formatMinorUnits,
  formatMoney,
  getCurrencyExponent,
  isPaymentError,
  isSubscriptionPaymentEvent,
  parseMoney,
  PaymentError,
  verifyRsaKeyPair,
  type ConfigDiagnosticResult,
  type DiagnosticCheck,
  type DiagnosticLevel,
  type DisputeClosedWebhookEvent,
  type DisputeCreatedWebhookEvent,
  type FormatMoneyOptions,
  type FraudWarningWebhookEvent,
  type PaymentChannelDescriptor,
  type PaymentClosedWebhookEvent,
  type PaymentFailedWebhookEvent,
  type PaymentRouter,
  type PaymentSucceededWebhookEvent,
  type ProrationBehavior,
  type ProviderOptions,
  type RefundFailedWebhookEvent,
  type RefundSucceededWebhookEvent,
  type ResumeSubscriptionInput,
  type StripeCheckoutOptions,
  type SubscriptionActiveWebhookEvent,
  type SubscriptionCanceledWebhookEvent,
  type SubscriptionUpdatedWebhookEvent,
  type TypedWebhookEvent,
  type UpdateSubscriptionInput,
  type WebhookEventHandler,
  type WebhookEventHandlers,
  type WebhookEventType,
} from "paykeel";
import {
  PaymentError as CorePaymentError,
  type SerializedPaymentError,
  getCurrencyExponent as coreCurrencyExponent,
  parseMoney as coreParseMoney,
  formatMinorUnits as coreFormatMinorUnits,
  formatMoney as coreFormatMoney,
  createWebhookEventDispatcher as coreCreateDispatcher,
  dispatchWebhookEvent as coreDispatchWebhookEvent,
  isSubscriptionPaymentEvent as coreIsSubPaymentEvent,
  compactProviders as coreCompactProviders,
  verifyRsaKeyPair as coreVerifyRsaKeyPair,
  diagnoseStripeConfig as coreDiagnoseStripe,
  diagnoseCreemConfig as coreDiagnoseCreem,
  diagnoseAlipayConfig as coreDiagnoseAlipay,
  diagnoseWechatConfig as coreDiagnoseWechat,
} from "paykeel/core";
import { createStripeProvider } from "paykeel/stripe";
import { createCreemProvider } from "paykeel/creem";
import { createAlipayProvider, fenToYuan } from "paykeel/alipay";
import { createWechatPayProvider } from "paykeel/wechat";
import {
  createHonoWebhookRouter,
  createNextWebhookRouter,
  createNodeWebhookHandler,
  createNodeWebhookRouter,
  createTanStackWebhookRouter,
  createWebhookHandler,
  createWebhookRouter,
  type NextRouteContextLike,
  type NodeIncomingMessageLike,
  type NodeServerResponseLike,
  type TanStackWebhookRouterContextLike,
} from "paykeel/adapters";
import {
  createMockCheckoutServer,
  type MockCheckoutAction,
  type MockCheckoutRecord,
  type MockCheckoutServerOptions,
  MockProvider,
  type MockWebhookDeliveryLog,
} from "paykeel/testing";
import { createStripeProvider as directStripe } from "@paykeel/provider-stripe";
import { createCreemProvider as directCreem } from "@paykeel/provider-creem";
import { createAlipayProvider as directAlipay } from "@paykeel/provider-alipay";
import { createWechatPayProvider as directWechat } from "@paykeel/provider-wechat";
import { createWebhookHandler as directWebhookHandler } from "@paykeel/adapters";
import { MockProvider as DirectMockProvider } from "@paykeel/testing";

const options: ProviderOptions = {
  stripe: {
    trialDays: 7,
    allowPromotionCodes: true,
    automaticTax: true,
    invoiceCreation: false,
    locale: "en",
    integrationIdentifier: "consumer",
  },
};
const stripeOptions: StripeCheckoutOptions = options.stripe ?? {};
const exponential: number = getCurrencyExponent("JPY");
const exponentMap: Readonly<Record<string, number>> = CURRENCY_EXPONENTS;
const eventTypes: WebhookEventType[] = ["dispute.created", "dispute.closed", "fraud.warning"];
const paymentError = new PaymentError({
  code: "validation",
  message: "example",
  requestId: "req_1",
});
const serialized: SerializedPaymentError = paymentError.toJSON();
const coreError = new CorePaymentError({ code: "validation", message: "example" });
const branded: boolean = isPaymentError(coreError);

const stripeProvider = createStripeProvider({
  apiKey: "sk_test_example",
  webhookSecret: ["whsec_current", "whsec_previous"],
  integrationIdentifier: "consumer_app",
});
const creemProvider = createCreemProvider({
  apiKey: "creem_test_example",
  webhookSecret: ["whsec_current", "whsec_previous"],
  webhookToleranceSeconds: 0,
});
const alipayProvider = createAlipayProvider({
  appId: "app_id",
  privateKey: "private",
  alipayPublicKey: ["public_current", "public_previous"],
  webhookToleranceSeconds: 60,
  acceptTradeFinished: false,
});
const wechatProvider = createWechatPayProvider({
  appId: "app_id",
  mchId: "mch_id",
  mchSerialNo: "serial",
  privateKey: "private",
  apiV3Key: "12345678901234567890123456789012",
  wechatpayPublicKey: "public",
});
const directFactories = [
  directStripe,
  directCreem,
  directAlipay,
  directWechat,
  directWebhookHandler,
  DirectMockProvider,
];

async function run() {
  const mock = new MockProvider({ webhookSecret: ["whsec_1", "whsec_2"] });
  const client = createPaymentClient(mock);
  const paymentRouter: PaymentRouter<{ stripe: typeof stripeProvider; mock: typeof mock }> =
    createPaymentRouter({ stripe: stripeProvider, mock }, { defaultProvider: "mock" });
  const session = await paymentRouter.createCheckout("mock", {
    orderId: "ord_1",
    money: { amount: 100, currency: "JPY" },
    subject: "TypeScript 5 consumer",
    quantity: 2,
    providerOptions: { stripe: { invoiceCreation: true } },
  });
  const requestId: string | undefined = session.requestId;
  await edgeFetchRaw({
    url: "https://example.test",
    method: "GET",
    provider: "consumer",
    operation: "read",
    maxResponseBytes: 1024,
    redirect: "error",
  });
  const handler = createWebhookHandler({
    provider: client,
    onEvent: async (event) => {
      const orderId: string | undefined = event.orderId;
      void orderId;
    },
  });
  const webhookRouter = createWebhookRouter({
    providers: paymentRouter,
    onEvent: async () => {},
  });
  const honoRouter = createHonoWebhookRouter({
    providers: paymentRouter,
    onEvent: async () => {},
  });
  const tanstackRouter = createTanStackWebhookRouter({
    providers: paymentRouter,
    onEvent: async () => {},
  });
  const nextRouter = createNextWebhookRouter({
    providers: paymentRouter,
    onEvent: async () => {},
  });
  const riskEvent = mock.createRiskEvent("ord_1", "dispute.created");
  const tanstackCtx: TanStackWebhookRouterContextLike = {
    request: new Request("https://example.test/webhooks/mock/events", {
      method: "POST",
      body: "{}",
    }),
    params: { provider: "mock" },
  };
  const nextCtx: NextRouteContextLike = {
    params: Promise.resolve({ provider: "mock" }),
  };
  const nextRoutedResponse = await nextRouter(
    new Request("https://example.test/webhooks/mock/events", { method: "POST", body: "{}" }),
    nextCtx,
  );
  const tanstackRoutedResponse = await tanstackRouter(tanstackCtx);
  const response = await handler(
    new Request("https://example.test/webhook", { method: "POST", body: "{}" }),
  );
  const routedResponse = await webhookRouter(
    new Request("https://example.test/webhooks/mock", { method: "POST", body: "{}" }),
  );

  // Money helpers
  const parsedMoney = parseMoney("19.90", "USD");
  const minorFormatted: string = formatMinorUnits(parsedMoney);
  const fmtOptions: FormatMoneyOptions = { locale: "en-US" };
  const prettyMoney: string = formatMoney(parsedMoney, fmtOptions);

  // Compact providers & channel descriptors
  const compacted = compactProviders({ stripe: stripeProvider, omitted: undefined, mock });
  const compactRouter = createPaymentRouter(compacted, { defaultProvider: "mock" });
  const channels: readonly PaymentChannelDescriptor[] = compactRouter.listChannels();

  // Subscription resume & update
  const proration: ProrationBehavior = "always_invoice";
  const resumeInput: ResumeSubscriptionInput = { subscriptionId: "sub_1" };
  const updateInput: UpdateSubscriptionInput = {
    subscriptionId: "sub_1",
    productId: "price_pro",
    quantity: 2,
    prorationBehavior: proration,
    metadata: { tier: "pro" },
  };
  const resumedSub = await paymentRouter.resumeSubscription("mock", resumeInput);
  const updatedSub = await paymentRouter.updateSubscription("mock", updateInput);

  // Typed webhook dispatcher & all 11 narrowed event types
  const onSucceeded: WebhookEventHandler<PaymentSucceededWebhookEvent, { traceId: string }> =
    async (evt, ctx) => {
      const typed: TypedWebhookEvent = evt;
      void typed;
      void ctx.traceId;
    };
  const handlers: WebhookEventHandlers<{ traceId: string }> = {
    "payment.succeeded": onSucceeded,
    "payment.failed": (_e: PaymentFailedWebhookEvent) => {},
    "payment.closed": (_e: PaymentClosedWebhookEvent) => {},
    "refund.succeeded": (_e: RefundSucceededWebhookEvent) => {},
    "refund.failed": (_e: RefundFailedWebhookEvent) => {},
    "dispute.created": (_e: DisputeCreatedWebhookEvent) => {},
    "dispute.closed": (_e: DisputeClosedWebhookEvent) => {},
    "fraud.warning": (_e: FraudWarningWebhookEvent) => {},
    "subscription.active": (_e: SubscriptionActiveWebhookEvent) => {},
    "subscription.updated": (_e: SubscriptionUpdatedWebhookEvent) => {},
    "subscription.canceled": (_e: SubscriptionCanceledWebhookEvent) => {},
  };
  const dispatcher = createWebhookEventDispatcher(handlers);
  await dispatcher(riskEvent, { traceId: "t_1" });
  await dispatchWebhookEvent(riskEvent, handlers, { traceId: "t_2" });
  const isSubPay: boolean = isSubscriptionPaymentEvent(riskEvent);

  // Offline config diagnostics
  const stripeDiag: ConfigDiagnosticResult = await diagnoseStripeConfig({
    apiKey: "rk_test_1",
    webhookSecret: "whsec_1",
  });
  const creemDiag: ConfigDiagnosticResult = await diagnoseCreemConfig({
    apiKey: "creem_test_1",
    webhookSecret: "sec_1",
  });
  const alipayDiag: ConfigDiagnosticResult = await diagnoseAlipayConfig({});
  const wechatDiag: ConfigDiagnosticResult = await diagnoseWechatConfig({});
  const firstCheck: DiagnosticCheck | undefined = stripeDiag.checks[0];
  const firstLevel: DiagnosticLevel | undefined = firstCheck?.level;

  // Node.js / Express / Fastify pure Web Standard webhook adapter
  const nodeHandler = createNodeWebhookHandler({ provider: mock, onEvent: async () => {} });
  const nodeRouter = createNodeWebhookRouter({ providers: paymentRouter, onEvent: async () => {} });
  const fakeNodeReq: NodeIncomingMessageLike = {
    method: "POST",
    url: "/api/webhooks/mock",
    headers: {},
    async *[Symbol.asyncIterator]() {},
  };
  const fakeNodeRes: NodeServerResponseLike = {
    statusCode: 200,
    setHeader() {},
    end() {},
  };
  await nodeHandler(fakeNodeReq, fakeNodeRes);
  await nodeRouter(fakeNodeReq, fakeNodeRes);

  // MockProvider enhancements & local visual Mock Checkout simulator
  const devMock = new MockProvider({ checkoutBaseUrl: "http://localhost:3000/api/dev/paykeel" });
  const checkoutRecord: MockCheckoutRecord | undefined = devMock.getCheckoutRecord("ord_1");
  const listedOrders = devMock.listOrders();
  const failedEvt = devMock.failOrder("ord_1");
  const devAction: MockCheckoutAction = "complete";
  const devServerOpts: MockCheckoutServerOptions = {
    provider: devMock,
    onWebhookRequest: handler,
  };
  const devServer = createMockCheckoutServer(devServerOpts);
  const devRes = await devServer(new Request("http://localhost:3000/api/dev/paykeel/checkout/ord_1"));
  const sampleLog: MockWebhookDeliveryLog | undefined = undefined;

  return [
    requestId,
    riskEvent.type,
    response.status,
    routedResponse.status,
    nextRoutedResponse.status,
    tanstackRoutedResponse.status,
    honoRouter,
    tanstackRouter,
    nextRouter,
    stripeProvider,
    creemProvider,
    alipayProvider,
    wechatProvider,
    directFactories,
    fenToYuan(100),
    coreCurrencyExponent("USD"),
    coreParseMoney,
    coreFormatMinorUnits,
    coreFormatMoney,
    coreCreateDispatcher,
    coreDispatchWebhookEvent,
    coreIsSubPaymentEvent,
    coreCompactProviders,
    coreVerifyRsaKeyPair,
    coreDiagnoseStripe,
    coreDiagnoseCreem,
    coreDiagnoseAlipay,
    coreDiagnoseWechat,
    verifyRsaKeyPair,
    minorFormatted,
    prettyMoney,
    channels,
    resumedSub,
    updatedSub,
    isSubPay,
    creemDiag,
    alipayDiag,
    wechatDiag,
    firstLevel,
    checkoutRecord,
    listedOrders,
    failedEvt,
    devAction,
    devRes.status,
    sampleLog,
    exponential,
    exponentMap,
    eventTypes,
    serialized,
    branded,
    stripeOptions,
  ];
}

export { run };
`;

const workDir = mkdtempSync(join(tmpdir(), "paykeel-ts5-consumer-"));
try {
  const nodeModulesDir = join(workDir, "node_modules");
  mkdirSync(join(nodeModulesDir, "@paykeel"), { recursive: true });
  for (const [name, relativeTarget] of PACKAGE_LINKS) {
    const linkPath = join(nodeModulesDir, name);
    symlinkSync(join(rootDir, relativeTarget), linkPath, "dir");
  }

  writeFileSync(
    join(workDir, "package.json"),
    JSON.stringify({ name: "paykeel-ts5-consumer", private: true, type: "module" }, null, 2),
  );
  writeFileSync(
    join(workDir, "tsconfig.json"),
    JSON.stringify(
      {
        compilerOptions: {
          target: "ES2022",
          module: "NodeNext",
          moduleResolution: "NodeNext",
          lib: ["ES2022", "DOM", "DOM.Iterable"],
          strict: true,
          noEmit: true,
          skipLibCheck: false,
          types: [],
        },
        include: ["consumer.ts"],
      },
      null,
      2,
    ),
  );
  writeFileSync(join(workDir, "consumer.ts"), CONSUMER_TS);

  execFileSync(npxCommand, ["--yes", "-p", "typescript@5", "tsc", "-p", workDir], {
    cwd: rootDir,
    stdio: "inherit",
  });
  console.log("TypeScript 5.x consumer .d.ts check passed.");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
