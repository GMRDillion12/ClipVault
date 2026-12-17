/**
 * End-to-end story with the REAL server store and the web app's REAL crypto:
 * create a vault, add devices, sync, lose a device, rotate the key, lose everything, recover from the phrase.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { openStore } from "./helpers.ts";
import { Store, sha256Hex, type ClipDTO, type Credentials } from "../src/store.ts";
import {
  attestDevice, decryptClip, encryptClip, generateDeviceKey, generateVaultKey, keyToPhrase, phraseToKey, prepareRotation, recoveryAuth,
  safetyCode, unwrapVaultKey, verifyDevice, wrapVaultKey, type DeviceKey, type KeyRing,
} from "../../web/src/lib/crypto.ts";

/** A device as the app models it: login, its own key pair, and the vault keys it holds. */
interface Dev { creds: Credentials; dk: DeviceKey; ring: KeyRing }
const epochOf = (d: Dev) => Math.max(...d.ring.keys());

async function createVault(store: Store, name: string): Promise<Dev> {
  const key = await generateVaultKey();
  const dk = await generateDeviceKey();
  const creds = await store.createVault(name, dk.publicKey, (await recoveryAuth(key)).verifier);
  await store.setOwnAttestation(creds.vaultId, creds.deviceId, await attestDevice(key, 1, creds.deviceId, dk.publicKey));
  return { creds, dk, ring: new Map([[1, key]]) };
}

/** `approver` adds a new device: the pair code, safety-code check, wrapped key and attestation, exactly as the app does. */
async function addDevice(store: Store, approver: Dev, name: string): Promise<Dev> {
  const dk = await generateDeviceKey();
  const creds = await store.claimPairing((await store.startPairing(approver.creds.vaultId, approver.creds.deviceId)).code, name, dk.publicKey);
  const [waiting] = (await store.listPending(approver.creds.vaultId)).filter((p) => p.id === creds.deviceId);
  assert.equal(await safetyCode(waiting.publicKey), await safetyCode(dk.publicKey)); // codes match on both screens
  const epoch = epochOf(approver);
  const key = approver.ring.get(epoch)!;
  const { ephemeralPublicKey, wrapped } = await wrapVaultKey(key, epoch, waiting.publicKey);
  await store.putHandoff(approver.creds.vaultId, approver.creds.deviceId, waiting.id, epoch, ephemeralPublicKey, wrapped, await attestDevice(key, epoch, waiting.id, waiting.publicKey));
  const h = (await store.getHandoff(creds.deviceId))!;
  const got = await unwrapVaultKey(dk, h.ephemeralPublicKey, h.wrapped);
  return { creds, dk, ring: new Map([[got.epoch, got.key]]) };
}

async function wire(dev: Dev, id: string, text: string, updatedAt = Date.now()): Promise<ClipDTO> {
  const epoch = epochOf(dev);
  return { id, deviceId: dev.creds.deviceId, createdAt: 1, updatedAt, deletedAt: null, blobId: null, payload: await encryptClip(dev.ring.get(epoch)!, epoch, id, { content: text, kind: "TEXT", hash: "h", favorite: false }) };
}

async function readAll(store: Store, dev: Dev): Promise<string[]> {
  const out: string[] = [];
  for (const w of (await store.sync(dev.creds.vaultId, dev.creds.deviceId, 0, [])).clips) out.push((await decryptClip(dev.ring, w.id, w.payload)).content);
  return out.sort();
}

/** What the app does when it learns the vault moved to a new epoch: fetch the wrapped key and add it to the ring. */
async function catchUp(store: Store, dev: Dev) {
  const h = (await store.getHandoff(dev.creds.deviceId))!;
  const got = await unwrapVaultKey(dev.dk, h.ephemeralPublicKey, h.wrapped);
  dev.ring.set(got.epoch, got.key);
}

async function rotate(store: Store, by: Dev, removeIds: string[]) {
  const epoch = epochOf(by);
  const r = await prepareRotation({ key: by.ring.get(epoch)!, epoch, selfId: by.creds.deviceId, devices: await store.listDevices(by.creds.vaultId), removeIds });
  await store.rotate(by.creds.vaultId, by.creds.deviceId, { fromEpoch: epoch, revokeDeviceIds: removeIds, recoveryVerifier: r.verifier, entries: r.entries });
  by.ring.set(r.newEpoch, r.newKey);
}

test("full life of a vault: three devices, a lost device, key rotation, total loss, recovery", async () => {
  const store = await openStore();
  const a = await createVault(store, "Laptop");
  const b = await addDevice(store, a, "Phone");
  const c = await addDevice(store, b, "Tablet"); // a device that itself joined can approve the next one

  await store.sync(a.creds.vaultId, a.creds.deviceId, 0, [await wire(a, "clip-from-a", "bank password: correct-horse")]);
  await store.sync(b.creds.vaultId, b.creds.deviceId, 0, [await wire(b, "clip-from-b", "https://private.example.com/?token=abc123")]);
  for (const d of [a, b, c]) assert.equal((await readAll(store, d)).length, 2);

  // the database never holds readable text, keys, or the phrase
  const dump = JSON.stringify(await Promise.all(["clips", "key_handoffs", "devices", "vaults"].map((t) => store.db.all(`SELECT * FROM ${t}`))));
  assert.ok(!/correct-horse|private\.example|abc123/.test(dump));

  // the tablet is lost: remove it and rotate the key
  const oldPhrase = (await keyToPhrase(a.ring.get(1)!)).join(" ");
  await rotate(store, a, [c.creds.deviceId]);
  assert.equal(await store.authenticate(c.creds.token), null);
  assert.equal(await store.currentEpoch(a.creds.vaultId), 2);

  // the phone catches up with the new key; old clips are still readable through its key ring
  assert.equal((await store.sync(b.creds.vaultId, b.creds.deviceId, 0, [])).epoch, 2);
  await catchUp(store, b);
  assert.deepEqual([...b.ring.keys()].sort(), [1, 2]);
  assert.equal((await readAll(store, b)).length, 2);

  // old-key writes are refused until a device has the new key; then a re-sealed clip goes through
  await assert.rejects(async () => await store.sync(b.creds.vaultId, b.creds.deviceId, 0, [{ ...(await wire({ ...b, ring: new Map([[1, b.ring.get(1)!]]) }, "clip-from-b", "stale")), updatedAt: Date.now() + 10 }]), /key changed/);
  // the rotating device re-seals every clip with the new key (the app does this by marking all clips as changed)
  await store.sync(a.creds.vaultId, a.creds.deviceId, 0, [
    await wire(a, "clip-from-a", "bank password: correct-horse", Date.now() + 20),
    await wire(a, "clip-from-b", "https://private.example.com/?token=abc123", Date.now() + 20),
  ]);
  assert.equal((await store.sync(b.creds.vaultId, b.creds.deviceId, 0, [])).clips.filter((w) => w.payload.startsWith("v2.2.")).length, 2);

  // the OLD phrase no longer opens the vault; a fresh one made from the new key does
  const stale = await phraseToKey(oldPhrase);
  assert.ok(stale.ok);
  await assert.rejects(async () => await store.recover(sha256Hex("x"), "X", a.dk.publicKey), /doesn't match/);
  const staleAuth = (await recoveryAuth(stale.key)).authSecret;
  await assert.rejects(async () => await store.recover(staleAuth, "Recovered", a.dk.publicKey), /out of date/);

  // everything is lost; the newest phrase brings the vault back on a brand-new device
  const newPhrase = (await keyToPhrase(a.ring.get(2)!)).join(" ");
  const parsed = await phraseToKey(newPhrase);
  assert.ok(parsed.ok);
  const dk = await generateDeviceKey();
  const creds = await store.recover((await recoveryAuth(parsed.key)).authSecret, "New laptop", dk.publicKey);
  assert.equal(creds.epoch, 2);
  await store.setOwnAttestation(creds.vaultId, creds.deviceId, await attestDevice(parsed.key, 2, creds.deviceId, dk.publicKey));
  const d: Dev = { creds, dk, ring: new Map([[2, parsed.key]]) };
  // every clip was re-sealed with the new key, so the recovered device (which only has that key) reads them all
  assert.deepEqual(await readAll(store, d), ["bank password: correct-horse", "https://private.example.com/?token=abc123"]);
  // and the recovered device can be a normal member: others verify its attestation, it can approve new devices
  const info = (await store.listDevices(creds.vaultId)).find((x) => x.id === creds.deviceId)!;
  assert.ok(await verifyDevice(a.ring.get(2)!, 2, info.id, info.publicKey, info.attestation));
  const e = await addDevice(store, d, "Another phone");
  assert.equal((await readAll(store, e)).length, 2);
});

test("a server that swaps a device's public key can't get the new key during rotation", async () => {
  const store = await openStore();
  const a = await createVault(store, "Laptop");
  const b = await addDevice(store, a, "Phone");
  const evil = await generateDeviceKey();
  await store.db.run("UPDATE devices SET public_key = ? WHERE id = ?", [evil.publicKey, b.creds.deviceId]); // the server tampers
  const epoch = 1;
  await assert.rejects(
    prepareRotation({ key: a.ring.get(epoch)!, epoch, selfId: a.creds.deviceId, devices: await store.listDevices(a.creds.vaultId), removeIds: [] }),
    /Couldn't verify “Phone”/,
  );
});

test("a device that was never approved gets nothing", async () => {
  const store = await openStore();
  const a = await createVault(store, "Laptop");
  const dk = await generateDeviceKey();
  const waiting = await store.claimPairing((await store.startPairing(a.creds.vaultId, a.creds.deviceId)).code, "Unknown", dk.publicKey);
  assert.equal((await store.authenticate(waiting.token))?.pending, true); // the HTTP layer refuses /api/sync for pending devices
  assert.equal(await store.getHandoff(waiting.deviceId), null);
  assert.ok(!(await store.listDevices(a.creds.vaultId)).some((x) => x.id === waiting.deviceId)); // and it isn't given the new key in a rotation
});

test("a device the server adds on its own (no attestation) is caught when rotating", async () => {
  const store = await openStore();
  const a = await createVault(store, "Laptop");
  const evil = await generateDeviceKey();
  await store.db.run("INSERT INTO devices (id, vault_id, name, token_hash, public_key, created_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [
    "ghost-device", a.creds.vaultId, "Ghost", "hash", evil.publicKey, Date.now(), Date.now(),
  ]);
  await assert.rejects(
    prepareRotation({ key: a.ring.get(1)!, epoch: 1, selfId: a.creds.deviceId, devices: await store.listDevices(a.creds.vaultId), removeIds: [] }),
    /Couldn't verify “Ghost”/,
  );
});
