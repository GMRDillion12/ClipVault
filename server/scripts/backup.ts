/**
 * Makes a safe copy of the ClipVault database while the server is running.
 *   npm run backup                      -> ./backups/clipvault-YYYY-MM-DD-HHMM.db
 *   npm run backup -- /some/where.db    -> that file
 * The copy holds only encrypted clips, but it still contains device login hashes, so store it privately.
 */
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { Store } from "../src/store.ts";

const dbPath = process.env.DB_PATH ?? "./data/clipvault.db";
const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, (c) => (c === "T" ? "-" : c === "-" ? "-" : ""));
const out = resolve(process.argv[2] ?? `./backups/clipvault-${stamp}.db`);
mkdirSync(dirname(out), { recursive: true });

if (process.env.DATABASE_URL) {
  console.error("DATABASE_URL is set: Postgres/Supabase has its own backups (Supabase dashboard > Database > Backups, or pg_dump). This script is for SQLite.");
  process.exit(1);
}
const store = await Store.open(dbPath);
await store.backupTo(out);
await store.close();
console.log(`Backup written to ${out}`);
