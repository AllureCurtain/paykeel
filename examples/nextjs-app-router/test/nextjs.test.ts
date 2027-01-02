import type { MockProvider } from "paykeel/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as getChannels } from "../app/api/channels/route";
import { POST as postCheckout } from "../app/api/checkout/route";
import { GET as getDevSession, POST as postDevSession } from "../app/api/dev/session/route";
import { GET as getOrderById } from "../app/api/orders/[orderId]/route";
import { POST as postReconcile } from "../app/api/reconcile/route";
import { POST as postWebhook } from "../app/api/webhooks/[provider]/route";
import { processWebhookAtomically } from "../lib/billing";
import { getDb, type SqlExecutor, type SqlTransaction, setDbForTesting } from "../lib/database";
import { getPaymentRouter, PRODUCT_CATALOG, resetPaykeelStateForTesting } from "../lib/paykeel";
import {
  constantTimeEqual,
  createSessionCookie,
  getRequestUserId,
  getUserIdFromCookie,
} from "../lib/session";

interface FakeOrderRow {
  order_id: string;
  user_id: string | null;
  provider: string;
  provider_order_id: string | null;
  sku: string;
  amount: number;
  currency: string;
  status: string;
  refunded_amount: number;
  paid_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

interface FakeWebhookEventRow {
  provider: string;
  event_id: string;
  event_type: string;
  order_id: string | null;
}

interface FakeLedgerEntryRow {
  entry_id: string;
  order_id: string;
  user_id: string | null;
  amount: number;
  currency: string;
  reason: string;
  event_id: string;
}

interface FakeRiskEventRow {
  provider: string;
  event_id: string;
  order_id: string | null;
  event_type: string;
  occurred_at: string;
}

interface FakeSubscriptionRow {
  provider: string;
  subscription_id: string;
  customer_id: string | null;
  user_id: string | null;
  status: string;
  cancel_at_period_end: boolean;
  current_period_end: string | null;
}

interface FakeEntitlementRow {
  user_id: string;
  expires_at: Date;
}

interface FakeTables {
  orders: Map<string, FakeOrderRow>;
  webhookEvents: Map<string, FakeWebhookEventRow>;
  ledgerEntries: Map<string, FakeLedgerEntryRow>;
  riskEvents: Map<string, FakeRiskEventRow>;
  subscriptions: Map<string, FakeSubscriptionRow>;
  entitlements: Map<string, FakeEntitlementRow>;
}

function cloneTables(tables: FakeTables): FakeTables {
  return {
    orders: new Map(
      Array.from(tables.orders.entries(), ([k, v]) => [
        k,
        {
          ...v,
          paid_at: v.paid_at ? new Date(v.paid_at.getTime()) : null,
          created_at: new Date(v.created_at.getTime()),
          updated_at: new Date(v.updated_at.getTime()),
        },
      ]),
    ),
    webhookEvents: new Map(Array.from(tables.webhookEvents.entries(), ([k, v]) => [k, { ...v }])),
    ledgerEntries: new Map(Array.from(tables.ledgerEntries.entries(), ([k, v]) => [k, { ...v }])),
    riskEvents: new Map(Array.from(tables.riskEvents.entries(), ([k, v]) => [k, { ...v }])),
    subscriptions: new Map(Array.from(tables.subscriptions.entries(), ([k, v]) => [k, { ...v }])),
    entitlements: new Map(
      Array.from(tables.entitlements.entries(), ([k, v]) => [
        k,
        { ...v, expires_at: new Date(v.expires_at.getTime()) },
      ]),
    ),
  };
}

class InMemorySqlExecutor implements SqlExecutor {
  tables: FakeTables = {
    orders: new Map(),
    webhookEvents: new Map(),
    ledgerEntries: new Map(),
    riskEvents: new Map(),
    subscriptions: new Map(),
    entitlements: new Map(),
  };

  private failOnceSubstring: string | undefined;

  failNextQueryMatching(substring: string): void {
    this.failOnceSubstring = substring;
  }

  private runAgainst<T extends Record<string, unknown>>(
    target: FakeTables,
    query: string,
    params: readonly unknown[] = [],
  ): readonly T[] {
    if (this.failOnceSubstring && query.includes(this.failOnceSubstring)) {
      this.failOnceSubstring = undefined;
      throw new Error(`Simulated DB failure on query: ${query}`);
    }

    const normalized = query.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("INSERT INTO orders ")) {
      const [orderId, userId, provider, sku, amount, currency] = params as [
        string,
        string | null,
        string,
        string,
        number,
        string,
      ];
      const now = new Date();
      target.orders.set(orderId, {
        order_id: orderId,
        user_id: userId,
        provider,
        provider_order_id: null,
        sku,
        amount,
        currency,
        status: "pending",
        refunded_amount: 0,
        paid_at: null,
        created_at: now,
        updated_at: now,
      });
      return [] as unknown as readonly T[];
    }

    if (normalized.startsWith("UPDATE orders SET provider_order_id = $1")) {
      const [providerOrderId, orderId, userId] = params as [string | null, string, string];
      const order = target.orders.get(orderId);
      if (order && order.user_id === userId) {
        order.provider_order_id = providerOrderId;
        order.updated_at = new Date();
      }
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith(
        "UPDATE orders SET status = 'failed', updated_at = NOW() WHERE order_id = $1 AND user_id = $2",
      )
    ) {
      const [orderId, userId] = params as [string, string];
      const order = target.orders.get(orderId);
      if (order && order.user_id === userId && order.status === "pending") {
        order.status = "failed";
        order.updated_at = new Date();
      }
      return [] as unknown as readonly T[];
    }

    if (normalized.startsWith("SELECT o.order_id, o.provider, o.sku, o.status")) {
      const [orderId, userId] = params as [string, string];
      const order = target.orders.get(orderId);
      if (!order || order.user_id !== userId) {
        return [] as unknown as readonly T[];
      }
      const entitlement = order.user_id ? target.entitlements.get(order.user_id) : undefined;
      return [
        {
          order_id: order.order_id,
          provider: order.provider,
          sku: order.sku,
          status: order.status,
          amount: order.amount,
          currency: order.currency,
          refunded_amount: order.refunded_amount,
          paid_at: order.paid_at,
          entitlement_expires_at: entitlement?.expires_at ?? null,
        } as unknown as T,
      ];
    }

    if (normalized.startsWith("INSERT INTO webhook_events ")) {
      const [provider, eventId, eventType, orderId] = params as [
        string,
        string,
        string,
        string | null,
      ];
      const key = `${provider}:${eventId}`;
      if (target.webhookEvents.has(key)) {
        return [] as unknown as readonly T[];
      }
      target.webhookEvents.set(key, {
        provider,
        event_id: eventId,
        event_type: eventType,
        order_id: orderId,
      });
      return [{ event_id: eventId } as unknown as T];
    }

    if (normalized.startsWith("UPDATE orders SET status = 'succeeded'")) {
      const [providerOrderId, occurredAt, orderId, provider] = params as [
        string | null,
        string,
        string,
        string,
      ];
      const order = target.orders.get(orderId);
      if (!order || order.provider !== provider || order.status !== "pending") {
        return [] as unknown as readonly T[];
      }
      order.status = "succeeded";
      order.provider_order_id = providerOrderId ?? order.provider_order_id;
      order.paid_at = new Date(occurredAt);
      order.updated_at = new Date();
      return [
        {
          user_id: order.user_id,
          amount: order.amount,
          currency: order.currency,
          sku: order.sku,
        } as unknown as T,
      ];
    }

    if (normalized.startsWith("INSERT INTO ledger_entries ")) {
      const [entryId, orderId, userId, amount, currency, eventId] = params as [
        string,
        string,
        string | null,
        number,
        string,
        string,
      ];
      const reason = normalized.includes("'refund.succeeded'")
        ? "refund.succeeded"
        : "payment.succeeded";
      const dedupKey = `${orderId}:${reason}:${eventId}`;
      if (!target.ledgerEntries.has(dedupKey)) {
        target.ledgerEntries.set(dedupKey, {
          entry_id: entryId,
          order_id: orderId,
          user_id: userId,
          amount,
          currency,
          reason,
          event_id: eventId,
        });
      }
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith("INSERT INTO entitlements ") &&
      normalized.includes("make_interval(days => $2)")
    ) {
      const [userId, days] = params as [string, number];
      const now = Date.now();
      const existing = target.entitlements.get(userId);
      const baseMs = existing ? Math.max(existing.expires_at.getTime(), now) : now;
      target.entitlements.set(userId, {
        user_id: userId,
        expires_at: new Date(baseMs + days * 86_400_000),
      });
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith("INSERT INTO entitlements ") &&
      normalized.includes("$2::timestamptz")
    ) {
      const [userId, expiresAt] = params as [string, string];
      const targetMs = Date.parse(expiresAt);
      const existing = target.entitlements.get(userId);
      const nextMs = existing ? Math.max(existing.expires_at.getTime(), targetMs) : targetMs;
      target.entitlements.set(userId, {
        user_id: userId,
        expires_at: new Date(nextMs),
      });
      return [] as unknown as readonly T[];
    }

    if (normalized.startsWith("INSERT INTO subscriptions ")) {
      const hasStaticActive = normalized.includes("VALUES ($1, $2, $3, $4, 'active', $5, $6)");
      const [provider, subscriptionId, customerId, userId] = params as [
        string,
        string,
        string | null,
        string | null,
      ];
      const status = hasStaticActive ? "active" : (params[4] as string);
      const cancelAtPeriodEnd = hasStaticActive ? (params[4] as boolean) : (params[5] as boolean);
      const currentPeriodEnd = hasStaticActive
        ? (params[5] as string | null)
        : (params[6] as string | null);

      const key = `${provider}:${subscriptionId}`;
      const existing = target.subscriptions.get(key);
      const nextRow: FakeSubscriptionRow = {
        provider,
        subscription_id: subscriptionId,
        customer_id: customerId ?? existing?.customer_id ?? null,
        user_id: userId ?? existing?.user_id ?? null,
        status,
        cancel_at_period_end: cancelAtPeriodEnd,
        current_period_end: currentPeriodEnd ?? existing?.current_period_end ?? null,
      };
      target.subscriptions.set(key, nextRow);
      return normalized.includes("RETURNING user_id")
        ? ([{ user_id: nextRow.user_id }] as unknown as readonly T[])
        : ([] as unknown as readonly T[]);
    }

    if (
      normalized.startsWith(
        "UPDATE orders SET status = $1, updated_at = NOW() WHERE order_id = $2 AND provider = $3 AND status = 'pending'",
      )
    ) {
      const [status, orderId, provider] = params as [string, string, string];
      const order = target.orders.get(orderId);
      if (order && order.provider === provider && order.status === "pending") {
        order.status = status;
        order.updated_at = new Date();
      }
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith(
        "UPDATE orders SET status = 'closed', updated_at = NOW() WHERE order_id = $1 AND provider = $2 AND status = 'pending'",
      )
    ) {
      const [orderId, provider] = params as [string, string];
      const order = target.orders.get(orderId);
      if (order && order.provider === provider && order.status === "pending") {
        order.status = "closed";
        order.updated_at = new Date();
      }
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith(
        "UPDATE orders SET refunded_amount = LEAST(amount, refunded_amount + $1)",
      )
    ) {
      const [amount, orderId, provider] = params as [number, string, string];
      const order = target.orders.get(orderId);
      if (!order || order.provider !== provider || order.amount <= 0) {
        return [] as unknown as readonly T[];
      }
      const nextRefunded = Math.min(order.amount, order.refunded_amount + amount);
      order.status =
        order.refunded_amount + amount >= order.amount ? "refunded" : "partially_refunded";
      order.refunded_amount = nextRefunded;
      order.updated_at = new Date();
      return [{ user_id: order.user_id, currency: order.currency } as unknown as T];
    }

    if (normalized.startsWith("INSERT INTO risk_events ")) {
      const [provider, eventId, orderId, eventType, occurredAt] = params as [
        string,
        string,
        string | null,
        string,
        string,
      ];
      const key = `${provider}:${eventId}`;
      if (!target.riskEvents.has(key)) {
        target.riskEvents.set(key, {
          provider,
          event_id: eventId,
          order_id: orderId,
          event_type: eventType,
          occurred_at: occurredAt,
        });
      }
      return [] as unknown as readonly T[];
    }

    if (
      normalized.startsWith(
        "SELECT order_id, provider, provider_order_id, created_at FROM orders WHERE status = 'pending'",
      )
    ) {
      const [staleMinutes, limit] = params as [number, number];
      const cutoffMs = Date.now() - staleMinutes * 60_000;
      const matches = Array.from(target.orders.values())
        .filter((order) => order.status === "pending" && order.created_at.getTime() <= cutoffMs)
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime())
        .slice(0, limit)
        .map((order) => ({
          order_id: order.order_id,
          provider: order.provider,
          provider_order_id: order.provider_order_id,
          created_at: order.created_at,
        }));
      return matches as unknown as readonly T[];
    }

    throw new Error(`Unsupported test SQL query: ${normalized}`);
  }

  async unsafe<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params?: readonly unknown[],
  ): Promise<readonly T[]> {
    return this.runAgainst<T>(this.tables, query, params);
  }

  async begin<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T> {
    const working = cloneTables(this.tables);
    const tx: SqlTransaction = {
      unsafe: async <R extends Record<string, unknown> = Record<string, unknown>>(
        query: string,
        params?: readonly unknown[],
      ): Promise<readonly R[]> => this.runAgainst<R>(working, query, params),
    };
    const result = await fn(tx);
    this.tables = working;
    return result;
  }
}

function extractSessionCookieHeader(response: Response): string {
  const setCookie = response.headers.get("set-cookie");
  if (!setCookie) {
    throw new Error("Expected Set-Cookie header on response.");
  }
  return setCookie.split(";")[0]!;
}

describe("Next.js App Router Paykeel integration", () => {
  let fakeDb: InMemorySqlExecutor;

  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "test");
    vi.stubEnv("PAYKEEL_MOCK", "true");
    vi.stubEnv("PAYKEEL_SESSION_SECRET", "test-session-secret-with-at-least-32-chars");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "http://localhost:3000");
    vi.stubEnv("RECONCILE_AUTH_TOKEN", "test-reconcile-token-secret-value");

    resetPaykeelStateForTesting();
    fakeDb = new InMemorySqlExecutor();
    setDbForTesting(fakeDb);
  });

  afterEach(() => {
    setDbForTesting(undefined);
    resetPaykeelStateForTesting();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("lazily throws from getDb() only when DATABASE_URL is unset and no test override is set", () => {
    setDbForTesting(undefined);
    vi.stubEnv("DATABASE_URL", "");
    expect(() => getDb()).toThrow("DATABASE_URL is required");
  });

  it("signs, verifies, expires, and safely rejects malformed session cookies", async () => {
    const token = await createSessionCookie("user_123");
    expect(await getUserIdFromCookie(token)).toBe("user_123");

    const [payload, sig] = token.split(".");
    const tamperedSig = `${sig!.slice(0, -1)}${sig!.endsWith("A") ? "B" : "A"}`;
    expect(await getUserIdFromCookie(`${payload}.${tamperedSig}`)).toBeUndefined();
    expect(await getUserIdFromCookie("not-valid-base64!!!.%%%")).toBeUndefined();
    expect(await getUserIdFromCookie("no-dot-separator")).toBeUndefined();

    // Expired token returns undefined
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    const shortLived = await createSessionCookie("user_exp");
    nowSpy.mockReturnValue(1_000_000 + 86_400_001);
    expect(await getUserIdFromCookie(shortLived)).toBeUndefined();
    nowSpy.mockRestore();

    // Malformed percent encoding in Cookie header returns undefined instead of throwing
    const badReq = new Request("http://localhost:3000/api/checkout", {
      headers: { cookie: "paykeel_example_session=%E0%A4%A" },
    });
    expect(await getRequestUserId(badReq)).toBeUndefined();

    expect(await constantTimeEqual("abc123", "abc123")).toBe(true);
    expect(await constantTimeEqual("abc123", "abc124")).toBe(false);
    expect(await constantTimeEqual("abc123", "abc")).toBe(false);
  });

  it("serves GET and POST /api/dev/session in dev and returns 404 in production", async () => {
    const getRes = await getDevSession();
    expect(getRes.status).toBe(303);
    expect(getRes.headers.get("location")).toBe("/");
    const getCookie = extractSessionCookieHeader(getRes);
    expect(getCookie).toContain("paykeel_example_session=");

    const postRes = await postDevSession();
    expect(postRes.status).toBe(303);
    expect(postRes.headers.get("location")).toBe("/");
    expect(extractSessionCookieHeader(postRes)).toContain("paykeel_example_session=");

    vi.stubEnv("NODE_ENV", "production");
    expect((await getDevSession()).status).toBe(404);
    expect((await postDevSession()).status).toBe(404);
  });

  it("GET /api/channels lists configured channels including mock", async () => {
    const res = await getChannels();
    expect(res.status).toBe(200);
    const body = (await res.json()) as { channels: Array<{ key: string; provider: string }> };
    expect(body.channels.some((c) => c.key === "mock" && c.provider === "mock")).toBe(true);
  });

  it("POST /api/checkout enforces auth, persists pending order, and handles write errors", async () => {
    const unauthRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    expect(unauthRes.status).toBe(401);

    const sessionToken = await createSessionCookie("alice");
    const cookieHeader = `paykeel_example_session=${encodeURIComponent(sessionToken)}`;

    // Non-object JSON body returns 400 instead of 500 TypeError
    const nullBodyRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: "null",
      }),
    );
    expect(nullBodyRes.status).toBe(400);

    // Normal success
    const okRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      orderId: string;
      checkoutUrl?: string;
      provider: string;
    };
    expect(okBody.provider).toBe("mock");
    expect(okBody.checkoutUrl).toContain(`/api/dev/paykeel/checkout/${okBody.orderId}`);
    const savedOrder = fakeDb.tables.orders.get(okBody.orderId);
    expect(savedOrder?.status).toBe("pending");
    expect(savedOrder?.provider_order_id).toBeTruthy();

    // isWriteUnknown keeps order pending for reconciliation
    const mockProvider = getPaymentRouter().get("mock") as MockProvider;
    mockProvider.failNext("createCheckout", "network_error");
    const unknownRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    expect(unknownRes.status).toBe(502);
    const unknownJson = (await unknownRes.json()) as { isWriteUnknown: boolean };
    expect(unknownJson.isWriteUnknown).toBe(true);
    const pendingOrders = Array.from(fakeDb.tables.orders.values()).filter(
      (o) => o.status === "pending",
    );
    expect(pendingOrders).toHaveLength(2);

    // Non-unknown error marks order failed
    mockProvider.failNext("createCheckout", "validation");
    const failedRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    expect(failedRes.status).toBe(400);
    const failedOrders = Array.from(fakeDb.tables.orders.values()).filter(
      (o) => o.status === "failed",
    );
    expect(failedOrders).toHaveLength(1);
  });

  it("settles mock webhook atomically, enforces idempotency, rolls back on DB failure, and handles FK-free subscription/risk events", async () => {
    const sessionToken = await createSessionCookie("alice");
    const cookieHeader = `paykeel_example_session=${encodeURIComponent(sessionToken)}`;

    // Non-object JSON body returns 400 instead of 500 TypeError
    const nullBodyRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: "null",
      }),
    );
    expect(nullBodyRes.status).toBe(400);

    const checkoutRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", cookie: cookieHeader },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    const { orderId } = (await checkoutRes.json()) as { orderId: string };
    const mockProvider = getPaymentRouter().get("mock") as MockProvider;

    const paidEvent = mockProvider.completeOrder(orderId);
    const signedRequest = await mockProvider.createSignedWebhookRequest(paidEvent, {
      url: "http://localhost:3000/api/webhooks/mock",
    });

    // Simulate mid-transaction DB failure on ledger insert -> webhook_events MUST roll back
    fakeDb.failNextQueryMatching("INSERT INTO ledger_entries");
    const failedWebhookRes = await postWebhook(signedRequest.clone(), {
      params: Promise.resolve({ provider: "mock" }),
    });
    expect(failedWebhookRes.status).toBe(500);
    expect(fakeDb.tables.webhookEvents.size).toBe(0);
    expect(fakeDb.tables.orders.get(orderId)?.status).toBe("pending");
    expect(fakeDb.tables.entitlements.has("alice")).toBe(false);

    // Retry succeeds and settles orders + ledger_entries + 30-day entitlement
    const okWebhookRes = await postWebhook(signedRequest.clone(), {
      params: Promise.resolve({ provider: "mock" }),
    });
    expect(okWebhookRes.status).toBe(200);
    expect(fakeDb.tables.orders.get(orderId)?.status).toBe("succeeded");
    expect(fakeDb.tables.ledgerEntries.size).toBe(1);

    const entitlement = fakeDb.tables.entitlements.get("alice");
    expect(entitlement).toBeDefined();
    const expectedDays = PRODUCT_CATALOG.pass_30d_cny!.passDays!;
    const deltaDays = (entitlement!.expires_at.getTime() - Date.now()) / 86_400_000;
    expect(deltaDays).toBeGreaterThan(expectedDays - 0.1);
    expect(deltaDays).toBeLessThan(expectedDays + 0.1);

    // Replay is deduplicated without double-crediting
    const replayResult = await processWebhookAtomically(paidEvent, fakeDb);
    expect(replayResult.deduplicated).toBe(true);
    expect(fakeDb.tables.ledgerEntries.size).toBe(1);
    const afterReplayDeltaDays =
      (fakeDb.tables.entitlements.get("alice")!.expires_at.getTime() - Date.now()) / 86_400_000;
    expect(afterReplayDeltaDays).toBeLessThan(expectedDays + 0.1);

    // Subscription renewal & dispute webhooks without a local orders row succeed cleanly (no FK 500)
    const periodEnd = new Date(Date.now() + 60 * 86_400_000).toISOString();
    const renewalResult = await processWebhookAtomically(
      {
        eventId: "evt_renewal_no_order",
        provider: "mock",
        type: "payment.succeeded",
        occurredAt: new Date().toISOString(),
        orderId: "upstream_invoice_not_in_orders",
        subscriptionId: "sub_external_1",
        customerId: "cus_external_1",
        currentPeriodEnd: periodEnd,
        amount: 1990,
        currency: "USD",
        metadata: { user_id: "bob" },
        raw: {},
      },
      fakeDb,
    );
    expect(renewalResult.deduplicated).toBe(false);
    expect(fakeDb.tables.subscriptions.get("mock:sub_external_1")?.status).toBe("active");
    expect(fakeDb.tables.entitlements.get("bob")?.expires_at.toISOString()).toBe(periodEnd);

    // Subscription status ignores untrusted metadata.status and preserves user_id
    await processWebhookAtomically(
      {
        eventId: "evt_sub_updated_no_user",
        provider: "mock",
        type: "subscription.updated",
        occurredAt: new Date().toISOString(),
        subscriptionId: "sub_external_1",
        cancelAtPeriodEnd: true,
        metadata: { status: "canceled" },
        raw: {},
      },
      fakeDb,
    );
    const updatedSub = fakeDb.tables.subscriptions.get("mock:sub_external_1");
    expect(updatedSub?.status).toBe("active");
    expect(updatedSub?.cancel_at_period_end).toBe(true);
    expect(updatedSub?.user_id).toBe("bob");

    // Risk event referencing an external order ID settles without FK violation
    const riskResult = await processWebhookAtomically(
      {
        eventId: "evt_dispute_external",
        provider: "mock",
        type: "dispute.created",
        occurredAt: new Date().toISOString(),
        orderId: "external_charge_1",
        metadata: {},
        raw: {},
      },
      fakeDb,
    );
    expect(riskResult.deduplicated).toBe(false);
    expect(fakeDb.tables.riskEvents.get("mock:evt_dispute_external")?.event_type).toBe(
      "dispute.created",
    );
  });

  it("GET /api/orders/[orderId] enforces owner isolation", async () => {
    const aliceToken = await createSessionCookie("alice");
    const bobToken = await createSessionCookie("bob");

    const checkoutRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `paykeel_example_session=${encodeURIComponent(aliceToken)}`,
        },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    const { orderId } = (await checkoutRes.json()) as { orderId: string };

    const mockProvider = getPaymentRouter().get("mock") as MockProvider;
    await processWebhookAtomically(mockProvider.completeOrder(orderId), fakeDb);

    const ownerRes = await getOrderById(
      new Request(`http://localhost:3000/api/orders/${orderId}`, {
        headers: { cookie: `paykeel_example_session=${encodeURIComponent(aliceToken)}` },
      }),
      { params: Promise.resolve({ orderId }) },
    );
    expect(ownerRes.status).toBe(200);
    const ownerJson = (await ownerRes.json()) as {
      orderId: string;
      status: string;
      entitlementExpiresAt?: string;
    };
    expect(ownerJson.orderId).toBe(orderId);
    expect(ownerJson.status).toBe("succeeded");
    expect(ownerJson.entitlementExpiresAt).toBeTruthy();

    const otherUserRes = await getOrderById(
      new Request(`http://localhost:3000/api/orders/${orderId}`, {
        headers: { cookie: `paykeel_example_session=${encodeURIComponent(bobToken)}` },
      }),
      { params: Promise.resolve({ orderId }) },
    );
    expect(otherUserRes.status).toBe(404);
  });

  it("POST /api/reconcile requires Bearer auth and reconciles stale pending orders once", async () => {
    const missingAuth = await postReconcile(
      new Request("http://localhost:3000/api/reconcile", { method: "POST" }),
    );
    expect(missingAuth.status).toBe(401);

    const wrongAuth = await postReconcile(
      new Request("http://localhost:3000/api/reconcile", {
        method: "POST",
        headers: { Authorization: "Bearer wrong-token" },
      }),
    );
    expect(wrongAuth.status).toBe(401);

    // Create a checkout, mark it stale in DB, and advance upstream MockProvider state without webhook
    const aliceToken = await createSessionCookie("alice");
    const checkoutRes = await postCheckout(
      new Request("http://localhost:3000/api/checkout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          cookie: `paykeel_example_session=${encodeURIComponent(aliceToken)}`,
        },
        body: JSON.stringify({ sku: "pass_30d_cny", channel: "mock" }),
      }),
    );
    const { orderId } = (await checkoutRes.json()) as { orderId: string };
    const mockProvider = getPaymentRouter().get("mock") as MockProvider;
    mockProvider.completeOrder(orderId); // upstream is succeeded; local DB is still pending

    const dbOrder = fakeDb.tables.orders.get(orderId)!;
    dbOrder.created_at = new Date(Date.now() - 20 * 60_000);

    const firstReconcile = await postReconcile(
      new Request("http://localhost:3000/api/reconcile", {
        method: "POST",
        headers: { Authorization: "Bearer test-reconcile-token-secret-value" },
      }),
    );
    expect(firstReconcile.status).toBe(200);
    expect(await firstReconcile.json()).toEqual({
      scanned: 1,
      settled: 1,
      closed: 0,
      failed: 0,
      errors: 0,
    });
    expect(fakeDb.tables.orders.get(orderId)?.status).toBe("succeeded");
    expect(fakeDb.tables.ledgerEntries.size).toBe(1);
    expect(fakeDb.tables.entitlements.has("alice")).toBe(true);

    // Re-run does not scan or double-credit settled orders
    const secondReconcile = await postReconcile(
      new Request("http://localhost:3000/api/reconcile", {
        method: "POST",
        headers: { Authorization: "Bearer test-reconcile-token-secret-value" },
      }),
    );
    expect(secondReconcile.status).toBe(200);
    expect(await secondReconcile.json()).toEqual({
      scanned: 0,
      settled: 0,
      closed: 0,
      failed: 0,
      errors: 0,
    });
    expect(fakeDb.tables.ledgerEntries.size).toBe(1);
  });
});
