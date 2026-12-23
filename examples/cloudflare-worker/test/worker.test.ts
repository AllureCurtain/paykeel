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
});
