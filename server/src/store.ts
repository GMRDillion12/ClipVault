/**
 * ClipVault sync store — all database logic lives here, with no HTTP in it,
 * so it can be tested on its own (see test/*.test.ts).
 *
 * End-to-end encryption: the server NEVER sees clip text or encryption keys. Devices encrypt each clip into an
 * opaque `payload` before uploading. The server keeps only what it needs to sync: id, which device wrote it,
 * timestamps, the deleted flag, and which key version ("epoch") the payload was sealed with.
 *
 * Keys and devices:
 *  - The vault key is made on the first device and handed to new devices by existing ones, wrapped for the
 *    new device's public key (the server only relays those bytes).
 *  - Key ROTATION: when a device is removed (or on demand) a device makes a new vault key, wraps it for every
 *    remaining device, and the vault moves to the next epoch. Payloads from older epochs are then refused.
 *  - RECOVERY: the vault stores a verifier (a hash of a secret derived from the key). Someone who holds the
 *    recovery phrase can prove it and register a fresh device without any other device being online.
 *  - ATTESTATIONS: each device's public key carries a MAC made with the vault key, so devices can tell the server
 *    didn't slip in a key of its own (the server can't make that MAC).
 *
 * Sync model:
 *  - Every clip has a client-generated id, so devices can create clips offline.
 *  - Last-writer-wins per clip, using `updatedAt` (ties broken by deviceId).
 *  - Deleting keeps a "tombstone" so the delete reaches offline devices.
 *  - The server gives every change a per-vault, always-increasing `seq`; devices ask for changes after the last seq they saw.
 */
import { openPostgres, openSqlite, type Db, type SqliteDb } from "./db.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";

export const SCHEMA_VERSION = 5;

export const LIMITS = {
  payloadBytes: 400 * 1024, // a 256 KB clip grows by ~1/3 after encryption + base64
  batch: 500, // max clips accepted in one sync request
  page: 500, // max clips returned in one sync response
  deviceName: 60,
  pairCodeTtlMs: 5 * 60 * 1000,
  pendingWindowMs: 15 * 60 * 1000, // how long a new device can wait for approval
  maxDevicesPerVault: 20,
  blobBytes: 15 * 1024 * 1024, // one encrypted file (images and files are sealed on the device first)
  vaultBlobBytes: Number(process.env.VAULT_FILE_MB ?? 1024) * 1024 * 1024, // all files in one vault (env VAULT_FILE_MB; use ~100 on a small hosted database)
  orphanBlobMs: 24 * 60 * 60 * 1000, // an uploaded file that no clip claims within a day is removed
};

/** What travels over the wire. `payload` is encrypted by the device; the server can't read it. */
export interface ClipDTO {
  id: string;
  payload: string; // "v2.<epoch>.<base64url>" for live clips, "" for deleted ones
  deviceId: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** Id of the encrypted file attached to this clip, if any. The server stores the bytes but can't read them. */
  blobId: string | null;
}

export interface DeviceInfo {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number | null;
  publicKey: string;
  /** MAC over this device's id + public key, made with the vault key (null until attested). */
  attestation: string | null;
}

export interface Credentials {
  vaultId: string;
  deviceId: string;
  token: string; // shown once; only its hash is stored
  epoch: number;
}

/** A device that joined with a pair code and is waiting for an existing device to send it the vault key. */
export interface PendingDevice {
  id: string;
  name: string;
  publicKey: string;
}

export interface Handoff {
  epoch: number;
  fromDeviceId: string;
  ephemeralPublicKey: string;
  wrapped: string;
}

export interface RotationEntry {
  deviceId: string;
  attestation: string;
  /** Required for every remaining device except the one doing the rotation (it already has the new key). */
  ephemeralPublicKey?: string;
  wrapped?: string;
}

export class ApiError extends Error {
  status: number;
  /** Extra fields sent to the client next to `error`, e.g. { code: "key_changed", epoch: 3 }. */
  extra: Record<string, unknown>;
  constructor(status: number, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

const SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS vaults (
  id                TEXT PRIMARY KEY,
  seq               INTEGER NOT NULL DEFAULT 0,
  epoch             INTEGER NOT NULL DEFAULT 1,
  recovery_verifier TEXT NOT NULL,
  created_at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS vaults_by_verifier ON vaults (recovery_verifier);
CREATE TABLE IF NOT EXISTS devices (
  id          TEXT PRIMARY KEY,
  vault_id    TEXT NOT NULL REFERENCES vaults(id),
  name        TEXT NOT NULL,
  token_hash  TEXT NOT NULL UNIQUE,
  public_key  TEXT NOT NULL,
  attestation TEXT,
  created_at  INTEGER NOT NULL,
  approved_at INTEGER,           -- NULL while waiting for the vault key
  last_seen   INTEGER,
  revoked_at  INTEGER
);
CREATE TABLE IF NOT EXISTS pair_codes (
  code       TEXT PRIMARY KEY,
  vault_id   TEXT NOT NULL REFERENCES vaults(id),
  created_by TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);
CREATE TABLE IF NOT EXISTS key_handoffs (
  device_id   TEXT NOT NULL REFERENCES devices(id),
  epoch       INTEGER NOT NULL,
  vault_id    TEXT NOT NULL REFERENCES vaults(id),
  from_device TEXT NOT NULL,
  eph_pub     TEXT NOT NULL,
  wrapped     TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY (device_id, epoch)
);
CREATE TABLE IF NOT EXISTS clips (
  vault_id   TEXT NOT NULL REFERENCES vaults(id),
  id         TEXT NOT NULL,
  payload    TEXT NOT NULL,
  device_id  TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  deleted_at INTEGER,
  seq        INTEGER NOT NULL,
  blob_id    TEXT,
  PRIMARY KEY (vault_id, id)
);
CREATE INDEX IF NOT EXISTS clips_by_seq ON clips (vault_id, seq);
CREATE TABLE IF NOT EXISTS blobs (
  vault_id   TEXT NOT NULL REFERENCES vaults(id),
  id         TEXT NOT NULL,
  size       INTEGER NOT NULL,
  data       BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (vault_id, id)
);
`;

// PostgreSQL version of the same tables. Timestamps are milliseconds, so BIGINT. Row-level security is switched on
// with no policies, so Supabase's public REST API (the "anon" key) can't read or write anything; only the server,
// which connects with the database password, can.
const PG_SCHEMA: string[] = [
  `CREATE TABLE IF NOT EXISTS vaults (
    id TEXT PRIMARY KEY, seq BIGINT NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 1,
    recovery_verifier TEXT NOT NULL, created_at BIGINT NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS vaults_by_verifier ON vaults (recovery_verifier)`,
  `CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id), name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE, public_key TEXT NOT NULL, attestation TEXT,
    created_at BIGINT NOT NULL, approved_at BIGINT, last_seen BIGINT, revoked_at BIGINT)`,
  `CREATE INDEX IF NOT EXISTS devices_by_vault ON devices (vault_id)`,
  `CREATE TABLE IF NOT EXISTS pair_codes (
    code TEXT PRIMARY KEY, vault_id TEXT NOT NULL REFERENCES vaults(id), created_by TEXT NOT NULL,
    expires_at BIGINT NOT NULL, used_at BIGINT)`,
  `CREATE TABLE IF NOT EXISTS key_handoffs (
    device_id TEXT NOT NULL REFERENCES devices(id), epoch INTEGER NOT NULL, vault_id TEXT NOT NULL REFERENCES vaults(id),
    from_device TEXT NOT NULL, eph_pub TEXT NOT NULL, wrapped TEXT NOT NULL, created_at BIGINT NOT NULL,
    PRIMARY KEY (device_id, epoch))`,
  `CREATE TABLE IF NOT EXISTS clips (
    vault_id TEXT NOT NULL REFERENCES vaults(id), id TEXT NOT NULL, payload TEXT NOT NULL, device_id TEXT NOT NULL,
    created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, deleted_at BIGINT, seq BIGINT NOT NULL, blob_id TEXT,
    PRIMARY KEY (vault_id, id))`,
  `CREATE INDEX IF NOT EXISTS clips_by_seq ON clips (vault_id, seq)`,
  `CREATE TABLE IF NOT EXISTS blobs (
    vault_id TEXT NOT NULL REFERENCES vaults(id), id TEXT NOT NULL, size BIGINT NOT NULL, data BYTEA NOT NULL,
    created_at BIGINT NOT NULL, PRIMARY KEY (vault_id, id))`,
  ...["vaults", "devices", "pair_codes", "key_handoffs", "clips", "blobs", "clipvault_meta"].map((t) => `ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`),
  // Belt and braces on Supabase: the public API roles get no table access at all (skipped on plain Postgres).
  `DO $$ BEGIN
     IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
       REVOKE ALL ON vaults, devices, pair_codes, key_handoffs, clips, blobs, clipvault_meta FROM anon, authenticated;
     END IF;
   END $$`,
];

// No 0/O/1/I so codes are easy to read out and type on a phone.
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const sha256Hex = (s: string) => createHash("sha256").update(s).digest("hex");

function makeCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  return out;
}

export function normalizeCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// ---------- format checks (the server can't read these values, but it can check their shape) ----------

const SEALED = /^v2\.(\d{1,9})\.[A-Za-z0-9_-]+$/; // "v2.<epoch>.<base64url>"
const isPublicKey = (s: unknown): s is string => typeof s === "string" && s.length >= 80 && s.length <= 100 && /^[A-Za-z0-9_-]+$/.test(s);
const isAttestation = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{20,64}$/.test(s);
const isVerifier = (s: unknown): s is string => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
const sealedEpoch = (s: unknown, maxLen = 1024): number | null => {
  if (typeof s !== "string" || s.length > maxLen) return null;
  const m = SEALED.exec(s);
  return m ? Number(m[1]) : null;
};

export class Store {
  readonly db: Db;
  /** Emits the vault id whenever that vault has news (new clips, a device waiting, a key change). */
  readonly changes = new EventEmitter();

  private constructor(db: Db) {
    this.db = db;
  }

  /**
   * Open the database. `target` is a SQLite file path (or ":memory:"), a `postgres://…` URL (e.g. Supabase),
   * or an already-open `Db`.
   */
  static async open(target: string | Db): Promise<Store> {
    if (typeof target !== "string") {
      const store = new Store(target);
      await store.migrate(":database:");
      return store;
    }
    const db = /^postgres(ql)?:\/\//i.test(target) ? await openPostgres(target) : openSqlite(target);
    const store = new Store(db);
    try {
      await store.migrate(target);
    } catch (err) {
      await db.close();
      throw err;
    }
    return store;
  }

  private async migrate(label: string) {
    const db = this.db;
    if (db.kind === "postgres") {
      // Several servers may start at once; a lock keeps the table creation from racing.
      await db.tx(async (t) => {
        await t.get("SELECT pg_advisory_xact_lock(7352001)");
        await t.run("CREATE TABLE IF NOT EXISTS clipvault_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
        const row = await t.get<{ value: string }>("SELECT value FROM clipvault_meta WHERE key = 'schema_version'");
        if (row && Number(row.value) !== SCHEMA_VERSION) {
          throw new Error(`This database has ClipVault schema ${row.value}, but this build needs ${SCHEMA_VERSION}.`);
        }
        for (const stmt of PG_SCHEMA) await t.run(stmt);
        await t.run("INSERT INTO clipvault_meta (key, value) VALUES ('schema_version', ?) ON CONFLICT (key) DO NOTHING", [String(SCHEMA_VERSION)]);
      });
      return;
    }
    const raw = (db as SqliteDb).raw;
    const existing = raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'clips'").get();
    const version = (raw.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (existing && version === 4) {
      // v4 -> v5 (images and files): a column and a table, nothing lost.
      raw.exec("ALTER TABLE clips ADD COLUMN blob_id TEXT");
    } else if (existing && version !== SCHEMA_VERSION) {
      throw new Error(
        `This database was made by an older ClipVault test build (schema ${version}, this build needs ${SCHEMA_VERSION}). ` +
          `Delete ${label} (and its -wal / -shm files) to start fresh, then set up your devices again.`,
      );
    }
    raw.exec(SQLITE_SCHEMA);
    raw.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }

  async close() {
    await this.db.close();
  }

  /** A consistent copy of the whole database in one file (SQLite only; with Postgres use your provider's backups). */
  async backupTo(file: string) {
    if (this.db.kind !== "sqlite") throw new Error("backupTo works with SQLite only. Postgres/Supabase has its own backups.");
    await (this.db as SqliteDb).backupTo(file);
  }

  /** Postgres: lock the vault row so two requests for one vault never interleave. (SQLite already runs one at a time.) */
  private lock = (d: Db) => (d.kind === "postgres" ? " FOR UPDATE" : "");

  private async epochOf(d: Db, vaultId: string, lock = false): Promise<number> {
    const row = await d.get<{ epoch: number }>(`SELECT epoch FROM vaults WHERE id = ?${lock ? this.lock(d) : ""}`, [vaultId]);
    if (!row) throw new ApiError(404, "Vault not found.");
    return row.epoch;
  }

  // ---------- vaults, devices, pairing ----------

  private async addDevice(d: Db, vaultId: string, name: string, publicKey: string, approved: boolean): Promise<{ deviceId: string; token: string }> {
    const deviceId = randomUUID();
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    await d.run("INSERT INTO devices (id, vault_id, name, token_hash, public_key, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
      deviceId, vaultId, cleanName(name), sha256Hex(token), publicKey, now, approved ? now : null,
    ]);
    return { deviceId, token };
  }

  private async activeDeviceCount(d: Db, vaultId: string): Promise<number> {
    return (await d.get<{ n: number }>("SELECT COUNT(*) AS n FROM devices WHERE vault_id = ? AND revoked_at IS NULL", [vaultId]))!.n;
  }

  /**
   * First device: creates a brand-new vault. It makes the vault key itself, so it never needs a handoff.
   * `recoveryVerifier` is a hash of a secret derived from the key; it lets the recovery phrase prove itself later.
   */
  async createVault(deviceName: string, publicKey: unknown, recoveryVerifier: unknown): Promise<Credentials> {
    if (!isPublicKey(publicKey)) throw new ApiError(400, "Missing or invalid device key.");
    if (!isVerifier(recoveryVerifier)) throw new ApiError(400, "Missing or invalid recovery verifier.");
    return this.db.tx(async (t) => {
      const vaultId = randomUUID();
      await t.run("INSERT INTO vaults (id, recovery_verifier, created_at) VALUES (?, ?, ?)", [vaultId, recoveryVerifier, Date.now()]);
      return { vaultId, ...(await this.addDevice(t, vaultId, deviceName, publicKey, true)), epoch: 1 };
    });
  }

  /** An already-signed-in device asks for a short code that a new device can use to join. */
  async startPairing(vaultId: string, deviceId: string): Promise<{ code: string; expiresAt: number }> {
    const expiresAt = Date.now() + LIMITS.pairCodeTtlMs;
    const code = makeCode();
    await this.db.run("DELETE FROM pair_codes WHERE vault_id = ? AND (used_at IS NOT NULL OR expires_at < ?)", [vaultId, Date.now()]);
    await this.db.run("INSERT INTO pair_codes (code, vault_id, created_by, expires_at) VALUES (?, ?, ?, ?)", [code, vaultId, deviceId, expiresAt]);
    return { code, expiresAt };
  }

  /**
   * A new device trades a valid code for its own login. Codes work once.
   * Until an existing device approves it (sending the vault key) it is "pending" and can't read or write clips.
   */
  async claimPairing(rawCode: string, deviceName: string, publicKey: unknown): Promise<Credentials> {
    if (!isPublicKey(publicKey)) throw new ApiError(400, "Missing or invalid device key.");
    const code = normalizeCode(rawCode);
    const creds = await this.db.tx(async (t) => {
      // Postgres: lock the code row so two devices can't both use it.
      const row = await t.get<{ vault_id: string; expires_at: number; used_at: number | null }>(
        `SELECT vault_id, expires_at, used_at FROM pair_codes WHERE code = ?${this.lock(t)}`,
        [code],
      );
      if (!row || row.used_at !== null || row.expires_at < Date.now()) {
        throw new ApiError(400, "That pair code is invalid or has expired.");
      }
      if ((await this.activeDeviceCount(t, row.vault_id)) >= LIMITS.maxDevicesPerVault) throw new ApiError(409, "This vault has reached its device limit.");
      await t.run("UPDATE pair_codes SET used_at = ? WHERE code = ?", [Date.now(), code]);
      return { vaultId: row.vault_id, ...(await this.addDevice(t, row.vault_id, deviceName, publicKey, false)), epoch: await this.epochOf(t, row.vault_id) };
    });
    this.changes.emit("change", creds.vaultId); // tells the approving device to look
    return creds;
  }

  /**
   * Recovery: someone holding the recovery phrase proves it by presenting the secret whose hash the vault stored,
   * and gets a fresh, already-approved device. No other device needs to be online.
   */
  async recover(authSecret: unknown, deviceName: string, publicKey: unknown): Promise<Credentials> {
    if (!isPublicKey(publicKey)) throw new ApiError(400, "Missing or invalid device key.");
    if (typeof authSecret !== "string" || authSecret.length < 20 || authSecret.length > 100) throw new ApiError(400, "Invalid recovery proof.");
    const creds = await this.db.tx(async (t) => {
      const vault = await t.get<{ id: string; epoch: number }>("SELECT id, epoch FROM vaults WHERE recovery_verifier = ?", [sha256Hex(authSecret)]);
      // Same message for "no such vault" and "out-of-date phrase": don't tell guessers anything.
      if (!vault) throw new ApiError(400, "That recovery phrase doesn't match any vault, or it's out of date. Use the newest phrase you saved.");
      if ((await this.activeDeviceCount(t, vault.id)) >= LIMITS.maxDevicesPerVault) throw new ApiError(409, "This vault has reached its device limit. Remove an old device first.");
      return { vaultId: vault.id, ...(await this.addDevice(t, vault.id, deviceName, publicKey, true)), epoch: vault.epoch };
    });
    this.changes.emit("change", creds.vaultId);
    return creds;
  }

  /** Turn a bearer token into a vault + device, or null if unknown or revoked. */
  async authenticate(token: string): Promise<{ vaultId: string; deviceId: string; pending: boolean } | null> {
    if (!token) return null;
    const row = await this.db.get<{ id: string; vault_id: string; approved_at: number | null }>(
      "SELECT id, vault_id, approved_at FROM devices WHERE token_hash = ? AND revoked_at IS NULL",
      [sha256Hex(token)],
    );
    if (!row) return null;
    await this.db.run("UPDATE devices SET last_seen = ? WHERE id = ?", [Date.now(), row.id]);
    return { vaultId: row.vault_id, deviceId: row.id, pending: row.approved_at === null };
  }

  /** Approved devices only (waiting ones are listed by listPending). */
  async listDevices(vaultId: string): Promise<DeviceInfo[]> {
    const rows = await this.db.all<{ id: string; name: string; created_at: number; last_seen: number | null; public_key: string; attestation: string | null }>(
      `SELECT id, name, created_at, last_seen, public_key, attestation FROM devices
       WHERE vault_id = ? AND revoked_at IS NULL AND approved_at IS NOT NULL ORDER BY created_at`,
      [vaultId],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastSeen: r.last_seen, publicKey: r.public_key, attestation: r.attestation }));
  }

  async revokeDevice(vaultId: string, deviceId: string): Promise<boolean> {
    const changed = await this.db.run("UPDATE devices SET revoked_at = ? WHERE id = ? AND vault_id = ? AND revoked_at IS NULL", [Date.now(), deviceId, vaultId]);
    return changed > 0;
  }

  /** Rename a device in this vault (any member device can). Only approved, non-removed devices. */
  async renameDevice(vaultId: string, deviceId: string, name: unknown): Promise<string> {
    if (typeof name !== "string" || !name.trim()) throw new ApiError(400, "Give the device a name.");
    const clean = cleanName(name);
    const changed = await this.db.run("UPDATE devices SET name = ? WHERE id = ? AND vault_id = ? AND revoked_at IS NULL AND approved_at IS NOT NULL", [clean, deviceId, vaultId]);
    if (changed === 0) throw new ApiError(404, "Device not found.");
    return clean;
  }

  /** A device stores the MAC that vouches for its own public key (made with the vault key). */
  async setOwnAttestation(vaultId: string, deviceId: string, attestation: unknown) {
    if (!isAttestation(attestation)) throw new ApiError(400, "Invalid attestation.");
    await this.db.run("UPDATE devices SET attestation = ? WHERE id = ? AND vault_id = ? AND revoked_at IS NULL", [attestation, deviceId, vaultId]);
  }

  /** Permanently deletes the vault and everything in it. */
  async deleteVault(vaultId: string) {
    await this.db.tx(async (t) => {
      for (const table of ["blobs", "clips", "key_handoffs", "pair_codes", "devices"]) await t.run(`DELETE FROM ${table} WHERE vault_id = ?`, [vaultId]);
      await t.run("DELETE FROM vaults WHERE id = ?", [vaultId]);
    });
    this.changes.emit("change", vaultId);
  }

  // ---------- key handoff & rotation ----------

  /** Devices in this vault that are waiting to be given the vault key. */
  async listPending(vaultId: string): Promise<PendingDevice[]> {
    const rows = await this.db.all<{ id: string; name: string; public_key: string }>(
      `SELECT id, name, public_key FROM devices
       WHERE vault_id = ? AND revoked_at IS NULL AND approved_at IS NULL AND created_at > ? ORDER BY created_at`,
      [vaultId, Date.now() - LIMITS.pendingWindowMs],
    );
    return rows.map((r) => ({ id: r.id, name: r.name, publicKey: r.public_key }));
  }

  /**
   * A trusted device approves a waiting device: it sends the vault key wrapped for that device (the server can't
   * open it) plus an attestation for the new device's public key. The new device becomes a full member.
   */
  async putHandoff(vaultId: string, fromDeviceId: string, targetDeviceId: string, epoch: unknown, ephemeralPublicKey: unknown, wrapped: unknown, attestation: unknown) {
    if (!isPublicKey(ephemeralPublicKey) || sealedEpoch(wrapped) === null || !isAttestation(attestation)) throw new ApiError(400, "Invalid key handoff.");
    await this.db.tx(async (t) => {
      const current = await this.epochOf(t, vaultId, true);
      if (epoch !== current || sealedEpoch(wrapped) !== current) throw new ApiError(409, "The vault key changed. Try approving again.", { code: "key_changed", epoch: current });
      const target = await t.get<{ approved_at: number | null }>("SELECT approved_at FROM devices WHERE id = ? AND vault_id = ? AND revoked_at IS NULL", [targetDeviceId, vaultId]);
      if (!target || target.approved_at !== null) throw new ApiError(404, "That device isn't waiting for a key.");
      await t.run("INSERT INTO key_handoffs (device_id, epoch, vault_id, from_device, eph_pub, wrapped, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
        targetDeviceId, current, vaultId, fromDeviceId, ephemeralPublicKey, wrapped as string, Date.now(),
      ]);
      await t.run("UPDATE devices SET approved_at = ?, attestation = ? WHERE id = ?", [Date.now(), attestation, targetDeviceId]);
    });
    this.changes.emit("change", vaultId); // wakes the waiting device
  }

  /** The newest key handed to this device (or a specific epoch). */
  async getHandoff(deviceId: string, epoch?: number): Promise<Handoff | null> {
    const row =
      epoch === undefined
        ? await this.db.get<HandoffRow>("SELECT epoch, from_device, eph_pub, wrapped FROM key_handoffs WHERE device_id = ? ORDER BY epoch DESC LIMIT 1", [deviceId])
        : await this.db.get<HandoffRow>("SELECT epoch, from_device, eph_pub, wrapped FROM key_handoffs WHERE device_id = ? AND epoch = ?", [deviceId, epoch]);
    return row ? { epoch: row.epoch, fromDeviceId: row.from_device, ephemeralPublicKey: row.eph_pub, wrapped: row.wrapped } : null;
  }

  async currentEpoch(vaultId: string): Promise<number> {
    return this.epochOf(this.db, vaultId);
  }

  /**
   * Key rotation, in one atomic step: remove the listed devices, move the vault to the next epoch, store the new
   * key wrapped for every remaining device, and replace the recovery verifier (so the OLD phrase stops working).
   * The rotating device already has the new key, so its entry carries only a fresh attestation.
   */
  async rotate(vaultId: string, byDeviceId: string, input: { fromEpoch: unknown; revokeDeviceIds: unknown; recoveryVerifier: unknown; entries: unknown }): Promise<{ epoch: number }> {
    const { fromEpoch, revokeDeviceIds, recoveryVerifier, entries } = input;
    if (!isVerifier(recoveryVerifier)) throw new ApiError(400, "Missing or invalid recovery verifier.");
    if (!Array.isArray(revokeDeviceIds) || !revokeDeviceIds.every((x) => typeof x === "string")) throw new ApiError(400, "`revokeDeviceIds` must be a list of ids.");
    if (!Array.isArray(entries)) throw new ApiError(400, "`entries` must be a list.");
    if (revokeDeviceIds.includes(byDeviceId)) throw new ApiError(400, "A device can't remove itself while rotating the key.");

    const result = await this.db.tx(async (t) => {
      const current = await this.epochOf(t, vaultId, true);
      if (fromEpoch !== current) throw new ApiError(409, "The vault key changed while you were rotating. Try again.", { code: "key_changed", epoch: current });
      const next = current + 1;

      for (const id of revokeDeviceIds as string[]) {
        const changed = await t.run("UPDATE devices SET revoked_at = ? WHERE id = ? AND vault_id = ? AND revoked_at IS NULL", [Date.now(), id, vaultId]);
        if (changed === 0) throw new ApiError(404, "One of the devices to remove wasn't found.");
      }

      const remaining = (await t.all<{ id: string }>("SELECT id FROM devices WHERE vault_id = ? AND revoked_at IS NULL AND approved_at IS NOT NULL", [vaultId])).map((r) => r.id);
      const given = new Map<string, RotationEntry>();
      for (const raw of entries as RotationEntry[]) {
        if (!raw || typeof raw.deviceId !== "string" || given.has(raw.deviceId)) throw new ApiError(400, "Invalid rotation entries.");
        if (!isAttestation(raw.attestation)) throw new ApiError(400, "Invalid attestation.");
        given.set(raw.deviceId, raw);
      }
      if (given.size !== remaining.length || !remaining.every((id) => given.has(id))) {
        throw new ApiError(409, "The list of devices changed. Try again.", { code: "devices_changed" });
      }

      for (const id of remaining) {
        const e = given.get(id)!;
        await t.run("UPDATE devices SET attestation = ? WHERE id = ?", [e.attestation, id]);
        if (id === byDeviceId) continue;
        if (!isPublicKey(e.ephemeralPublicKey) || sealedEpoch(e.wrapped) !== next) throw new ApiError(400, "Missing or invalid wrapped key for a device.");
        await t.run("INSERT INTO key_handoffs (device_id, epoch, vault_id, from_device, eph_pub, wrapped, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
          id, next, vaultId, byDeviceId, e.ephemeralPublicKey, e.wrapped as string, Date.now(),
        ]);
      }
      await t.run("UPDATE vaults SET epoch = ?, recovery_verifier = ? WHERE id = ?", [next, recoveryVerifier, vaultId]);
      return { epoch: next };
    });
    this.changes.emit("change", vaultId);
    return result;
  }

  // ---------- clip sync ----------

  /**
   * One round trip: apply the clips the device sends, then return everything
   * that changed after `since`. `hasMore` means "call again with the new cursor".
   * `epoch` is the vault's current key version; a device behind it must fetch the new key.
   */
  async sync(vaultId: string, deviceId: string, since: number, incoming: unknown): Promise<{ cursor: number; clips: ClipDTO[]; hasMore: boolean; epoch: number }> {
    // A device can only write as itself, whatever it claims in the payload.
    const clips = validateIncoming(incoming).map((c) => ({ ...c, deviceId }));
    if (!Number.isInteger(since) || since < 0) throw new ApiError(400, "`since` must be a non-negative integer.");

    const { changed, epoch } = await this.db.tx(async (t) => {
      const epoch = await this.epochOf(t, vaultId, true);
      // Clips sealed with an old key are refused; the device must first fetch the new key, then re-send.
      for (const c of clips) {
        if (c.deletedAt === null && sealedEpoch(c.payload, LIMITS.payloadBytes) !== epoch) {
          throw new ApiError(409, "The vault key changed. Fetch the new key and try again.", { code: "key_changed", epoch });
        }
      }
      let any = false;
      for (const c of clips) if (await this.applyClip(t, vaultId, c)) any = true;
      return { changed: any, epoch };
    });
    if (changed) this.changes.emit("change", vaultId);

    const rows = await this.db.all<ClipRow>("SELECT * FROM clips WHERE vault_id = ? AND seq > ? ORDER BY seq LIMIT ?", [vaultId, since, LIMITS.page]);
    const cursor = rows.length ? rows[rows.length - 1].seq : since;
    return { cursor, clips: rows.map(toDTO), hasMore: rows.length === LIMITS.page, epoch };
  }

  /** Last-writer-wins. Returns true if the stored clip changed. */
  private async applyClip(t: Db, vaultId: string, incoming: ClipDTO): Promise<boolean> {
    let c = incoming;
    const existing = await t.get<{ updated_at: number; device_id: string; payload: string; blob_id: string | null }>(
      "SELECT updated_at, device_id, payload, blob_id FROM clips WHERE vault_id = ? AND id = ?",
      [vaultId, c.id],
    );

    if (existing) {
      // The same version of a clip, sealed again under a NEWER key (after a key change), replaces the old copy.
      // Otherwise a recovered device that only has the newest key could never read the history.
      const resealed =
        c.updatedAt === existing.updated_at && c.deletedAt === null && existing.payload !== "" &&
        (sealedEpoch(c.payload, LIMITS.payloadBytes) ?? 0) > (sealedEpoch(existing.payload, LIMITS.payloadBytes) ?? 0);
      const newer = c.updatedAt > existing.updated_at || (c.updatedAt === existing.updated_at && c.deviceId > existing.device_id);
      if (!newer && !resealed) return false;
      if (resealed) c = { ...c, deviceId: existing.device_id }; // keep the original author
    }

    const blobId = c.blobId ?? existing?.blob_id ?? null; // a delete may omit it; keep what we knew
    if (c.deletedAt === null && c.blobId) {
      const have = await t.get("SELECT 1 AS x FROM blobs WHERE vault_id = ? AND id = ?", [vaultId, c.blobId]);
      if (!have) throw new ApiError(400, "That clip's file hasn't been uploaded yet.");
    }
    const seq = (await t.get<{ seq: number }>("UPDATE vaults SET seq = seq + 1 WHERE id = ? RETURNING seq", [vaultId]))!.seq;
    await t.run(
      `INSERT INTO clips (vault_id, id, payload, device_id, created_at, updated_at, deleted_at, seq, blob_id)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (vault_id, id) DO UPDATE SET
         payload = excluded.payload, device_id = excluded.device_id,
         updated_at = excluded.updated_at, deleted_at = excluded.deleted_at, seq = excluded.seq, blob_id = excluded.blob_id`,
      [vaultId, c.id, c.deletedAt !== null ? "" : c.payload, c.deviceId, c.createdAt, c.updatedAt, c.deletedAt, seq, blobId],
    );
    // A deleted clip's file is no longer needed by anyone.
    if (c.deletedAt !== null && blobId) await t.run("DELETE FROM blobs WHERE vault_id = ? AND id = ?", [vaultId, blobId]);
    return true;
  }

  // ---------- files (encrypted blobs) ----------

  /** Store an encrypted file. Idempotent: uploading the same id again is a no-op. */
  async putBlob(vaultId: string, id: unknown, data: unknown) {
    if (!isBlobId(id)) throw new ApiError(400, "Invalid file id.");
    if (!(data instanceof Uint8Array) || data.length < 12 + 16 + 4) throw new ApiError(400, "Expected the encrypted file bytes.");
    if (data.length > LIMITS.blobBytes) throw new ApiError(413, `Files can be at most ${Math.floor(LIMITS.blobBytes / 1024 / 1024)} MB.`);
    await this.db.tx(async (t) => {
      await this.epochOf(t, vaultId, true); // serialises uploads per vault so the storage limit can't be raced
      if (await t.get("SELECT 1 AS x FROM blobs WHERE vault_id = ? AND id = ?", [vaultId, id])) return;
      const used = (await t.get<{ n: number }>("SELECT CAST(COALESCE(SUM(size), 0) AS BIGINT) AS n FROM blobs WHERE vault_id = ?", [vaultId]))!.n;
      if (used + data.length > LIMITS.vaultBlobBytes) throw new ApiError(413, "This vault's file storage is full. Delete some file clips.");
      await t.run("INSERT INTO blobs (vault_id, id, size, data, created_at) VALUES (?, ?, ?, ?, ?)", [vaultId, id, data.length, data, Date.now()]);
    });
  }

  async getBlob(vaultId: string, id: unknown): Promise<Uint8Array> {
    if (!isBlobId(id)) throw new ApiError(400, "Invalid file id.");
    const row = await this.db.get<{ data: Uint8Array }>("SELECT data FROM blobs WHERE vault_id = ? AND id = ?", [vaultId, id]);
    if (!row) throw new ApiError(404, "File not found. It may have been deleted.");
    return row.data;
  }

  /** Files that were uploaded but never attached to a clip (a device died mid-upload). */
  async purgeOrphanBlobs(olderThanMs = LIMITS.orphanBlobMs): Promise<number> {
    return this.db.run(
      `DELETE FROM blobs WHERE created_at < ? AND NOT EXISTS (
         SELECT 1 FROM clips WHERE clips.vault_id = blobs.vault_id AND clips.blob_id = blobs.id AND clips.deleted_at IS NULL)`,
      [Date.now() - olderThanMs],
    );
  }

  async storageUsed(vaultId: string): Promise<number> {
    return (await this.db.get<{ n: number }>("SELECT CAST(COALESCE(SUM(size), 0) AS BIGINT) AS n FROM blobs WHERE vault_id = ?", [vaultId]))!.n;
  }

  /** Optional housekeeping: remove tombstones older than `olderThanMs`. Returns how many were removed. */
  async purgeTombstones(olderThanMs: number): Promise<number> {
    return this.db.run("DELETE FROM clips WHERE deleted_at IS NOT NULL AND deleted_at < ?", [Date.now() - olderThanMs]);
  }
}

// ---------- helpers ----------

interface HandoffRow {
  epoch: number;
  from_device: string;
  eph_pub: string;
  wrapped: string;
}

interface ClipRow {
  id: string;
  payload: string;
  device_id: string;
  created_at: number;
  updated_at: number;
  deleted_at: number | null;
  seq: number;
  blob_id: string | null;
}

function toDTO(r: ClipRow): ClipDTO {
  return { id: r.id, payload: r.payload, deviceId: r.device_id, createdAt: r.created_at, updatedAt: r.updated_at, deletedAt: r.deleted_at, blobId: r.blob_id };
}

function cleanName(name: unknown): string {
  const s = typeof name === "string" ? name.trim().slice(0, LIMITS.deviceName) : "";
  return s || "Unnamed device";
}

export function cleanDeviceName(name: unknown): string {
  return cleanName(name);
}

function validateIncoming(input: unknown): ClipDTO[] {
  if (!Array.isArray(input)) throw new ApiError(400, "`clips` must be an array.");
  if (input.length > LIMITS.batch) throw new ApiError(413, `Send at most ${LIMITS.batch} clips per request.`);
  return input.map((raw, i) => {
    const c = raw as Partial<ClipDTO> | null;
    const bad = (why: string) => new ApiError(400, `clips[${i}]: ${why}`);
    if (!c || typeof c !== "object") throw bad("must be an object");
    if (typeof c.id !== "string" || c.id.length < 8 || c.id.length > 64) throw bad("invalid id");
    if (typeof c.payload !== "string") throw bad("payload must be a string");
    if (c.payload.length > LIMITS.payloadBytes) throw bad("payload is too large");
    if (!isTime(c.createdAt) || !isTime(c.updatedAt)) throw bad("invalid timestamps");
    if (c.deletedAt !== null && !isTime(c.deletedAt)) throw bad("invalid deletedAt");
    if (c.blobId != null && !isBlobId(c.blobId)) throw bad("invalid blobId");
    // Safety net: refuse anything that isn't an encrypted payload, so plaintext can never be stored by mistake.
    if (c.deletedAt === null && sealedEpoch(c.payload, LIMITS.payloadBytes) === null) throw bad("payload must be encrypted");
    return { ...(c as ClipDTO), blobId: c.blobId ?? null };
  });
}

const isBlobId = (s: unknown): s is string => typeof s === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(s);
const isTime = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
