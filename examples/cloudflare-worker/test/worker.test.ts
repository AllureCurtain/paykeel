import { describe, expect, it, vi } from "vitest";
import app, {
  type D1LikeDatabase,
  type D1LikeResult,
  type D1LikeStatement,
  type WorkerEnv,
} from "../src/index.js";

const API_TOKEN = "paykeel-worker-test-secret-token";
const STRIPE_WHSEC = "whsec_worker_test_secret";

function createFakeD1(): {
  db: D1LikeDatabase;
  events: Map<string, unknown[]>;
  ledger: Map<string, unknown[]>;
  failNextLedgerInsert: (error?: Error) => void;
} {
  const events = new Map<string, unknown[]>();
  const ledger = new Map<string, unknown[]>();
  const statements = new WeakMap<
    D1LikeStatement,
    { table: "events" | "ledger"; bound: unknown[] }
  >();
  let nextLedgerError: Error | null = null;

  function tableContext(table: "events" | "ledger") {
    return {
      map: table === "events" ? events : ledger,
      tableName: table === "events" ? "paykeel_webhook_events" : "paykeel_ledger_entries",
    };
  }

  function assertInsertAllowed(table: "events" | "ledger", bound: unknown[]) {
    if (table === "ledger" && nextLedgerError) {
      const error = nextLedgerError;
      nextLedgerError = null;
      throw error;
    }
    const { map, tableName } = tableContext(table);
    const key = `${String(bound[0])}:${String(bound[1])}`;
    if (map.has(key)) {
      throw new Error(
        `D1_ERROR: UNIQUE constraint failed: ${tableName}.provider, ${tableName}.event_id: SQLITE_CONSTRAINT`,
      );
    }
    return key;
  }

  const db: D1LikeDatabase = {
    prepare(query: string) {
      const table: "events" | "ledger" | undefined = query.includes("paykeel_ledger_entries")
        ? "ledger"
        : query.includes("paykeel_webhook_events")
          ? "events"
          : undefined;
      if (!table) {
        throw new Error(`Fake D1 cannot execute query: ${query}`);
      }
      const info: { table: "events" | "ledger"; bound: unknown[] } = { table, bound: [] };
      const statement: D1LikeStatement = {
        bind(...values: unknown[]) {
          info.bound = values;
          return statement;
        },
        async run() {
          const key = assertInsertAllowed(info.table, info.bound);
          tableContext(info.table).map.set(key, [...info.bound]);
          return { success: true, meta: { changes: 1 } };
        },
      };
      statements.set(statement, info);
      return statement;
    },
    async batch(batchStatements: D1LikeStatement[]) {
      // Stage every statement and commit only when all succeed, matching D1 / SQLite
      // `batch()` transaction rollback semantics.
      const staged: Array<{ key: string; values: unknown[]; map: Map<string, unknown[]> }> = [];
      for (const statement of batchStatements) {
        const info = statements.get(statement);
        if (!info) throw new Error("Unknown D1 statement");
        const key = assertInsertAllowed(info.table, info.bound);
        staged.push({
          key,
          values: [...info.bound],
          map: tableContext(info.table).map,
        });
      }
      for (const entry of staged) {
        entry.map.set(entry.key, entry.values);
      }
      return staged.map((): D1LikeResult => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return {
    db,
    events,
    ledger,
    failNextLedgerInsert: (error?: Error) => {
      nextLedgerError =
        error ?? new Error("D1_ERROR: simulated ledger insert failure: SQLITE_ERROR");
    },
  };
}

async function signStripeWebhook(rawBody: string, secret: string): Promise<string> {
  const ts = Math.floor(Date.now() / 1000);
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", key, enc.encode(`${ts}.${rawBody}`)),
  );
  const hex = Array.from(mac, (b) => b.toString(16).padStart(2, "0")).join("");
  return `t=${ts},v1=${hex}`;
}

describe("examples/cloudflare-worker", () => {
  it("enforces Bearer auth, rejects non-object JSON payloads cleanly (400), and serves health routes", async () => {
    const env: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PUBLIC_ORIGIN: "https://billing.example.test",
    };

    const healthRes = await app.request("http://localhost/health", {}, env);
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({ ok: true });

    // Missing Bearer token -> 401
    const unauthRes = await app.request(
      "http://localhost/api/portal",
      { method: "POST", body: JSON.stringify({ channel: "stripe", customerId: "cus_1" }) },
      env,
    );
    expect(unauthRes.status).toBe(401);

    // Wrong Bearer token -> 401
    const badAuthRes = await app.request(
      "http://localhost/api/portal",
      {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
        body: JSON.stringify({ channel: "stripe", customerId: "cus_1" }),
      },
      env,
    );
    expect(badAuthRes.status).toBe(401);

    // Missing API_AUTH_TOKEN env -> 500
    const misconfiguredRes = await app.request(
      "http://localhost/api/portal",
      { method: "POST", headers: { Authorization: `Bearer ${API_TOKEN}` }, body: "{}" },
      { API_AUTH_TOKEN: "" },
    );
    expect(misconfiguredRes.status).toBe(500);

    // JSON `null` or array body MUST return 400 validation, never 500 TypeError
    for (const invalidBody of ["null", "[1,2]", "not-json"]) {
      const res = await app.request(
        "http://localhost/api/checkout",
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${API_TOKEN}`,
            "Content-Type": "application/json",
          },
          body: invalidBody,
        },
        env,
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { code: string };
      expect(body.code).toBe("validation");
    }
  });

  it("sanitizes missing provider config on public webhook endpoints without leaking env var names", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const emptyEnv: WorkerEnv = { API_AUTH_TOKEN: API_TOKEN };

      // Stripe unconfigured -> 500 generic JSON, never mentions STRIPE_SECRET_KEY
      const stripeRes = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        { method: "POST", body: "{}" },
        emptyEnv,
      );
      expect(stripeRes.status).toBe(500);
      const stripeText = await stripeRes.text();
      expect(stripeText).not.toContain("STRIPE_SECRET_KEY");
      expect(JSON.parse(stripeText)).toEqual({
        received: false,
        code: "internal_error",
        message: "Webhook processing failed.",
      });

      // Alipay unconfigured -> 500 plain-text "failure", never mentions ALIPAY_APP_ID
      const alipayRes = await app.request(
        "http://localhost/api/webhooks/pay/alipay",
        { method: "POST", body: "" },
        emptyEnv,
      );
      expect(alipayRes.status).toBe(500);
      expect(await alipayRes.text()).toBe("failure");

      // WeChat unconfigured -> 500 WeChat FAIL JSON
      const wechatRes = await app.request(
        "http://localhost/api/webhooks/pay/wechat",
        { method: "POST", body: "{}" },
        emptyEnv,
      );
      expect(wechatRes.status).toBe(500);
      expect(await wechatRes.json()).toEqual({
        code: "FAIL",
        message: "Webhook processing failed.",
      });

      // Unknown channel -> 404
      const unknownRes = await app.request(
        "http://localhost/api/webhooks/pay/paypal",
        { method: "POST", body: "{}" },
        emptyEnv,
      );
      expect(unknownRes.status).toBe(404);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("verifies signed Stripe webhook end-to-end and deduplicates atomically via D1", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { db, events, ledger } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        DB: db,
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
      };

      const rawBody = JSON.stringify({
        id: "evt_worker_dedup_1",
        type: "checkout.session.completed",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "cs_worker_1",
            livemode: false,
            mode: "payment",
            payment_status: "paid",
            amount_total: 1990,
            currency: "usd",
            metadata: { order_id: "ord_worker_1" },
          },
        },
      });
      const sig = await signStripeWebhook(rawBody, STRIPE_WHSEC);

      // First delivery inserts row into D1 and ACKs 200
      const first = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": sig, "content-type": "application/json" },
          body: rawBody,
        },
        env,
      );
      expect(first.status).toBe(200);
      expect(events.size).toBe(1);
      expect(events.has("stripe:evt_worker_dedup_1")).toBe(true);
      expect(ledger.size).toBe(1);
      expect(ledger.has("stripe:evt_worker_dedup_1")).toBe(true);

      // Duplicate delivery hits D1 deduplication and still ACKs 200 idempotently
      const second = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": sig, "content-type": "application/json" },
          body: rawBody,
        },
        env,
      );
      expect(second.status).toBe(200);
      expect(events.size).toBe(1);
      expect(ledger.size).toBe(1);

      // Tampered signature -> 400
      const tampered = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: {
            "stripe-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"00".repeat(32)}`,
          },
          body: rawBody,
        },
        env,
      );
      expect(tampered.status).toBe(400);
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("rolls back the D1 webhook claim when ledger insertion fails and processes the provider retry", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { db, events, ledger, failNextLedgerInsert } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        DB: db,
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
      };

      const rawBody = JSON.stringify({
        id: "evt_worker_retry_1",
        type: "checkout.session.completed",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "cs_worker_retry_1",
            livemode: false,
            mode: "payment",
            payment_status: "paid",
            amount_total: 2990,
            currency: "usd",
            metadata: { order_id: "ord_worker_retry_1" },
          },
        },
      });
      const sig = await signStripeWebhook(rawBody, STRIPE_WHSEC);
      const requestInit = {
        method: "POST",
        headers: { "stripe-signature": sig, "content-type": "application/json" },
        body: rawBody,
      };

      // First attempt: ledger insert fails -> batch rolls back -> HTTP 500
      failNextLedgerInsert();
      const failed = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        requestInit,
        env,
      );
      expect(failed.status).toBe(500);
      expect(events.size).toBe(0);
      expect(ledger.size).toBe(0);

      // Provider retry: event + ledger commit atomically -> HTTP 200
      const retried = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        requestInit,
        env,
      );
      expect(retried.status).toBe(200);
      expect(events.size).toBe(1);
      expect(events.has("stripe:evt_worker_retry_1")).toBe(true);
      expect(ledger.size).toBe(1);
      expect(ledger.has("stripe:evt_worker_retry_1")).toBe(true);

      // Further retry is deduplicated without duplicating ledger credit
      const duplicate = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        requestInit,
        env,
      );
      expect(duplicate.status).toBe(200);
      expect(events.size).toBe(1);
      expect(ledger.size).toBe(1);
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("returns HTTP 500 instead of swallowing downstream ledger UNIQUE constraint errors as 200", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { db, events, ledger, failNextLedgerInsert } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        DB: db,
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
      };

      const rawBody = JSON.stringify({
        id: "evt_worker_ledger_unique_1",
        type: "checkout.session.completed",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "cs_worker_ledger_unique_1",
            livemode: false,
            mode: "payment",
            payment_status: "paid",
            amount_total: 4990,
            currency: "usd",
            metadata: { order_id: "ord_worker_ledger_unique_1" },
          },
        },
      });
      const sig = await signStripeWebhook(rawBody, STRIPE_WHSEC);

      failNextLedgerInsert(
        new Error(
          "D1_ERROR: UNIQUE constraint failed: paykeel_ledger_entries.order_id: SQLITE_CONSTRAINT",
        ),
      );
      const res = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": sig, "content-type": "application/json" },
          body: rawBody,
        },
        env,
      );
      expect(res.status).toBe(500);
      expect(events.size).toBe(0);
      expect(ledger.size).toBe(0);
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("returns 400 validation instead of 500 for non-string JSON fields and partial money objects", async () => {
    const env: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PUBLIC_ORIGIN: "https://billing.example.test",
      STRIPE_SECRET_KEY: "sk_test_worker_123",
      STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
    };
    const authHeaders = {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    };

    // Non-string channel / customerId / orderId / refundId -> 400 validation
    const badPortal = await app.request(
      "http://localhost/api/portal",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ channel: "stripe", customerId: 12345 }),
      },
      env,
    );
    expect(badPortal.status).toBe(400);
    expect(await badPortal.json()).toMatchObject({ code: "validation" });

    const badChannel = await app.request(
      "http://localhost/api/portal",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ channel: 123, customerId: "cus_1" }),
      },
      env,
    );
    expect(badChannel.status).toBe(400);
    expect(await badChannel.json()).toMatchObject({ code: "validation" });

    const badRefund = await app.request(
      "http://localhost/api/refunds",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          channel: "stripe",
          refundId: 999,
          orderId: "ord_1",
          amount: 100,
          currency: "USD",
        }),
      },
      env,
    );
    expect(badRefund.status).toBe(400);
    expect(await badRefund.json()).toMatchObject({ code: "validation" });

    // Partial money (amount without currency) must be rejected by normalizeMoney -> 400
    const partialMoney = await app.request(
      "http://localhost/api/checkout",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          channel: "stripe",
          productId: "price_123",
          amount: 19.9,
        }),
      },
      env,
    );
    expect(partialMoney.status).toBe(400);
    expect(await partialMoney.json()).toMatchObject({ code: "validation" });

    // Non-object metadata on /api/checkout must return 400 validation
    const badMetadata = await app.request(
      "http://localhost/api/checkout",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          channel: "stripe",
          productId: "price_123",
          metadata: "not-a-record",
        }),
      },
      env,
    );
    expect(badMetadata.status).toBe(400);
    expect(await badMetadata.json()).toMatchObject({ code: "validation" });

    // Non-boolean cancelAtPeriodEnd ("false") must NOT coerce via Boolean("false") -> true
    const badCancelFlag = await app.request(
      "http://localhost/api/subscriptions/stripe/sub_123/cancel",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ cancelAtPeriodEnd: "false" }),
      },
      env,
    );
    expect(badCancelFlag.status).toBe(400);
    expect(await badCancelFlag.json()).toMatchObject({ code: "validation" });
  });

  it("lists configured channels via GET /api/channels (including mock when PAYKEEL_MOCK=true)", async () => {
    const emptyRes = await app.request(
      "http://localhost/api/channels",
      {},
      { API_AUTH_TOKEN: API_TOKEN },
    );
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({ channels: [], mockEnabled: false });

    const mockEnv: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PAYKEEL_MOCK: "true",
      STRIPE_SECRET_KEY: "sk_test_worker_123",
      STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
    };
    const res = await app.request("http://localhost/api/channels", {}, mockEnv);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      mockEnabled: boolean;
      channels: Array<{ key: string; provider: string }>;
    };
    expect(body.mockEnabled).toBe(true);
    expect(body.channels.map((c) => c.key)).toEqual(["stripe", "mock"]);
  });

  it("runs the full zero-sandbox dev loop with in-process signed webhooks and atomic D1 deduplication", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { db, events, ledger } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        PUBLIC_ORIGIN: "https://billing.example.test",
        PAYKEEL_MOCK: "true",
        DB: db,
      };
      const authHeaders = {
        Authorization: `Bearer ${API_TOKEN}`,
        "Content-Type": "application/json",
      };

      const orderId = `ord_mock_loop_${Date.now()}`;
      const checkoutRes = await app.request(
        "http://localhost/api/checkout",
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify({
            channel: "mock",
            orderId,
            amount: 1990,
            currency: "USD",
            subject: "Zero-Sandbox Pro Plan",
          }),
        },
        env,
      );
      expect(checkoutRes.status).toBe(201);
      const session = (await checkoutRes.json()) as {
        provider: string;
        orderId: string;
        checkoutUrl?: string;
      };
      expect(session.provider).toBe("mock");
      expect(session.checkoutUrl).toBe(`/api/dev/paykeel/checkout/${orderId}`);

      // Render interactive visual mock checkout page
      const pageRes = await app.request(
        `http://localhost/api/dev/paykeel/checkout/${orderId}`,
        {},
        env,
      );
      expect(pageRes.status).toBe(200);
      const pageHtml = await pageRes.text();
      expect(pageHtml).toContain("Paykeel Dev Mock Checkout");
      expect(pageHtml).toContain(orderId);

      // Complete payment -> triggers in-process signed webhook -> atomic D1 DB.batch settles once
      const completeRes = await app.request(
        `http://localhost/api/dev/paykeel/action/${orderId}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: "action=complete",
        },
        env,
      );
      expect(completeRes.status).toBe(200);
      const completeJson = (await completeRes.json()) as {
        ok: boolean;
        order: { status: string };
        delivery: { status: number; ok: boolean; replayed: boolean };
      };
      expect(completeJson.ok).toBe(true);
      expect(completeJson.order.status).toBe("succeeded");
      expect(completeJson.delivery.status).toBe(200);
      expect(completeJson.delivery.ok).toBe(true);
      expect(completeJson.delivery.replayed).toBe(false);
      expect(events.size).toBe(1);
      expect(ledger.size).toBe(1);

      // Replay webhook -> 200 deduplicated without double-writing ledger
      const replayRes = await app.request(
        `http://localhost/api/dev/paykeel/action/${orderId}`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "application/json",
          },
          body: "action=replay",
        },
        env,
      );
      expect(replayRes.status).toBe(200);
      const replayJson = (await replayRes.json()) as {
        ok: boolean;
        delivery: { status: number; ok: boolean; replayed: boolean };
      };
      expect(replayJson.ok).toBe(true);
      expect(replayJson.delivery.status).toBe(200);
      expect(replayJson.delivery.ok).toBe(true);
      expect(replayJson.delivery.replayed).toBe(true);
      expect(events.size).toBe(1);
      expect(ledger.size).toBe(1);
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("disables the dev mock simulator (404) when PAYKEEL_MOCK is not true", async () => {
    const prodEnv: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PUBLIC_ORIGIN: "https://billing.example.test",
    };

    const devCheckoutRes = await app.request(
      "http://localhost/api/dev/paykeel/checkout/ord_1",
      {},
      prodEnv,
    );
    expect(devCheckoutRes.status).toBe(404);

    const mockWebhookRes = await app.request(
      "http://localhost/api/webhooks/pay/mock",
      { method: "POST", body: "{}" },
      prodEnv,
    );
    expect(mockWebhookRes.status).toBe(404);

    const demoCheckoutRes = await app.request(
      "http://localhost/demo/checkout",
      { method: "POST", body: "paymentType=one_time" },
      prodEnv,
    );
    expect(demoCheckoutRes.status).toBe(404);
  });

  it("renders GET /demo, GET /billing/return, and GET /billing/cancel safely", async () => {
    const env: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PAYKEEL_MOCK: "true",
    };

    const demoRes = await app.request("http://localhost/demo", {}, env);
    expect(demoRes.status).toBe(200);
    expect(demoRes.headers.get("content-type")).toContain("text/html");
    const demoHtml = await demoRes.text();
    expect(demoHtml).toContain("Paykeel Cloudflare Worker Demo");
    expect(demoHtml).toContain("<code>mock</code>");
    expect(demoHtml).toContain("/demo/checkout");

    const returnRes = await app.request(
      "http://localhost/billing/return?order=ord_safe_123",
      {},
      env,
    );
    expect(returnRes.status).toBe(200);
    const returnHtml = await returnRes.text();
    expect(returnHtml).toContain("ord_safe_123");
    expect(returnHtml).toContain("Never treat this browser redirect as proof of payment");

    const cancelRes = await app.request(
      "http://localhost/billing/cancel?order=ord_cancel_123",
      {},
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.text()).toContain("ord_cancel_123");
  });

  it("supports resume and update subscription routes on channel=mock and validates bad payloads with 400", async () => {
    const env: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      PUBLIC_ORIGIN: "https://billing.example.test",
      PAYKEEL_MOCK: "true",
    };
    const authHeaders = {
      Authorization: `Bearer ${API_TOKEN}`,
      "Content-Type": "application/json",
    };

    const orderId = `ord_mock_sub_${Date.now()}`;
    const checkoutRes = await app.request(
      "http://localhost/api/checkout",
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          channel: "mock",
          orderId,
          amount: 1990,
          currency: "USD",
          subject: "Pro Monthly",
          paymentType: "subscription",
          interval: "month",
        }),
      },
      env,
    );
    expect(checkoutRes.status).toBe(201);

    const orderRes = await app.request(
      `http://localhost/api/orders/mock?orderId=${encodeURIComponent(orderId)}`,
      { headers: { Authorization: `Bearer ${API_TOKEN}` } },
      env,
    );
    expect(orderRes.status).toBe(200);
    const order = (await orderRes.json()) as { subscriptionId?: string };
    expect(order.subscriptionId).toBeTruthy();
    const subId = order.subscriptionId!;

    // Schedule cancel at period end, then resume
    const cancelRes = await app.request(
      `http://localhost/api/subscriptions/mock/${encodeURIComponent(subId)}/cancel`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ cancelAtPeriodEnd: true }),
      },
      env,
    );
    expect(cancelRes.status).toBe(200);
    expect(await cancelRes.json()).toMatchObject({ cancelAtPeriodEnd: true });

    const resumeRes = await app.request(
      `http://localhost/api/subscriptions/mock/${encodeURIComponent(subId)}/resume`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({}),
      },
      env,
    );
    expect(resumeRes.status).toBe(200);
    expect(await resumeRes.json()).toMatchObject({
      subscriptionId: subId,
      status: "active",
      cancelAtPeriodEnd: false,
    });

    // Update plan, quantity, prorationBehavior, and metadata
    const updateRes = await app.request(
      `http://localhost/api/subscriptions/mock/${encodeURIComponent(subId)}/update`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          productId: "prod_team_annual",
          quantity: 3,
          prorationBehavior: "create_prorations",
          metadata: { tier: "team" },
        }),
      },
      env,
    );
    expect(updateRes.status).toBe(200);
    expect(await updateRes.json()).toMatchObject({
      subscriptionId: subId,
      productId: "prod_team_annual",
      metadata: { tier: "team" },
    });

    // Bad update payloads -> 400 validation
    for (const badBody of [
      { quantity: 0 },
      { quantity: "three" },
      { prorationBehavior: "invalid_mode" },
      { metadata: "not-an-object" },
    ]) {
      const badRes = await app.request(
        `http://localhost/api/subscriptions/mock/${encodeURIComponent(subId)}/update`,
        {
          method: "POST",
          headers: authHeaders,
          body: JSON.stringify(badBody),
        },
        env,
      );
      expect(badRes.status).toBe(400);
      expect(await badRes.json()).toMatchObject({ code: "validation" });
    }
  });
});
