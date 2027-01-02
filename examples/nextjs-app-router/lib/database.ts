import postgres, { type ParameterOrJSON, type Sql, type TransactionSql } from "postgres";

export interface SqlTransaction {
  unsafe<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    params?: readonly unknown[],
  ): Promise<readonly T[]>;
}

export interface SqlExecutor extends SqlTransaction {
  begin<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T>;
}

interface DatabaseGlobalState {
  executor?: SqlExecutor;
  testOverride?: SqlExecutor;
}

const globalForDb = globalThis as typeof globalThis & {
  __paykeelDbState?: DatabaseGlobalState;
};

function getDbState(): DatabaseGlobalState {
  if (!globalForDb.__paykeelDbState) {
    globalForDb.__paykeelDbState = {};
  }
  return globalForDb.__paykeelDbState;
}

function wrapTransaction(client: Sql | TransactionSql): SqlTransaction {
  return {
    async unsafe<T extends Record<string, unknown> = Record<string, unknown>>(
      query: string,
      params?: readonly unknown[],
    ): Promise<readonly T[]> {
      return client.unsafe<T[]>(
        query,
        params ? ([...params] as ParameterOrJSON<never>[]) : undefined,
      );
    },
  };
}

/**
 * Injects an in-memory transactional `SqlExecutor` double for tests, or clears it when `undefined`.
 */
export function setDbForTesting(executor: SqlExecutor | undefined): void {
  const state = getDbState();
  state.testOverride = executor;
}

/**
 * Lazily initializes and caches the PostgreSQL client so Next.js builds without `DATABASE_URL`
 * do not crash at module evaluation time.
 */
export function getDb(): SqlExecutor {
  const state = getDbState();
  if (state.testOverride) {
    return state.testOverride;
  }
  if (state.executor) {
    return state.executor;
  }

  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    throw new Error("DATABASE_URL is required for the Paykeel Next.js example.");
  }

  const client = postgres(connectionString, {
    max: 5,
    prepare: false,
  });
  const base = wrapTransaction(client);

  state.executor = {
    unsafe: base.unsafe,
    async begin<T>(fn: (tx: SqlTransaction) => Promise<T>): Promise<T> {
      return (await client.begin((tx) => fn(wrapTransaction(tx)))) as T;
    },
  };
  return state.executor;
}
