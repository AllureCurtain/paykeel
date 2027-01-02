import { describe, expect, it, vi } from "vitest";
import {
  app,
  type D1LikeDatabase,
  type D1LikeResult,
  type D1LikeStatement,
  reconcilePendingOrders,
  type WorkerEnv,
} from "../src/index.js";

const API_TOKEN = "paykeel-worker-test-secret-token";
const STRIPE_WHSEC = "whsec_worker_test_secret";

type FakeTable = "events" | "ledger" | "orders" | "entitlements" | "subscriptions" | "riskEvents";

function createFakeD1(): {
  db: D1LikeDatabase;
  events: Map<string, unknown[]>;
  ledger: Map<string, unknown[]>;
  orders: Map<string, unknown[]>;
  entitlements: Map<string, unknown[]>;
  subscriptions: Map<string, unknown[]>;
  riskEvents: Map<string, unknown[]>;
  failNextLedgerInsert: (error?: Error) => void;
} {
  const events = new Map<string, unknown[]>();
  const ledger = new Map<string, unknown[]>();
  const orders = new Map<string, unknown[]>();
  const entitlements = new Map<string, unknown[]>();
  const subscriptions = new Map<string, unknown[]>();
  const riskEvents = new Map<string, unknown[]>();
  const statements = new WeakMap<
    D1LikeStatement,
    { table: FakeTable; bound: unknown[]; query: string }
  >();
  let nextLedgerError: Error | null = null;

  function tableContext(table: FakeTable) {
    switch (table) {
      case "events":
        return { map: events, tableName: "paykeel_webhook_events" };
      case "ledger":
        return { map: ledger, tableName: "paykeel_ledger_entries" };
      case "orders":
        return { map: orders, tableName: "paykeel_orders" };
      case "entitlements":
        return { map: entitlements, tableName: "paykeel_entitlements" };
      case "subscriptions":
        return { map: subscriptions, tableName: "paykeel_subscriptions" };
      case "riskEvents":
        return { map: riskEvents, tableName: "paykeel_risk_events" };
    }
  }

  function detectTable(query: string): FakeTable | undefined {
    // Check paykeel_subscriptions & paykeel_entitlements before paykeel_orders because
    // their INSERT ... SELECT / subquery statements also reference paykeel_orders.
    if (query.includes("paykeel_ledger_entries")) return "ledger";
    if (query.includes("paykeel_webhook_events")) return "events";
    if (query.includes("paykeel_subscriptions")) return "subscriptions";
    if (query.includes("paykeel_entitlements")) return "entitlements";
    if (query.includes("paykeel_risk_events")) return "riskEvents";
    if (query.includes("paykeel_orders")) return "orders";
    return undefined;
  }

  function assertInsertAllowed(table: FakeTable, bound: unknown[]) {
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

  function parseModifierMinutes(modifier: unknown): number {
    if (typeof modifier !== "string") return 0;
    const match = /-?(\d+)\s+minute/.exec(modifier);
    return match ? Number(match[1]) : 0;
  }

  const db: D1LikeDatabase = {
    prepare(query: string) {
      const table = detectTable(query);
      if (!table) {
        throw new Error(`Fake D1 cannot execute query: ${query}`);
      }
      const info: { table: FakeTable; bound: unknown[]; query: string } = {
        table,
        bound: [],
        query,
      };
      const statement: D1LikeStatement = {
        bind(...values: unknown[]) {
          info.bound = values;
          return statement;
        },
        async run() {
          if (info.table === "orders" && query.includes("INSERT INTO paykeel_orders")) {
            // [0..9]=bound, [10]=refundedAmount, [11]=settledEventId, [12]=paidAt, [13]=updatedAtMs
            orders.set(String(info.bound[0]), [...info.bound, 0, null, null, Date.now()]);
            return { success: true, meta: { changes: 1 } };
          }
          if (info.table === "orders" && query.includes("provider_order_id = ?")) {
            const order = orders.get(String(info.bound[2]));
            if (order && order[2] === info.bound[3]) {
              order[5] = info.bound[0];
              order[6] = info.bound[1];
              order[13] = Date.now();
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          if (info.table === "orders" && query.includes("SET status = ?")) {
            const order = orders.get(String(info.bound[1]));
            if (order && order[7] === "pending") {
              order[7] = info.bound[0];
              order[13] = Date.now();
              return { success: true, meta: { changes: 1 } };
            }
            return { success: true, meta: { changes: 0 } };
          }
          const key = assertInsertAllowed(info.table, info.bound);
          tableContext(info.table).map.set(key, [...info.bound]);
          return { success: true, meta: { changes: 1 } };
        },
        async first<T>() {
          if (info.table === "orders") {
            const order = orders.get(String(info.bound[0]));
            if (!order) return null;
            return {
              orderId: order[0],
              userId: order[2],
              provider: order[1],
              sku: order[3],
              entitlementDays: order[4],
              providerOrderId: order[5],
              subscriptionId: order[6],
              status: order[7],
              amount: order[8],
              currency: order[9],
              paidAt: order[12] ?? undefined,
            } as T;
          }
          if (info.table === "subscriptions") {
            const targetSubId = String(info.bound[0]);
            const targetUserId = info.bound.length > 1 ? String(info.bound[1]) : undefined;
            for (const sub of subscriptions.values()) {
              if (
                sub[0] === targetSubId &&
                (targetUserId === undefined || sub[2] === targetUserId)
              ) {
                return {
                  subscriptionId: sub[0],
                  provider: sub[1],
                  userId: sub[2],
                  customerId: sub[3],
                  status: sub[4],
                  cancelAtPeriodEnd: sub[5],
                  currentPeriodEnd: sub[6],
                } as T;
              }
            }
            return null;
          }
          if (info.table === "entitlements") {
            const entitlement = entitlements.get(String(info.bound[0]));
            return entitlement ? ({ expiresAt: entitlement[0] } as T) : null;
          }
          return null;
        },
        async all<T>() {
          if (info.table === "orders" && info.query.includes("WHERE status = 'pending'")) {
            const staleMinutes = parseModifierMinutes(info.bound[0]);
            const limit = Number(info.bound[1] ?? 20);
            const cutoffMs = Date.now() - staleMinutes * 60_000;
            const results = [...orders.values()]
              .filter((order) => order[7] === "pending" && Number(order[13] ?? 0) <= cutoffMs)
              .sort((a, b) => Number(a[13] ?? 0) - Number(b[13] ?? 0))
              .slice(0, limit)
              .map(
                (order) =>
                  ({
                    orderId: order[0],
                    userId: order[2],
                    provider: order[1],
                    providerOrderId: order[5],
                    subscriptionId: order[6],
                    updatedAt: new Date(Number(order[13] ?? Date.now())).toISOString(),
                  }) as T,
              );
            return { results };
          }
          return { results: [] };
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
        if (info.table === "orders" && info.query.includes("UPDATE paykeel_orders")) continue;
        if (info.table === "entitlements") continue;
        if (info.table === "subscriptions") continue;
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
      for (const statement of batchStatements) {
        const info = statements.get(statement)!;
        if (info.table === "orders") {
          if (info.query.includes("SET status = 'succeeded'")) {
            const order = orders.get(String(info.bound[3]));
            if (order && order[1] === info.bound[4] && order[7] === "pending") {
              order[7] = "succeeded";
              order[5] = info.bound[0] ?? order[5];
              order[11] = info.bound[1];
              order[12] = info.bound[2];
              order[13] = Date.now();
            }
          } else if (info.query.includes("SET status = 'failed'")) {
            const order = orders.get(String(info.bound[0]));
            if (order && order[1] === info.bound[1] && order[7] === "pending") {
              order[7] = "failed";
              order[13] = Date.now();
            }
          } else if (info.query.includes("SET status = 'closed'")) {
            const order = orders.get(String(info.bound[0]));
            if (order && order[1] === info.bound[1] && order[7] === "pending") {
              order[7] = "closed";
              order[13] = Date.now();
            }
          } else if (info.query.includes("refunded_amount =")) {
            const order = orders.get(String(info.bound[2]));
            const totalAmount = Number(order?.[8] ?? 0);
            if (order && order[1] === info.bound[3] && totalAmount > 0) {
              const prevRefunded = Number(order[10] ?? 0);
              const delta = Number(info.bound[0] ?? 0);
              const nextRefunded = Math.min(totalAmount, prevRefunded + delta);
              order[10] = nextRefunded;
              order[7] =
                prevRefunded + Number(info.bound[1] ?? 0) >= totalAmount
                  ? "refunded"
                  : "partially_refunded";
              order[13] = Date.now();
            }
          }
        } else if (info.table === "entitlements") {
          const order = [...orders.values()].find(
            (candidate) =>
              candidate[0] === info.bound[0] &&
              candidate[1] === info.bound[1] &&
              candidate[11] === info.bound[2] &&
              Number(candidate[4]) > 0 &&
              candidate[2] != null,
          );
          if (order) {
            const previous = entitlements.get(String(order[2]))?.[0];
            const start = previous
              ? Math.max(Date.now(), new Date(String(previous)).getTime())
              : Date.now();
            const expiry = new Date(start + Number(order[4]) * 86_400_000).toISOString();
            entitlements.set(String(order[2]), [expiry]);
          }
        } else if (info.table === "subscriptions") {
          const subId = String(info.bound[0]);
          const provider = String(info.bound[1]);
          const metadataUserId = info.bound[2];
          const lookupProvider = String(info.bound[3]);
          const lookupSubId = info.bound[4];
          const lookupOrderId = info.bound[5];
          const customerId = info.bound[6];
          const isPaymentActive = info.query.includes("'active'");
          const status = isPaymentActive ? "active" : String(info.bound[7]);
          const cancelAtPeriodEnd = isPaymentActive ? info.bound[7] : info.bound[8];
          const currentPeriodEnd = isPaymentActive ? info.bound[8] : info.bound[9];

          let resolvedUserId = metadataUserId;
          if (!resolvedUserId) {
            const matchedOrder = [...orders.values()].find(
              (candidate) =>
                candidate[1] === lookupProvider &&
                (candidate[6] === lookupSubId ||
                  (lookupOrderId != null && candidate[0] === lookupOrderId)),
            );
            resolvedUserId = matchedOrder?.[2] ?? null;
          }
          const subKey = `${provider}:${subId}`;
          const existing = subscriptions.get(subKey);
          if (existing) {
            existing[2] = resolvedUserId ?? existing[2];
            existing[3] = customerId ?? existing[3];
            existing[4] = status;
            if (!isPaymentActive) {
              existing[5] = cancelAtPeriodEnd;
            }
            existing[6] = currentPeriodEnd ?? existing[6];
          } else {
            subscriptions.set(subKey, [
              subId,
              provider,
              resolvedUserId,
              customerId,
              status,
              cancelAtPeriodEnd,
              currentPeriodEnd,
            ]);
          }
        }
      }
      return batchStatements.map((): D1LikeResult => ({ success: true, meta: { changes: 1 } }));
    },
  };
  return {
    db,
    events,
    ledger,
    orders,
    entitlements,
    subscriptions,
    riskEvents,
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
      const { db, events, ledger, orders } = createFakeD1();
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
          body: JSON.stringify({ channel: "mock", orderId, sku: "pass_30d_cny" }),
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
      expect(orders.get(orderId)?.[7]).toBe("pending");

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
      expect(orders.get(orderId)?.[7]).toBe("succeeded");

      const userOrderRes = await app.request(
        `http://localhost/api/orders/mock?orderId=${encodeURIComponent(orderId)}`,
        { headers: { Authorization: `Bearer ${API_TOKEN}` } },
        env,
      );
      expect(userOrderRes.status).toBe(200);
      expect(await userOrderRes.json()).toMatchObject({
        orderId,
        status: "succeeded",
        sku: "pass_30d_cny",
      });

      const otherUserOrderRes = await app.request(
        `http://localhost/api/orders/mock?orderId=${encodeURIComponent(orderId)}`,
        { headers: { Authorization: "Bearer other-user-token" } },
        {
          ...env,
          API_AUTH_TOKEN: API_TOKEN,
          PAYKEEL_MOCK: undefined,
          API_USER_TOKENS: JSON.stringify({ "other-user-token": "another-user" }),
        },
      );
      expect(otherUserOrderRes.status).toBe(404);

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

  it("enforces privilege separation between API_USER_TOKENS and API_AUTH_TOKEN across admin and user routes", async () => {
    const { db } = createFakeD1();
    const env: WorkerEnv = {
      API_AUTH_TOKEN: API_TOKEN,
      API_USER_TOKENS: JSON.stringify({
        "user-token-a": "user-a",
        "user-token-b": "user-b",
      }),
      PUBLIC_ORIGIN: "https://billing.example.test",
      PAYKEEL_MOCK: "true",
      DB: db,
    };

    const userAHeaders = {
      Authorization: "Bearer user-token-a",
      "Content-Type": "application/json",
    };

    // User token MUST be rejected with 401 on all admin/internal routes
    const adminRequests: Array<[string, RequestInit]> = [
      [
        "http://localhost/api/refunds",
        {
          method: "POST",
          headers: userAHeaders,
          body: JSON.stringify({
            channel: "mock",
            refundId: "ref_1",
            orderId: "ord_1",
            amount: 100,
            currency: "CNY",
          }),
        },
      ],
      ["http://localhost/api/refunds/mock?refundId=ref_1", { headers: userAHeaders }],
      [
        "http://localhost/api/portal",
        {
          method: "POST",
          headers: userAHeaders,
          body: JSON.stringify({ channel: "mock", customerId: "cus_1" }),
        },
      ],
      [
        "http://localhost/api/orders/mock/close",
        {
          method: "POST",
          headers: userAHeaders,
          body: JSON.stringify({ orderId: "ord_1" }),
        },
      ],
      ["http://localhost/api/subscriptions/mock/sub_1", { headers: userAHeaders }],
      [
        "http://localhost/api/subscriptions/mock/sub_1/cancel",
        { method: "POST", headers: userAHeaders, body: "{}" },
      ],
      [
        "http://localhost/api/subscriptions/mock/sub_1/resume",
        { method: "POST", headers: userAHeaders, body: "{}" },
      ],
      [
        "http://localhost/api/subscriptions/mock/sub_1/update",
        { method: "POST", headers: userAHeaders, body: JSON.stringify({ quantity: 2 }) },
      ],
      ["http://localhost/api/admin/orders/mock?orderId=ord_1", { headers: userAHeaders }],
      ["http://localhost/api/admin/reconcile", { method: "POST", headers: userAHeaders }],
    ];

    for (const [url, init] of adminRequests) {
      const res = await app.request(url, init, env);
      expect(res.status).toBe(401);
    }

    // User token IS allowed on POST /api/checkout and GET /api/orders/:channel with cross-user isolation
    const orderId = `ord_user_a_${Date.now()}`;
    const checkoutRes = await app.request(
      "http://localhost/api/checkout",
      {
        method: "POST",
        headers: userAHeaders,
        body: JSON.stringify({ channel: "mock", orderId, sku: "pass_30d_cny" }),
      },
      env,
    );
    expect(checkoutRes.status).toBe(201);

    const ownerOrderRes = await app.request(
      `http://localhost/api/orders/mock?orderId=${encodeURIComponent(orderId)}`,
      { headers: { Authorization: "Bearer user-token-a" } },
      env,
    );
    expect(ownerOrderRes.status).toBe(200);
    expect(await ownerOrderRes.json()).toMatchObject({ orderId, userId: "user-a" });

    const crossUserOrderRes = await app.request(
      `http://localhost/api/orders/mock?orderId=${encodeURIComponent(orderId)}`,
      { headers: { Authorization: "Bearer user-token-b" } },
      env,
    );
    expect(crossUserOrderRes.status).toBe(404);

    // Admin token can query upstream order via GET /api/admin/orders/:channel and trigger reconcile
    const adminOrderRes = await app.request(
      `http://localhost/api/admin/orders/mock?orderId=${encodeURIComponent(orderId)}`,
      { headers: { Authorization: `Bearer ${API_TOKEN}` } },
      env,
    );
    expect(adminOrderRes.status).toBe(200);
    expect(await adminOrderRes.json()).toMatchObject({ orderId, status: "pending" });

    const reconcileRes = await app.request(
      "http://localhost/api/admin/reconcile",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${API_TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ staleMinutes: 15 }),
      },
      env,
    );
    expect(reconcileRes.status).toBe(200);
    expect(await reconcileRes.json()).toMatchObject({
      scanned: 0,
      settled: 0,
      closed: 0,
      failed: 0,
      errors: 0,
    });
  });

  it("requires auth on GET /api/subscription-status/:subscriptionId, enforces ownership, and ignores spoofed metadata.status", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { db, subscriptions } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        API_USER_TOKENS: JSON.stringify({
          "user-token-a": "user-a",
          "user-token-b": "user-b",
        }),
        PUBLIC_ORIGIN: "https://billing.example.test",
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
        DB: db,
      };

      // Unauthenticated -> 401
      const unauthRes = await app.request(
        "http://localhost/api/subscription-status/sub_owner_1",
        {},
        env,
      );
      expect(unauthRes.status).toBe(401);

      // Signed subscription webhook with untrusted metadata.status="canceled" MUST store status="active"
      const rawBody = JSON.stringify({
        id: "evt_sub_status_1",
        type: "customer.subscription.created",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "sub_owner_1",
            customer: "cus_owner_1",
            status: "active",
            cancel_at_period_end: false,
            current_period_end: Math.floor(Date.now() / 1000) + 86400,
            metadata: { user_id: "user-a", status: "canceled" },
          },
        },
      });
      const sig = await signStripeWebhook(rawBody, STRIPE_WHSEC);
      const webhookRes = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": sig, "content-type": "application/json" },
          body: rawBody,
        },
        env,
      );
      expect(webhookRes.status).toBe(200);
      expect(subscriptions.get("stripe:sub_owner_1")?.[4]).toBe("active");

      // Wrong user -> 404
      const wrongUserRes = await app.request(
        "http://localhost/api/subscription-status/sub_owner_1",
        { headers: { Authorization: "Bearer user-token-b" } },
        env,
      );
      expect(wrongUserRes.status).toBe(404);

      // Owner -> 200
      const ownerRes = await app.request(
        "http://localhost/api/subscription-status/sub_owner_1",
        { headers: { Authorization: "Bearer user-token-a" } },
        env,
      );
      expect(ownerRes.status).toBe(200);
      expect(await ownerRes.json()).toMatchObject({
        subscriptionId: "sub_owner_1",
        userId: "user-a",
        status: "active",
        cancelAtPeriodEnd: false,
      });
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("keeps isWriteUnknown checkout failures pending and reconciles upstream-paid orders idempotently without double-granting entitlements", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const originalFetch = globalThis.fetch;
    try {
      const { db, orders, entitlements, events, ledger } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        API_USER_TOKENS: JSON.stringify({ "user-token-a": "user-a" }),
        PUBLIC_ORIGIN: "https://billing.example.test",
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
        DB: db,
      };

      const fetchMock = vi.fn<typeof fetch>();
      vi.spyOn(globalThis, "fetch").mockImplementation(fetchMock);

      // 1. Network error on Stripe createCheckout -> isWriteUnknown: true -> order stays pending
      fetchMock.mockRejectedValueOnce(new TypeError("network connection lost"));
      const unknownOrderId = "ord_write_unknown_1";
      const unknownRes = await app.request(
        "http://localhost/api/checkout",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer user-token-a",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            channel: "stripe",
            orderId: unknownOrderId,
            sku: "pass_30d_cny",
          }),
        },
        env,
      );
      expect(unknownRes.status).toBe(504);
      expect(await unknownRes.json()).toMatchObject({
        code: "network_error",
        isWriteUnknown: true,
      });
      expect(orders.get(unknownOrderId)?.[7]).toBe("pending");

      // 2. Non-unknown error on Stripe createCheckout -> order marked failed
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: { message: "Invalid request", type: "invalid_request_error" },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        ),
      );
      const failedOrderId = "ord_known_fail_1";
      const failedRes = await app.request(
        "http://localhost/api/checkout",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer user-token-a",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            channel: "stripe",
            orderId: failedOrderId,
            sku: "pass_30d_cny",
          }),
        },
        env,
      );
      expect(failedRes.status).toBe(400);
      expect(orders.get(failedOrderId)?.[7]).toBe("failed");

      // 3. Create a Stripe checkout that returns cs_reconciled_1 and stays pending locally
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "cs_reconciled_1",
            object: "checkout.session",
            url: "https://checkout.stripe.com/c/pay/cs_reconciled_1",
            status: "open",
            payment_status: "unpaid",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const reconcileOrderId = "ord_reconcile_paid_1";
      const okCheckoutRes = await app.request(
        "http://localhost/api/checkout",
        {
          method: "POST",
          headers: {
            Authorization: "Bearer user-token-a",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            channel: "stripe",
            orderId: reconcileOrderId,
            sku: "pass_30d_cny",
          }),
        },
        env,
      );
      expect(okCheckoutRes.status).toBe(201);
      expect(orders.get(reconcileOrderId)?.[7]).toBe("pending");
      expect(orders.get(reconcileOrderId)?.[5]).toBe("cs_reconciled_1");

      // 4. Reconcile stale pending orders:
      //    - ord_write_unknown_1 (no providerOrderId) triggers per-order error without aborting
      //    - ord_reconcile_paid_1 queries cs_reconciled_1 and settles atomically
      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: "cs_reconciled_1",
            object: "checkout.session",
            mode: "payment",
            payment_status: "paid",
            status: "complete",
            amount_total: 6800,
            currency: "cny",
            created: Math.floor(Date.now() / 1000),
            client_reference_id: reconcileOrderId,
            payment_intent: "pi_reconciled_1",
            metadata: { order_id: reconcileOrderId, user_id: "user-a" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );

      const firstSummary = await reconcilePendingOrders(env, { staleMinutes: 0 });
      expect(firstSummary).toEqual({
        scanned: 2,
        settled: 1,
        closed: 0,
        failed: 0,
        errors: 1,
      });
      expect(orders.get(reconcileOrderId)?.[7]).toBe("succeeded");
      expect(events.has(`stripe:reconcile:succeeded:${reconcileOrderId}`)).toBe(true);
      expect(ledger.has(`stripe:reconcile:succeeded:${reconcileOrderId}`)).toBe(true);

      const grantedExpiry = entitlements.get("user-a")?.[0];
      expect(typeof grantedExpiry).toBe("string");

      // Repeat reconciliation does NOT re-settle ord_reconcile_paid_1 or double-grant entitlements
      const secondSummary = await reconcilePendingOrders(env, { staleMinutes: 0 });
      expect(secondSummary).toEqual({
        scanned: 1,
        settled: 0,
        closed: 0,
        failed: 0,
        errors: 1,
      });
      expect(entitlements.get("user-a")?.[0]).toBe(grantedExpiry);
    } finally {
      globalThis.fetch = originalFetch;
      vi.restoreAllMocks();
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("ignores refund.succeeded on zero-amount placeholder orders and upserts subscription on payment.succeeded", async () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const { db, events, orders, subscriptions } = createFakeD1();
      const env: WorkerEnv = {
        API_AUTH_TOKEN: API_TOKEN,
        STRIPE_SECRET_KEY: "sk_test_worker_123",
        STRIPE_WEBHOOK_SECRET: STRIPE_WHSEC,
        DB: db,
      };

      // Insert a zero-amount placeholder order directly into D1
      await db
        .prepare(
          `INSERT INTO paykeel_orders
             (order_id, provider, user_id, sku, entitlement_days, provider_order_id, subscription_id, status, amount, currency, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
        )
        .bind(
          "ord_zero_1",
          "stripe",
          "user-a",
          "pro_monthly_usd",
          0,
          "cs_zero_1",
          "sub_pay_1",
          "pending",
          0,
          "USD",
        )
        .run();

      // refund.created (status=succeeded) maps to normalized refund.succeeded;
      // MUST process the event AND NOT mark ord_zero_1 refunded because amount is 0.
      const refundBody = JSON.stringify({
        id: "evt_refund_zero_1",
        type: "refund.created",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "re_zero_1",
            status: "succeeded",
            payment_intent: "pi_zero_1",
            amount: 100,
            currency: "usd",
            metadata: { order_id: "ord_zero_1", refund_id: "ref_zero_1" },
          },
        },
      });
      const refundSig = await signStripeWebhook(refundBody, STRIPE_WHSEC);
      const refundRes = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": refundSig, "content-type": "application/json" },
          body: refundBody,
        },
        env,
      );
      expect(refundRes.status).toBe(200);
      expect(events.has("stripe:evt_refund_zero_1")).toBe(true);
      expect(orders.get("ord_zero_1")?.[7]).toBe("pending");

      // payment.succeeded with subscriptionId upserts paykeel_subscriptions in same batch
      const subPayBody = JSON.stringify({
        id: "evt_sub_pay_1",
        type: "invoice.paid",
        livemode: false,
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: "in_sub_pay_1",
            subscription: "sub_pay_1",
            customer: "cus_sub_pay_1",
            amount_paid: 1990,
            currency: "usd",
            status: "paid",
            lines: {
              data: [
                {
                  period: { end: Math.floor(Date.now() / 1000) + 2_592_000 },
                },
              ],
            },
            metadata: { order_id: "ord_zero_1" },
          },
        },
      });
      const subPaySig = await signStripeWebhook(subPayBody, STRIPE_WHSEC);
      const subPayRes = await app.request(
        "http://localhost/api/webhooks/pay/stripe",
        {
          method: "POST",
          headers: { "stripe-signature": subPaySig, "content-type": "application/json" },
          body: subPayBody,
        },
        env,
      );
      expect(subPayRes.status).toBe(200);
      expect(subscriptions.get("stripe:sub_pay_1")).toBeTruthy();
      expect(subscriptions.get("stripe:sub_pay_1")?.[2]).toBe("user-a");
      expect(subscriptions.get("stripe:sub_pay_1")?.[4]).toBe("active");
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("persists order and returns 303 redirect on POST /demo/checkout without requiring API_AUTH_TOKEN", async () => {
    const { db, orders } = createFakeD1();
    const env: WorkerEnv = {
      API_AUTH_TOKEN: "",
      PAYKEEL_MOCK: "true",
      DB: db,
    };

    const res = await app.request(
      "http://localhost/demo/checkout",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "paymentType=one_time",
      },
      env,
    );
    expect(res.status).toBe(303);
    const location = res.headers.get("Location");
    expect(location).toMatch(/^\/api\/dev\/paykeel\/checkout\/demo_/);
    const orderId = location!.split("/").pop()!;
    const saved = orders.get(orderId);
    expect(saved).toBeTruthy();
    expect(saved?.[1]).toBe("mock");
    expect(saved?.[2]).toBe("demo-user");
    expect(saved?.[7]).toBe("pending");
  });
});
