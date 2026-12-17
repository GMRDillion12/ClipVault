import { after } from "node:test";
import { Store } from "../src/store.ts";
import { openPsqlDb, resetPsql } from "./psql-db.ts";

/** Run the suite against Postgres by setting TEST_DATABASE_URL (see README). Default: in-memory SQLite. */
export const PG_URL = process.env.TEST_DATABASE_URL ?? "";
export const IS_PG = !!PG_URL;
/** For tests that only make sense for SQLite (file backups, schema migrations from older SQLite files). */
export const sqliteOnly = { skip: IS_PG ? "SQLite-only test" : false } as const;

const opened: Store[] = [];
// Close every store at the end of the file so no database connection keeps the test process alive.
after(async () => { for (const s of opened) await s.close().catch(() => {}); });

export async function openStore(): Promise<Store> {
  if (!IS_PG) return Store.open(":memory:");
  const db = await openPsqlDb(PG_URL);
  const store = await Store.open(db);
  await resetPsql(db);
  opened.push(store);
  return store;
}
