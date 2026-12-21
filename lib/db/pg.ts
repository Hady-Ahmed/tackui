import { logError } from "@/lib/log/error";
import {
  Pool,
  type QueryResult,
  type QueryResultRow,
  type QueryConfig,
  type QueryConfigValues,
} from "pg";

export interface PgQueryable {
  query<T extends QueryResultRow = QueryResultRow>(
    text: string,
    values?: QueryConfigValues<unknown[]>,
  ): Promise<QueryResult<T>>;
  query<T extends QueryResultRow = QueryResultRow>(
    config: QueryConfig<unknown[]>,
  ): Promise<QueryResult<T>>;
}

export interface PgClient extends PgQueryable {
  release(): void;
}

let pool: Pool | null = null;
let testClient: PgClient | null = null;

/**
 * Returns the shared pg.Pool to pass to consumers that expect a Pool
 * (e.g. Better Auth's `database:` option). In tests, returns the injected
 * pg-mem pool (which is structurally compatible with pg.Pool).
 *
 * NOTE: this returns the Pool *instance* without forcing it to connect —
 * the underlying pg.Pool is lazy and only connects on first `query()`.
 * This makes it safe to call at module load time (e.g. from `auth.ts`
 * during `next build`) even when `DATABASE_URL` is not yet set. The
 * actual connection (and the helpful DATABASE_URL-missing error) is
 * deferred until the first query runs.
 */
export function getPoolOrTestClient(): Pool {
  if (testClient) return testClient as unknown as Pool;
  if (!pool) {
    // Construct without throwing if DATABASE_URL is unset — pg.Pool accepts
    // a missing connectionString and only fails on connect. We surface the
    // helpful error in query()/withTransaction() instead.
    pool = new Pool({
      connectionString: process.env.DATABASE_URL || "postgres://invalid:invalid@invalid:5432/invalid",
      max: Number(process.env.PG_POOL_MAX ?? 10),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT ?? 5_000),
    });
    pool.on("error", (err) => {
      logError("[pg] idle client error", err);
    });
  }
  return pool;
}

const DATABASE_URL_HINT =
  "DATABASE_URL is not set. Set it to a Postgres connection string " +
  "(e.g. postgres://user:pass@localhost:5432/dbname) or run the app " +
  "with docker-compose, which provides one automatically.";

export function getPool(): Pool {
  if (!process.env.DATABASE_URL) {
    throw new Error(DATABASE_URL_HINT);
  }
  return getPoolOrTestClient();
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  values?: unknown[],
): Promise<QueryResult<T>> {
  if (testClient) return testClient.query<T>(text, values);
  if (!process.env.DATABASE_URL) {
    throw new Error(DATABASE_URL_HINT);
  }
  return getPoolOrTestClient().query<T>(text, values);
}

export async function withTransaction<T>(
  fn: (client: PgQueryable) => Promise<T>,
  connectionPool?: Pool,
): Promise<T> {
  if (!connectionPool && !testClient && !process.env.DATABASE_URL) {
    throw new Error(DATABASE_URL_HINT);
  }
  // ONE pinned connection per transaction: BEGIN, the callback's
  // statements, and COMMIT must share a session. The client is checked
  // out with connect() rather than fired through pool.query(), which
  // takes a fresh client per call — under concurrency that would scatter
  // one transaction's statements across connections (a COMMIT could land
  // on a session that never saw the BEGIN). In tests the injected client
  // IS the connection; its connect() just yields itself.
  const client = await (connectionPool ?? getPoolOrTestClient()).connect();
  try {
    await client.query("BEGIN");
    try {
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  } finally {
    client.release();
  }
}

export function setTestDb(client: PgClient | null): void {
  testClient = client;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}
