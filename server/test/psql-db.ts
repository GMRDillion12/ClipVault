/**
 * TEST ONLY. A `Db` for PostgreSQL that talks through the `psql` command-line client, so the whole store test suite
 * can run against a real Postgres server on machines where the `pg` npm package isn't installed.
 * Production uses `pg` (see src/db.ts); the SQL and the Db interface are the same.
 */
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { toPgSql } from "../src/db.ts";
import type { Db, Param } from "../src/db.ts";

const END = "__CV_END__";

const lit = (p: Param): string => {
  if (p === null) return "NULL";
  if (typeof p === "number") return String(p);
  if (typeof p === "string") return `'${p.replaceAll("'", "''")}'`;
  return `'\\x${Buffer.from(p).toString("hex")}'::bytea`;
};
const inline = (sql: string, params: Param[]) => toPgSql(sql).replace(/\$(\d+)/g, (_, n) => lit(params[Number(n) - 1]));

class Conn {
  private proc: ChildProcessWithoutNullStreams;
  private buf = "";
  private waiter: ((s: string) => void) | null = null;
  constructor(url: string) {
    this.proc = spawn("psql", ["-X", "-A", "-t", "-q", "-v", "ON_ERROR_STOP=0", url]);
    this.proc.stdout.on("data", (d) => {
      this.buf += d.toString();
      this.flush();
    });
    this.proc.stderr.on("data", () => {}); // errors are reported through :ERROR below
  }
  private flush() {
    const i = this.buf.indexOf(END);
    if (i < 0 || !this.waiter) return;
    const nl = this.buf.indexOf("\n", i);
    if (nl < 0) return;
    const chunk = this.buf.slice(0, nl);
    this.buf = this.buf.slice(nl + 1);
    const w = this.waiter;
    this.waiter = null;
    w(chunk);
  }
  /** Send one statement; resolves to its output text. */
  exec(sql: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.waiter = (chunk) => {
        const i = chunk.lastIndexOf(END);
        const out = chunk.slice(0, i).trim();
        const tail = chunk.slice(i + END.length).trim();
        if (tail.startsWith("true")) reject(new Error(tail.replace(/^true\s*/, "").replace(/^'|'$/g, "").replaceAll("''", "'")));
        else resolve(out);
      };
      // The statement, then a marker line that also reports whether it failed.
      this.proc.stdin.write(`${sql.trim().replace(/;$/, "")};\n\\echo ${END} :ERROR :'LAST_ERROR_MESSAGE'\n`);
    });
  }
  close() {
    this.proc.stdin.end();
  }
}

export async function openPsqlDb(url: string): Promise<Db> {
  const idle: Conn[] = [];
  const all: Conn[] = [];
  const take = () => {
    const c = idle.pop() ?? (all.push(new Conn(url)), all[all.length - 1]);
    return c;
  };
  const give = (c: Conn) => idle.push(c);

  const ops = (getConn: () => Conn, release: (c: Conn) => void): Omit<Db, "tx" | "close" | "kind"> => {
    const all = async <T>(sql: string, params: Param[] = []): Promise<T[]> => {
      const c = getConn();
      try {
        const out = await c.exec(`WITH q AS (${inline(sql, params)}) SELECT coalesce(jsonb_agg(q), '[]'::jsonb)::text FROM q`);
        return (JSON.parse(out) as Record<string, unknown>[]).map((row) => {
          for (const [k, v] of Object.entries(row)) if (k === "data" && typeof v === "string" && v.startsWith("\\x")) row[k] = Buffer.from(v.slice(2), "hex");
          return row;
        }) as T[];
      } finally {
        release(c);
      }
    };
    const run = async (sql: string, params: Param[] = []): Promise<number> => {
      const c = getConn();
      try {
        const text = inline(sql, params);
        if (/^\s*(UPDATE|DELETE|INSERT)\b/i.test(text)) return Number(await c.exec(`WITH x AS (${text} RETURNING 1) SELECT count(*) FROM x`));
        await c.exec(text);
        return 0;
      } finally {
        release(c);
      }
    };
    return { all, run, get: async <T>(sql: string, params: Param[] = []) => (await all<T>(sql, params))[0] as T | undefined };
  };

  const db: Db = {
    kind: "postgres",
    ...ops(take, give),
    async tx(fn) {
      const c = take();
      const inner: Db = {
        kind: "postgres",
        ...ops(() => c, () => {}),
        tx: () => Promise.reject(new Error("Nested transactions aren't supported.")),
        close: async () => {},
      };
      try {
        await c.exec("BEGIN");
        const out = await fn(inner);
        await c.exec("COMMIT");
        give(c);
        return out;
      } catch (err) {
        await c.exec("ROLLBACK").catch(() => {});
        give(c);
        throw err;
      }
    },
    async close() {
      for (const c of all) c.close();
    },
  };
  return db;
}

/** Empty every ClipVault table (between tests). */
export async function resetPsql(db: Db) {
  await db.run("TRUNCATE blobs, clips, key_handoffs, pair_codes, devices, vaults").catch(() => {});
}
