/**
 * A tiny async database layer with two backends:
 *  - SQLite (built into Node, a single file) for running at home or on a small VPS.
 *  - PostgreSQL (e.g. Supabase) for hosted use.
 *
 * Queries are written once with `?` placeholders and work on both; the Postgres backend renumbers them to $1, $2…
 * Only the end-to-end encrypted data ever reaches the database, so a database provider can't read clips either way.
 */
import { DatabaseSync } from "node:sqlite";

export type Param = string | number | null | Uint8Array;

export interface Db {
  readonly kind: "sqlite" | "postgres";
  /** First row, or undefined. */
  get<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: Param[]): Promise<T[]>;
  /** Run a statement; resolves to the number of rows it changed. */
  run(sql: string, params?: Param[]): Promise<number>;
  /** Run fn in a transaction (committed if it resolves, rolled back if it throws). Use only the `Db` passed to fn inside. */
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------- SQLite

export interface SqliteDb extends Db {
  readonly kind: "sqlite";
  /** The raw connection, for the migration code and tests. */
  readonly raw: DatabaseSync;
  backupTo(file: string): Promise<void>;
}

export function openSqlite(path: string): SqliteDb {
  const raw = new DatabaseSync(path);
  raw.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");

  // One connection, many concurrent requests: a transaction must not be interleaved with other statements,
  // so everything waits its turn on this queue.
  let tail: Promise<unknown> = Promise.resolve();
  const queued = <T>(fn: () => Promise<T> | T): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next;
  };

  const ops = {
    get: <T>(sql: string, params: Param[] = []) => raw.prepare(sql).get(...params) as T | undefined,
    all: <T>(sql: string, params: Param[] = []) => raw.prepare(sql).all(...params) as T[],
    run: (sql: string, params: Param[] = []) => Number(raw.prepare(sql).run(...params).changes),
  };

  // Inside a transaction we already hold the queue, so statements run directly.
  const inner: Db = {
    kind: "sqlite",
    get: async (s, p) => ops.get(s, p),
    all: async (s, p) => ops.all(s, p),
    run: async (s, p) => ops.run(s, p),
    tx: () => Promise.reject(new Error("Nested transactions aren't supported.")),
    close: async () => {},
  } as Db;

  return {
    kind: "sqlite",
    raw,
    get: (s, p) => queued(() => ops.get(s, p)) as never,
    all: (s, p) => queued(() => ops.all(s, p)) as never,
    run: (s, p) => queued(() => ops.run(s, p)),
    tx: <T>(fn: (tx: Db) => Promise<T>) =>
      queued(async () => {
        raw.exec("BEGIN IMMEDIATE");
        try {
          const out = await fn(inner);
          raw.exec("COMMIT");
          return out;
        } catch (err) {
          raw.exec("ROLLBACK");
          throw err;
        }
      }),
    backupTo: (file: string) => queued(() => void raw.prepare("VACUUM INTO ?").run(file)),
    close: () => queued(() => raw.close()),
  };
}

// ---------------------------------------------------------------- PostgreSQL

/** The small part of node-postgres that we use (so tests can plug in another client). */
export interface PgClientLike {
  query(sql: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[]; rowCount: number | null }>;
}
export interface PgPoolLike extends PgClientLike {
  connect(): Promise<PgClientLike & { release(err?: unknown): void }>;
  end(): Promise<void>;
}

/** `?` -> `$1, $2, …` (none of our queries contain a literal `?`). */
export const toPgSql = (sql: string) => {
  let n = 0;
  return sql.replace(/\?/g, () => `$${++n}`);
};

// node-postgres wants a Buffer for bytea; a plain Uint8Array is converted to one to be safe.
const pgParams = (params: Param[]) => params.map((p) => (p instanceof Uint8Array && !Buffer.isBuffer(p) ? Buffer.from(p.buffer, p.byteOffset, p.byteLength) : p));

export function wrapPgPool(pool: PgPoolLike): Db {
  const make = (client: PgClientLike): Omit<Db, "tx" | "close" | "kind"> => ({
    get: async <T>(sql: string, params: Param[] = []) => (await client.query(toPgSql(sql), pgParams(params))).rows[0] as T | undefined,
    all: async <T>(sql: string, params: Param[] = []) => (await client.query(toPgSql(sql), pgParams(params))).rows as T[],
    run: async (sql, params = []) => (await client.query(toPgSql(sql), pgParams(params))).rowCount ?? 0,
  });
  return {
    kind: "postgres",
    ...make(pool),
    async tx<T>(fn: (tx: Db) => Promise<T>) {
      const client = await pool.connect();
      const inner: Db = {
        kind: "postgres",
        ...make(client),
        tx: () => Promise.reject(new Error("Nested transactions aren't supported.")),
        close: async () => {},
      };
      try {
        await client.query("BEGIN");
        const out = await fn(inner);
        await client.query("COMMIT");
        client.release();
        return out;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        client.release();
        throw err;
      }
    },
    close: () => pool.end(),
  };
}

/** Connect with the `pg` package (installed as a normal dependency; only loaded when DATABASE_URL is set). */
export async function openPostgres(url: string): Promise<Db> {
  const mod = (await import("pg")) as unknown as { default?: PgModule } & PgModule;
  const pg = mod.default ?? mod;
  // Timestamps are milliseconds in BIGINT columns and counts are BIGINT: hand them back as JS numbers (all far below 2^53).
  pg.types.setTypeParser(20, (v: string) => Number(v));
  const local = /@(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(url);
  const pool = new pg.Pool({
    connectionString: url,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    // Supabase (and most hosts) require TLS; skip it only for a database on this machine.
    ssl: local || /sslmode=disable/.test(url) ? undefined : { rejectUnauthorized: process.env.PG_SSL_INSECURE !== "1" },
  });
  return wrapPgPool(pool as unknown as PgPoolLike);
}

interface PgModule {
  types: { setTypeParser(oid: number, fn: (v: string) => unknown): void };
  Pool: new (opts: Record<string, unknown>) => unknown;
}
