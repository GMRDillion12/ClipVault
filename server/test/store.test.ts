import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openStore, IS_PG, sqliteOnly } from "./helpers.ts";
import type { SqliteDb } from "../src/db.ts";
import { Store, ApiError, LIMITS, sha256Hex, type ClipDTO, type Credentials } from "../src/store.ts";

// Fake-but-well-formed values: the server only checks shape, it can't (and must not) look inside.
const PUB = "A".repeat(87);
const ATT = "C".repeat(43);
const sealed = (epoch: number, text = "x") => `v2.${epoch}.` + Buffer.from(text).toString("base64url");
const secretFor = (name: string) => name.padEnd(43, "s"); // a recovery "authSecret"
const verifierFor = (name: string) => sha256Hex(secretFor(name));

const clip = (over: Partial<ClipDTO> = {}, epoch = 1): ClipDTO => ({
  id: crypto.randomUUID(),
  payload: sealed(epoch, "hello"),
  deviceId: "ignored",
  createdAt: 1000,
  updatedAt: 1000,
  deletedAt: null,
  blobId: null,
  ...over,
});

/** Pair a new device the way the app does: claim, then an existing device approves it. */
async function addMember(store: Store, from: Credentials, name: string, { approve = true } = {}) {
  const dev = await store.claimPairing((await store.startPairing(from.vaultId, from.deviceId)).code, name, PUB);
  if (approve) await store.putHandoff(from.vaultId, from.deviceId, dev.deviceId, await store.currentEpoch(from.vaultId), PUB, sealed(await store.currentEpoch(from.vaultId)), ATT);
  return dev;
}

/** A vault with three devices: A (creator), B, C. */
async function setup(verifier = "v1") {
  const store = await openStore();
  const a = await store.createVault("Laptop", PUB, verifierFor(verifier));
  const b = await addMember(store, a, "Phone");
  const c = await addMember(store, a, "Tablet");
  return { store, a, b, c };
}

/** What a rotating device sends: fresh attestation for everyone, a wrapped key for everyone but itself. */
async function rotationEntries(store: Store, vaultId: string, byDeviceId: string, skip: string[] = [], epoch = 2) {
  return (await store.listDevices(vaultId))
    .filter((d) => !skip.includes(d.id))
    .map((d) => (d.id === byDeviceId ? { deviceId: d.id, attestation: ATT } : { deviceId: d.id, attestation: ATT, ephemeralPublicKey: PUB, wrapped: sealed(epoch, "key") }));
}

test("three devices join one vault and see each other's clips", async () => {
  const { store, a, b, c } = await setup();
  assert.equal(b.vaultId, a.vaultId);
  assert.equal((await store.listDevices(a.vaultId)).length, 3);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(1, "from laptop") })]);
  for (const dev of [b, c]) {
    const res = await store.sync(dev.vaultId, dev.deviceId, 0, []);
    assert.equal(res.clips.length, 1);
    assert.equal(res.clips[0].payload, sealed(1, "from laptop"));
    assert.equal(res.clips[0].deviceId, a.deviceId);
    assert.equal(res.epoch, 1);
  }
});

test("server refuses plaintext and keeps no readable clip text", async () => {
  const { store, a } = await setup();
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: "my password is hunter2" })]), ApiError);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(1, "secret text") })]);
  assert.ok(!JSON.stringify(await store.db.all("SELECT * FROM clips")).includes("secret text"));
  const cols = (await store.db.all<{ name: string }>(IS_PG ? "SELECT column_name AS name FROM information_schema.columns WHERE table_name = 'clips'" : "SELECT name FROM pragma_table_info('clips')")).map((c) => c.name);
  for (const forbidden of ["content", "kind", "hash", "favorite"]) assert.ok(!cols.includes(forbidden));
});

test("cursor only returns newer changes", async () => {
  const { store, a, b } = await setup();
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(1, "one") })]);
  const first = await store.sync(b.vaultId, b.deviceId, 0, []);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(1, "two") })]);
  assert.deepEqual((await store.sync(b.vaultId, b.deviceId, first.cursor, [])).clips.map((x) => x.payload), [sealed(1, "two")]);
});

test("pair codes are single use, expire, and need a device key", async () => {
  const { store, a } = await setup();
  const { code } = await store.startPairing(a.vaultId, a.deviceId);
  await store.claimPairing(code.toLowerCase(), "Desktop", PUB);
  await assert.rejects(async () => await store.claimPairing(code, "Another", PUB), ApiError);
  const old = await store.startPairing(a.vaultId, a.deviceId);
  await store.db.run("UPDATE pair_codes SET expires_at = ? WHERE code = ?", [Date.now() - 1, old.code]);
  await assert.rejects(async () => await store.claimPairing(old.code, "Late", PUB), ApiError);
  await assert.rejects(async () => await store.claimPairing("NOPE1234", "Guess", PUB), ApiError);
  await assert.rejects(async () => await store.claimPairing((await store.startPairing(a.vaultId, a.deviceId)).code, "NoKey", undefined), ApiError);
});

test("a waiting device can't read or write clips until it is approved", async () => {
  const { store, a } = await setup();
  const dev = await addMember(store, a, "New phone", { approve: false });
  assert.equal((await store.authenticate(dev.token))?.pending, true);
  assert.deepEqual((await store.listPending(a.vaultId)).map((d) => d.id), [dev.deviceId]);
  assert.ok(!(await store.listDevices(a.vaultId)).some((d) => d.id === dev.deviceId)); // not a member yet
  assert.equal(await store.getHandoff(dev.deviceId), null);

  await store.putHandoff(a.vaultId, a.deviceId, dev.deviceId, 1, PUB, sealed(1), ATT);
  assert.equal((await store.authenticate(dev.token))?.pending, false);
  assert.equal((await store.listPending(a.vaultId)).length, 0);
  assert.equal((await store.getHandoff(dev.deviceId))?.epoch, 1);
  assert.equal((await store.listDevices(a.vaultId)).find((d) => d.id === dev.deviceId)?.attestation, ATT);
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, dev.deviceId, 1, PUB, sealed(1), ATT), ApiError); // only once
});

test("handoff only reaches waiting devices of the same vault, with the right epoch, and rejects junk", async () => {
  const { store, a } = await setup();
  const other = await store.createVault("Stranger", PUB, verifierFor("other"));
  const waiting = await addMember(store, a, "Waiting", { approve: false });
  await assert.rejects(async () => await store.putHandoff(other.vaultId, other.deviceId, waiting.deviceId, 1, PUB, sealed(1), ATT), ApiError);
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 1, "short", sealed(1), ATT), ApiError);
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 1, PUB, "plain text", ATT), ApiError);
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 1, PUB, sealed(1), "x"), ApiError);
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 2, PUB, sealed(2), ATT), /key changed/); // wrong epoch
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 1, PUB, sealed(2), ATT), ApiError); // label mismatch
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, a.deviceId, 1, PUB, sealed(1), ATT), ApiError); // creator isn't waiting
});

test("last writer wins, older edits are ignored", async () => {
  const { store, a, b } = await setup();
  const id = crypto.randomUUID();
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id, payload: sealed(1, "v1"), updatedAt: 2000 })]);
  await store.sync(b.vaultId, b.deviceId, 0, [clip({ id, payload: sealed(1, "v2"), updatedAt: 3000 })]);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id, payload: sealed(1, "stale"), updatedAt: 2500 })]);
  const res = await store.sync(a.vaultId, a.deviceId, 0, []);
  assert.equal(res.clips.length, 1);
  assert.equal(res.clips[0].payload, sealed(1, "v2"));
});

test("deletes propagate as tombstones and drop the payload", async () => {
  const { store, a, b } = await setup();
  const id = crypto.randomUUID();
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id })]);
  const seen = await store.sync(b.vaultId, b.deviceId, 0, []);
  await store.sync(b.vaultId, b.deviceId, seen.cursor, [clip({ id, payload: "", updatedAt: 5000, deletedAt: 5000 })]);
  const res = await store.sync(a.vaultId, a.deviceId, seen.cursor, []);
  assert.equal(res.clips[0].deletedAt, 5000);
  assert.equal(res.clips[0].payload, "");
});

test("vaults are isolated from each other", async () => {
  const { store, a } = await setup();
  const other = await store.createVault("Stranger", PUB, verifierFor("other"));
  await store.sync(a.vaultId, a.deviceId, 0, [clip()]);
  assert.equal((await store.sync(other.vaultId, other.deviceId, 0, [])).clips.length, 0);
});

test("auth: valid token works, revoked token stops working", async () => {
  const { store, a, b } = await setup();
  assert.equal((await store.authenticate(b.token))?.deviceId, b.deviceId);
  assert.equal(await store.authenticate("wrong"), null);
  assert.equal(await store.revokeDevice(a.vaultId, b.deviceId), true);
  assert.equal(await store.authenticate(b.token), null);
  assert.equal((await store.listDevices(a.vaultId)).length, 2);
});

test("rejects bad input and oversized batches", async () => {
  const { store, a } = await setup();
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, 0, [{ nope: 1 }]), ApiError);
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, 0, "x"), ApiError);
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, -1, []), ApiError);
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, 0, Array.from({ length: 501 }, () => clip())), ApiError);
  await assert.rejects(async () => await store.createVault("X", "short", verifierFor("x")), ApiError);
  await assert.rejects(async () => await store.createVault("X", PUB, "nothex"), ApiError);
});

test("paging: hasMore until caught up", async () => {
  const { store, a, b } = await setup();
  await store.sync(a.vaultId, a.deviceId, 0, Array.from({ length: 500 }, () => clip()));
  await store.sync(a.vaultId, a.deviceId, 0, Array.from({ length: 20 }, () => clip()));
  let cursor = 0, total = 0;
  for (let i = 0; i < 5; i++) {
    const r = await store.sync(b.vaultId, b.deviceId, cursor, []);
    total += r.clips.length;
    cursor = r.cursor;
    if (!r.hasMore) break;
  }
  assert.equal(total, 520);
});

test("change events fire when something changed, including a waiting device", async () => {
  const { store, a } = await setup();
  let n = 0;
  store.changes.on("change", () => n++);
  const c1 = clip({ updatedAt: 2000 });
  await store.sync(a.vaultId, a.deviceId, 0, [c1]);
  await store.sync(a.vaultId, a.deviceId, 0, [c1]); // identical resend, no-op
  await store.sync(a.vaultId, a.deviceId, 0, []); // pure pull
  assert.equal(n, 1);
  await addMember(store, a, "Another", { approve: false });
  assert.equal(n, 2);
});

// ---------- rotation ----------

test("rotation: removes a device, moves everyone to epoch 2, and invalidates the old phrase", async () => {
  const { store, a, b, c } = await setup("old");
  const res = await store.rotate(a.vaultId, a.deviceId, {
    fromEpoch: 1,
    revokeDeviceIds: [c.deviceId],
    recoveryVerifier: verifierFor("new"),
    entries: await rotationEntries(store, a.vaultId, a.deviceId, [c.deviceId]),
  });
  assert.equal(res.epoch, 2);
  assert.equal(await store.currentEpoch(a.vaultId), 2);
  assert.equal(await store.authenticate(c.token), null); // removed
  assert.equal((await store.getHandoff(b.deviceId))?.epoch, 2); // remaining device can fetch the new key
  assert.equal((await store.getHandoff(b.deviceId, 1))?.epoch, 1); // and still has the old one on record
  assert.equal(await store.getHandoff(a.deviceId, 2), null); // the rotator already has it

  // old phrase no longer works, the new one does
  await assert.rejects(async () => await store.recover(secretFor("old"), "Recovered", PUB), /out of date/);
  assert.equal((await store.recover(secretFor("new"), "Recovered", PUB)).epoch, 2);
});

test("after rotation, clips sealed with the old key are refused and new ones are accepted", async () => {
  const { store, a, b } = await setup();
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(1, "old") })]);
  await store.rotate(a.vaultId, a.deviceId, { fromEpoch: 1, revokeDeviceIds: [], recoveryVerifier: verifierFor("n"), entries: await rotationEntries(store, a.vaultId, a.deviceId) });
  await assert.rejects(async () => await store.sync(b.vaultId, b.deviceId, 0, [clip({ payload: sealed(1, "late") })]), (e: unknown) => e instanceof ApiError && e.status === 409 && e.extra.code === "key_changed" && e.extra.epoch === 2);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ payload: sealed(2, "fresh") })]);
  assert.equal((await store.sync(b.vaultId, b.deviceId, 0, [])).epoch, 2);
  // deletes never need a key, so an offline device can still push those
  await store.sync(b.vaultId, b.deviceId, 0, [clip({ payload: "", deletedAt: 9000, updatedAt: 9000 }, 1)]);
});

test("rotation guards: wrong epoch, missing devices, self-removal, bad entries", async () => {
  const { store, a, b, c } = await setup();
  const entries = await rotationEntries(store, a.vaultId, a.deviceId);
  const good = () => ({ fromEpoch: 1, revokeDeviceIds: [] as string[], recoveryVerifier: verifierFor("n"), entries });
  await assert.rejects(async () => await store.rotate(a.vaultId, a.deviceId, { ...good(), fromEpoch: 7 }), /changed/);
  await assert.rejects(async () => await store.rotate(a.vaultId, a.deviceId, { ...good(), entries: good().entries.slice(0, 2) }), /devices changed/); // a device left out
  await assert.rejects(async () => await store.rotate(a.vaultId, a.deviceId, { ...good(), revokeDeviceIds: [a.deviceId] }), ApiError); // can't remove yourself
  await assert.rejects(async () => await store.rotate(a.vaultId, a.deviceId, { ...good(), entries: good().entries.map((e) => (e.deviceId === b.deviceId ? { ...e, wrapped: sealed(5) } : e)) }), ApiError); // wrong epoch label
  await assert.rejects(async () => await store.rotate(a.vaultId, a.deviceId, { ...good(), revokeDeviceIds: ["nobody"] }), ApiError);
  // nothing above may have half-applied
  assert.equal(await store.currentEpoch(a.vaultId), 1);
  assert.equal((await store.listDevices(a.vaultId)).length, 3);
  assert.ok(await store.authenticate(c.token));
  await store.rotate(a.vaultId, a.deviceId, good()); // and a correct one still works
  assert.equal(await store.currentEpoch(a.vaultId), 2);
});

test("a device waiting for approval is not part of a rotation and can still be approved later at the new epoch", async () => {
  const { store, a } = await setup();
  const waiting = await addMember(store, a, "Waiting", { approve: false });
  await store.rotate(a.vaultId, a.deviceId, { fromEpoch: 1, revokeDeviceIds: [], recoveryVerifier: verifierFor("n"), entries: await rotationEntries(store, a.vaultId, a.deviceId) });
  await assert.rejects(async () => await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 1, PUB, sealed(1), ATT), /key changed/);
  await store.putHandoff(a.vaultId, a.deviceId, waiting.deviceId, 2, PUB, sealed(2), ATT);
  assert.equal((await store.getHandoff(waiting.deviceId))?.epoch, 2);
});

// ---------- recovery ----------

test("recovery: the right secret yields an approved device, wrong ones don't", async () => {
  const { store, a } = await setup("mine");
  const rec = await store.recover(secretFor("mine"), "Replacement laptop", PUB);
  assert.equal(rec.vaultId, a.vaultId);
  assert.equal((await store.authenticate(rec.token))?.pending, false); // no one needs to approve it
  assert.equal((await store.listDevices(a.vaultId)).length, 4);
  await assert.rejects(async () => await store.recover(secretFor("wrong"), "X", PUB), ApiError);
  await assert.rejects(async () => await store.recover("short", "X", PUB), ApiError);
  await assert.rejects(async () => await store.recover(secretFor("mine"), "X", "badkey"), ApiError);
  // the server stores only a hash of the secret
  assert.ok(!JSON.stringify(await store.db.all("SELECT * FROM vaults")).includes(secretFor("mine")));
});

test("attestation: a device can store its own, nobody else's", async () => {
  const { store, a, b } = await setup();
  await store.setOwnAttestation(a.vaultId, b.deviceId, "D".repeat(43));
  assert.equal((await store.listDevices(a.vaultId)).find((d) => d.id === b.deviceId)?.attestation, "D".repeat(43));
  await assert.rejects(async () => await store.setOwnAttestation(a.vaultId, b.deviceId, "bad!"), ApiError);
});

// ---------- housekeeping ----------

test("delete vault removes everything and logs every device out", async () => {
  const { store, a, b } = await setup();
  await store.sync(a.vaultId, a.deviceId, 0, [clip()]);
  await store.deleteVault(a.vaultId);
  assert.equal(await store.authenticate(a.token), null);
  assert.equal(await store.authenticate(b.token), null);
  for (const t of ["vaults", "devices", "clips", "key_handoffs", "pair_codes"]) {
    assert.equal((await store.db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${t}`))!.n, 0, t);
  }
});

test("backup copies the database to a file that opens as a normal store", sqliteOnly, async () => {
  const dir = mkdtempSync(join(tmpdir(), "cv-"));
  const live = await Store.open(join(dir, "live.db"));
  const a = await live.createVault("Laptop", PUB, verifierFor("b"));
  await live.sync(a.vaultId, a.deviceId, 0, [clip()]);
  await live.backupTo(join(dir, "copy.db"));
  await live.close();
  assert.ok(existsSync(join(dir, "copy.db")));
  const copy = await Store.open(join(dir, "copy.db"));
  assert.equal((await copy.sync(a.vaultId, a.deviceId, 0, [])).clips.length, 1);
});

const bytes = (n: number) => new Uint8Array(n).fill(7);

test("files: upload, attach to a clip, every device can fetch it, other vaults can't", async () => {
  const { store, a, b } = await setup();
  await store.putBlob(a.vaultId, "blob-00000001", bytes(100));
  await store.putBlob(a.vaultId, "blob-00000001", bytes(100)); // idempotent
  assert.equal(await store.storageUsed(a.vaultId), 100);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id: "clip-0000001", blobId: "blob-00000001" })]);
  const got = (await store.sync(b.vaultId, b.deviceId, 0, [])).clips[0];
  assert.equal(got.blobId, "blob-00000001");
  assert.equal((await store.getBlob(b.vaultId, "blob-00000001")).length, 100);
  const other = await store.createVault("X", PUB, verifierFor("x"));
  await assert.rejects(async () => await store.getBlob(other.vaultId, "blob-00000001"), /not found/i);
});

test("files: a clip can't point at a file that was never uploaded", async () => {
  const { store, a } = await setup();
  await assert.rejects(async () => await store.sync(a.vaultId, a.deviceId, 0, [clip({ blobId: "blob-missing1" })]), /uploaded/);
});

test("files: deleting the clip deletes the file, even if the delete doesn't repeat the file id", async () => {
  const { store, a } = await setup();
  await store.putBlob(a.vaultId, "blob-00000002", bytes(50));
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id: "clip-0000002", blobId: "blob-00000002", updatedAt: 1000 })]);
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id: "clip-0000002", payload: "", deletedAt: 2000, updatedAt: 2000 })]);
  assert.equal(await store.storageUsed(a.vaultId), 0);
  await assert.rejects(async () => await store.getBlob(a.vaultId, "blob-00000002"), /not found/i);
});

test("files: size limits, bad ids and the vault quota are enforced", async () => {
  const { store, a } = await setup();
  await assert.rejects(async () => await store.putBlob(a.vaultId, "../etc/passwd", bytes(100)), /Invalid file id/);
  await assert.rejects(async () => await store.putBlob(a.vaultId, "blob-00000003", bytes(5)), /encrypted file bytes/);
  await assert.rejects(async () => await store.putBlob(a.vaultId, "blob-00000003", bytes(LIMITS.blobBytes + 1)), /at most/);
  const saved = LIMITS.vaultBlobBytes;
  (LIMITS as { vaultBlobBytes: number }).vaultBlobBytes = 150;
  try {
    await store.putBlob(a.vaultId, "blob-00000004", bytes(100));
    await assert.rejects(async () => await store.putBlob(a.vaultId, "blob-00000005", bytes(100)), /storage is full/);
  } finally {
    (LIMITS as { vaultBlobBytes: number }).vaultBlobBytes = saved;
  }
});

test("files: uploads nobody claimed are cleaned up, claimed ones stay; deleting the vault removes all", async () => {
  const { store, a } = await setup();
  await store.putBlob(a.vaultId, "blob-orphan001", bytes(40));
  await store.putBlob(a.vaultId, "blob-claimed01", bytes(40));
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ blobId: "blob-claimed01" })]);
  assert.equal(await store.purgeOrphanBlobs(-1), 1); // -1 = "older than the future": everything unclaimed
  assert.equal(await store.storageUsed(a.vaultId), 40);
  await store.deleteVault(a.vaultId);
  assert.equal((await store.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM blobs"))!.n, 0);
});

test("a v4 database is upgraded in place and keeps its clips", sqliteOnly, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "cv-")), "v4.db");
  const first = await Store.open(path);
  const a = await first.createVault("Laptop", PUB, verifierFor("m"));
  await first.sync(a.vaultId, a.deviceId, 0, [clip({ id: "clip-keep0001" })]);
  (first.db as SqliteDb).raw.exec("DROP TABLE blobs; ALTER TABLE clips DROP COLUMN blob_id; PRAGMA user_version = 4");
  await first.close();
  const upgraded = await Store.open(path);
  assert.equal((await upgraded.sync(a.vaultId, a.deviceId, 0, [])).clips[0].id, "clip-keep0001");
  await upgraded.putBlob(a.vaultId, "blob-00000009", bytes(40));
});

test("after a key change, re-sealing the same clip version under the newer key replaces the old copy and keeps its author", async () => {
  const { store, a, b } = await setup();
  await store.sync(b.vaultId, b.deviceId, 0, [clip({ id: "clip-reseal01", payload: sealed(1, "old key"), updatedAt: 5000 })]);
  await store.rotate(a.vaultId, a.deviceId, { fromEpoch: 1, revokeDeviceIds: [], recoveryVerifier: verifierFor("r2"), entries: await rotationEntries(store, a.vaultId, a.deviceId) });
  // device A re-seals the phone's clip, same version, new key
  await store.sync(a.vaultId, a.deviceId, 0, [clip({ id: "clip-reseal01", payload: sealed(2, "new key"), updatedAt: 5000 }, 2)]);
  const got = (await store.sync(a.vaultId, a.deviceId, 0, [])).clips.find((c) => c.id === "clip-reseal01")!;
  assert.equal(got.payload, sealed(2, "new key"));
  assert.equal(got.deviceId, b.deviceId, "the original author is kept");
  // an old-key copy can never downgrade it
  await assert.rejects(async () => await store.sync(b.vaultId, b.deviceId, 0, [clip({ id: "clip-reseal01", payload: sealed(1, "stale"), updatedAt: 5000 })]), /key changed/i);
});

test("any member can rename a device; blank names, removed devices and other vaults are refused", async () => {
  const { store, a, b } = await setup();
  assert.equal(await store.renameDevice(a.vaultId, b.deviceId, "  Don's phone  "), "Don's phone");
  assert.ok((await store.listDevices(a.vaultId)).some((d) => d.id === b.deviceId && d.name === "Don's phone"));
  await assert.rejects(async () => await store.renameDevice(a.vaultId, b.deviceId, "   "), /name/i);
  await assert.rejects(async () => await store.renameDevice(a.vaultId, b.deviceId, 42), /name/i);
  assert.equal((await store.renameDevice(a.vaultId, b.deviceId, "x".repeat(500))).length, LIMITS.deviceName);
  const other = await store.createVault("X", PUB, verifierFor("x"));
  await assert.rejects(async () => await store.renameDevice(other.vaultId, b.deviceId, "hax"), /not found/i);
  await store.revokeDevice(a.vaultId, b.deviceId);
  await assert.rejects(async () => await store.renameDevice(a.vaultId, b.deviceId, "ghost"), /not found/i);
});

test("an old database from an earlier test build is refused with a clear message", sqliteOnly, async () => {
  const path = join(mkdtempSync(join(tmpdir(), "cv-")), "old.db");
  const first = await Store.open(path);
  (first.db as SqliteDb).raw.exec("PRAGMA user_version = 3");
  await first.close();
  await assert.rejects(async () => await Store.open(path), /older ClipVault test build/);
});

import { securityHeaders } from "../src/headers.ts";

test("security headers: HSTS only over HTTPS, CSP only for the app, and the CSP stays tight", async () => {
  const plain = securityHeaders({ secure: false, servesApp: false });
  assert.equal(plain["Strict-Transport-Security"], undefined);
  assert.equal(plain["Content-Security-Policy"], undefined);
  assert.equal(plain["X-Content-Type-Options"], "nosniff");
  const app = securityHeaders({ secure: true, servesApp: true });
  assert.match(app["Strict-Transport-Security"], /max-age=\d+/);
  const csp = app["Content-Security-Policy"];
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.doesNotMatch(csp, /script-src[^;]*unsafe/); // no inline or eval scripts
});

// ---------- concurrency (matters most with a shared hosted database) ----------

test("a pair code can only be claimed once, even when two devices try at the same moment", async () => {
  const { store, a } = await setup();
  const { code } = await store.startPairing(a.vaultId, a.deviceId);
  const results = await Promise.allSettled([store.claimPairing(code, "One", PUB), store.claimPairing(code, "Two", PUB), store.claimPairing(code, "Three", PUB)]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
});

test("many devices syncing at once get unique, gap-free sequence numbers", async () => {
  const { store, a, b, c } = await setup();
  await Promise.all(
    [a, b, c].flatMap((d, i) => Array.from({ length: 5 }, (_, k) => store.sync(a.vaultId, d.deviceId, 0, [clip({ id: `clip-conc-${i}-${k}-xx`, updatedAt: 3000 + k })]))),
  );
  const res = await store.sync(a.vaultId, a.deviceId, 0, []);
  assert.equal(res.clips.length, 15);
  assert.equal(new Set(res.clips.map((x) => x.id)).size, 15);
  const seqs = (await store.db.all<{ seq: number }>("SELECT seq FROM clips WHERE vault_id = ? ORDER BY seq", [a.vaultId])).map((r) => r.seq);
  assert.deepEqual(seqs, Array.from({ length: 15 }, (_, i) => i + 1));
});
