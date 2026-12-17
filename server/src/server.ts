/**
 * ClipVault sync server — a thin HTTP layer over store.ts.
 * All the real logic (pairing, auth, conflict handling) is in store.ts and is unit tested.
 */
import Fastify, { type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { ApiError, LIMITS, Store, cleanDeviceName } from "./store.ts";
import { securityHeaders } from "./headers.ts";

// ---------- config (environment variables, see .env.example) ----------
const PORT = Number(process.env.PORT ?? 8787);
const HOST = process.env.HOST ?? "0.0.0.0";
// DATABASE_URL (a postgres:// URL, e.g. Supabase) wins over DB_PATH (a local SQLite file).
const DATABASE_URL = process.env.DATABASE_URL ?? "";
const DB_PATH = process.env.DB_PATH ?? "./data/clipvault.db";
const SETUP_KEY = process.env.SETUP_KEY ?? ""; // if set, required to create a new vault
const CORS_ORIGIN = process.env.CORS_ORIGIN ?? ""; // comma-separated origins, or "*"
const STATIC_DIR = process.env.STATIC_DIR ?? ""; // optional: serve the built web app from here
const TRUST_PROXY = process.env.TRUST_PROXY === "true"; // true when behind nginx/Caddy/Cloudflare

if (!DATABASE_URL && DB_PATH !== ":memory:") mkdirSync(dirname(resolve(DB_PATH)), { recursive: true });
const store = await Store.open(DATABASE_URL || DB_PATH);

const app = Fastify({ logger: true, trustProxy: TRUST_PROXY, bodyLimit: 5 * 1024 * 1024 });

// Security headers on every response (the live event stream sets its own, see /api/events).
app.addHook("onSend", async (req, reply) => {
  const headers = securityHeaders({ secure: req.protocol === "https", servesApp: !!STATIC_DIR && !req.url.startsWith("/api/") });
  for (const [k, v] of Object.entries(headers)) reply.header(k, v);
});

// ---------- tiny in-memory rate limiter (per IP) ----------
const hits = new Map<string, number[]>();
function rateLimit(key: string, max: number, windowMs: number) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (recent.length >= max) throw new ApiError(429, "Too many attempts. Please wait a moment.");
  recent.push(now);
  hits.set(key, recent);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of hits) if (v.every((t) => now - t > 10 * 60_000)) hits.delete(k);
}, 60_000).unref();

// ---------- auth ----------
function bearer(req: FastifyRequest): string {
  const h = req.headers.authorization ?? "";
  return h.startsWith("Bearer ") ? h.slice(7).trim() : "";
}

/**
 * Checks the bearer token. A device that joined with a pair code is "pending" until an existing device
 * has sent it the vault key; pending devices may only wait for that key, never read or write clips.
 */
async function requireAuth(req: FastifyRequest, opts: { allowPending?: boolean } = {}) {
  const auth = await store.authenticate(bearer(req));
  if (!auth) {
    rateLimit(`badauth:${req.ip}`, 30, 60_000); // slow down token guessing
    throw new ApiError(401, "Not signed in, or this device was removed.");
  }
  if (auth.pending && !opts.allowPending) throw new ApiError(403, "This device is waiting to be approved by another device.");
  return auth;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

// ---------- plugins ----------
// The web app is normally served by this same server (one origin, no CORS needed). Set CORS_ORIGIN only if you host
// the web app somewhere else.
if (CORS_ORIGIN) {
  await app.register(cors, {
    origin: CORS_ORIGIN === "*" ? true : CORS_ORIGIN.split(",").map((s) => s.trim()).filter(Boolean),
    methods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Setup-Key"],
  });
}

app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
  if (err instanceof ApiError) return reply.code(err.status).send({ ...err.extra, error: err.message });
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.message });
  req.log.error(err);
  return reply.code(500).send({ error: "Something went wrong on the server." });
});

// ---------- routes ----------
app.get("/api/health", async () => ({ ok: true }));

// First device creates a vault.
app.post("/api/vaults", async (req) => {
  rateLimit(`vault:${req.ip}`, 5, 60_000);
  if (SETUP_KEY && !safeEqual(String(req.headers["x-setup-key"] ?? ""), SETUP_KEY)) {
    throw new ApiError(403, "Wrong setup key.");
  }
  const body = asObject(req.body);
  return await store.createVault(cleanDeviceName(body.deviceName), body.publicKey, body.recoveryVerifier);
});

// Recovery: a new device proves it holds the recovery phrase (without sending the key) and joins the vault.
app.post("/api/recover", async (req) => {
  rateLimit(`recover:${req.ip}`, 5, 60_000);
  const body = asObject(req.body);
  return await store.recover(body.authSecret, cleanDeviceName(body.deviceName), body.publicKey);
});

// Replace the vault key: remove devices, hand a new wrapped key to everyone left, invalidate the old phrase.
app.post("/api/vault/rotate", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  const body = asObject(req.body);
  return await store.rotate(vaultId, deviceId, { fromEpoch: body.fromEpoch, revokeDeviceIds: body.revokeDeviceIds ?? [], recoveryVerifier: body.recoveryVerifier, entries: body.entries });
});

// Delete the vault and every clip in it, for good.
app.delete("/api/vault", async (req) => {
  const { vaultId } = await requireAuth(req);
  await store.deleteVault(vaultId);
  return { ok: true };
});

// A signed-in device asks for a short code to add another device.
app.post("/api/pair/start", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  return await store.startPairing(vaultId, deviceId);
});

// A new device trades that code for its own credentials.
app.post("/api/pair/claim", async (req) => {
  rateLimit(`claim:${req.ip}`, 10, 60_000);
  const body = asObject(req.body);
  if (typeof body.code !== "string") throw new ApiError(400, "Enter the pair code.");
  return await store.claimPairing(body.code, cleanDeviceName(body.deviceName), body.publicKey);
});

// Devices waiting to receive the vault key (shown to the approving device).
app.get("/api/pair/pending", async (req) => {
  const { vaultId } = await requireAuth(req);
  return { pending: await store.listPending(vaultId) };
});

// An existing device sends the (wrapped) vault key to a waiting device. The server can't read it.
app.post("/api/pair/handoff", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  const body = asObject(req.body);
  await store.putHandoff(vaultId, deviceId, String(body.targetDeviceId ?? ""), body.epoch, body.ephemeralPublicKey, body.wrapped, body.attestation);
  return { ok: true };
});

// A waiting device polls for its key.
app.get<{ Querystring: { epoch?: string } }>("/api/pair/handoff", async (req) => {
  const { deviceId } = await requireAuth(req, { allowPending: true });
  const wanted = req.query.epoch === undefined ? undefined : Number(req.query.epoch);
  if (wanted !== undefined && !Number.isInteger(wanted)) throw new ApiError(400, "Invalid epoch.");
  const handoff = await store.getHandoff(deviceId, wanted);
  return handoff ? { ready: true, ...handoff } : { ready: false };
});

app.get("/api/devices", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  return { devices: await store.listDevices(vaultId), currentDeviceId: deviceId };
});

// A device vouches for its own public key (the proof is made with the vault key, so the server can't fake it).
app.put("/api/devices/self/attestation", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  await store.setOwnAttestation(vaultId, deviceId, asObject(req.body).attestation);
  return { ok: true };
});

app.delete<{ Params: { id: string } }>("/api/devices/:id", async (req) => {
  const { vaultId } = await requireAuth(req);
  if (!await store.revokeDevice(vaultId, req.params.id)) throw new ApiError(404, "Device not found.");
  return { ok: true };
});

app.put<{ Params: { id: string }; Body: { name?: unknown } }>("/api/devices/:id/name", async (req) => {
  const { vaultId } = await requireAuth(req);
  return { name: await store.renameDevice(vaultId, req.params.id, req.body?.name) };
});

// Push local changes and pull remote ones in a single request.
app.post("/api/sync", async (req) => {
  const { vaultId, deviceId } = await requireAuth(req);
  const body = asObject(req.body);
  return await store.sync(vaultId, deviceId, Number(body.since ?? 0), body.clips ?? []);
});

// Encrypted files. The bytes are sealed on the device; the server just stores and returns them.
app.addContentTypeParser("application/octet-stream", { parseAs: "buffer", bodyLimit: LIMITS.blobBytes + 1024 }, (_req, body, done) => done(null, body));

app.put<{ Params: { id: string } }>("/api/blobs/:id", { bodyLimit: LIMITS.blobBytes + 1024 }, async (req) => {
  const { vaultId } = await requireAuth(req);
  rateLimit(`blob:${vaultId}`, 120, 60_000);
  if (!Buffer.isBuffer(req.body)) throw new ApiError(415, "Send the file as application/octet-stream.");
  await store.putBlob(vaultId, req.params.id, new Uint8Array(req.body));
  return { ok: true };
});

app.get<{ Params: { id: string } }>("/api/blobs/:id", async (req, reply) => {
  const { vaultId } = await requireAuth(req);
  const data = await store.getBlob(vaultId, req.params.id);
  return reply.header("Cache-Control", "private, no-store").type("application/octet-stream").send(Buffer.from(data));
});

// Live "something changed" pings (Server-Sent Events). The payload carries no clip data;
// the device just runs a normal sync when it hears one.
app.get("/api/events", async (req, reply) => {
  const { vaultId } = await requireAuth(req, { allowPending: true });
  const token = bearer(req);

  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    ...reply.getHeaders(), // keeps the CORS headers added by the plugin
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no", // stop nginx from buffering the stream
  });
  res.write("retry: 3000\n\n");

  const onChange = (changedVault: string) => {
    if (changedVault === vaultId) res.write("event: change\ndata: {}\n\n");
  };
  store.changes.on("change", onChange);

  const heartbeat = setInterval(() => {
    void store.authenticate(token).then((ok) => { if (!ok) return res.end(); res.write(": ping\n\n"); }).catch(() => {}); // device was removed
  }, 25_000);

  req.raw.on("close", () => {
    clearInterval(heartbeat);
    store.changes.off("change", onChange);
  });
});

// ---------- optional: serve the web app from this same server ----------
// One origin means no CORS to configure, and HTTPS in one place (your reverse proxy).
if (STATIC_DIR) {
  const { default: fastifyStatic } = await import("@fastify/static");
  await app.register(fastifyStatic, { root: resolve(STATIC_DIR) });
  app.setNotFoundHandler((req, reply) =>
    req.url.startsWith("/api/") ? reply.code(404).send({ error: "Not found" }) : reply.sendFile("index.html"),
  );
}

// ---------- housekeeping + start ----------
const NINETY_DAYS = 90 * 24 * 60 * 60 * 1000;
setInterval(() => { void store.purgeTombstones(NINETY_DAYS).catch(() => {}); void store.purgeOrphanBlobs().catch(() => {}); }, 24 * 60 * 60 * 1000).unref();

const shutdown = async () => {
  await app.close();
  await store.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

await app.listen({ port: PORT, host: HOST });
