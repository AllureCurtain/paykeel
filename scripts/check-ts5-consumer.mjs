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
  createPaymentClient,
  createPaymentRouter,
  edgeFetchRaw,
  getCurrencyExponent,
  isPaymentError,
  PaymentError,
  type PaymentRouter,
  type ProviderOptions,
  type StripeCheckoutOptions,
  type WebhookEventType,
} from "paykeel";
import {
  PaymentError as CorePaymentError,
  type SerializedPaymentError,
  getCurrencyExponent as coreCurrencyExponent,
} from "paykeel/core";
import { createStripeProvider } from "paykeel/stripe";
import { createCreemProvider } from "paykeel/creem";
import { createAlipayProvider, fenToYuan } from "paykeel/alipay";
import { createWechatPayProvider } from "paykeel/wechat";
import {
  createHonoWebhookRouter,
  createNextWebhookRouter,
  createTanStackWebhookRouter,
  createWebhookHandler,
  createWebhookRouter,
  type NextRouteContextLike,
  type TanStackWebhookRouterContextLike,
} from "paykeel/adapters";
import { MockProvider } from "paykeel/testing";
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
