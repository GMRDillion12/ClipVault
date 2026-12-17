import { test } from "node:test";
import assert from "node:assert/strict";
import {
  attestDevice, currentEpoch, decryptBlob, decryptClip, encryptBlob, encryptClip, exportVaultKey, fromB64, generateDeviceKey, generateVaultKey, importVaultKey,
  keyToPhrase, payloadEpoch, phraseToKey, prepareRotation, recoveryAuth, safetyCode, toB64, unwrapVaultKey, verifyDevice, wrapVaultKey,
  type KeyRing,
} from "../src/lib/crypto.ts";
import { WORDLIST } from "../src/lib/wordlist.ts";
import type { DeviceInfo } from "../src/types.ts";

const secret = { content: "Pässwörd: hunter2 🔐\nline two", kind: "TEXT" as const, hash: "abc-1", favorite: true };
const ringOf = (...pairs: [number, CryptoKey][]): KeyRing => new Map(pairs);

test("clip round trip, including unicode and big clips", async () => {
  const key = await generateVaultKey();
  const ring = ringOf([1, key]);
  const payload = await encryptClip(key, 1, "clip-id-1", secret);
  assert.deepEqual(await decryptClip(ring, "clip-id-1", payload), secret);
  const big = { ...secret, content: "x".repeat(256 * 1024) };
  assert.equal((await decryptClip(ring, "id-big-12", await encryptClip(key, 1, "id-big-12", big))).content.length, 256 * 1024);
});

test("payload hides the text, differs every time, and says which key sealed it", async () => {
  const key = await generateVaultKey();
  const a = await encryptClip(key, 3, "clip-id-1", secret);
  const b = await encryptClip(key, 3, "clip-id-1", secret);
  assert.notEqual(a, b);
  assert.match(a, /^v2\.3\.[A-Za-z0-9_-]+$/);
  assert.equal(payloadEpoch(a), 3);
  assert.equal(payloadEpoch("plain text"), null);
  assert.ok(!Buffer.from(fromB64(a.split(".")[2])).toString("latin1").includes("hunter2"));
});

test("wrong key, wrong clip id, relabelled epoch, missing key and tampering are all rejected", async () => {
  const key = await generateVaultKey();
  const ring = ringOf([1, key]);
  const payload = await encryptClip(key, 1, "clip-id-1", secret);
  await assert.rejects(decryptClip(ringOf([1, await generateVaultKey()]), "clip-id-1", payload));
  await assert.rejects(decryptClip(ring, "clip-id-2", payload)); // ciphertext moved to another clip
  await assert.rejects(decryptClip(ringOf([1, key], [2, key]), "clip-id-1", payload.replace("v2.1.", "v2.2."))); // epoch relabelled
  await assert.rejects(decryptClip(ringOf([2, key]), "clip-id-1", payload), /key version 1/); // we don't hold that key
  const bytes = fromB64(payload.split(".")[2]);
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(decryptClip(ring, "clip-id-1", "v2.1." + toB64(bytes)));
  await assert.rejects(decryptClip(ring, "clip-id-1", "v2.1.AAAA"));
  await assert.rejects(decryptClip(ring, "clip-id-1", "plain text"));
  assert.equal(currentEpoch(ringOf([1, key], [4, key], [2, key])), 4);
});

test("a key ring reads old and new clips side by side after a rotation", async () => {
  const k1 = await generateVaultKey();
  const k2 = await generateVaultKey();
  const old = await encryptClip(k1, 1, "old-clip-id", secret);
  const fresh = await encryptClip(k2, 2, "new-clip-id", { ...secret, content: "new" });
  const ring = ringOf([1, k1], [2, k2]);
  assert.equal((await decryptClip(ring, "old-clip-id", old)).content, secret.content);
  assert.equal((await decryptClip(ring, "new-clip-id", fresh)).content, "new");
});

test("handoff: a device receives the vault key for the right epoch and can read clips", async () => {
  const vaultKey = await generateVaultKey();
  const payload = await encryptClip(vaultKey, 2, "clip-id-1", secret);
  const phone = await generateDeviceKey();
  const { ephemeralPublicKey, wrapped } = await wrapVaultKey(vaultKey, 2, phone.publicKey);
  assert.match(wrapped, /^v2\.2\./);
  assert.ok(wrapped.length < 1024 && ephemeralPublicKey.length >= 80 && ephemeralPublicKey.length <= 100 && phone.publicKey.length >= 80 && phone.publicKey.length <= 100);
  const got = await unwrapVaultKey(phone, ephemeralPublicKey, wrapped);
  assert.equal(got.epoch, 2);
  assert.deepEqual(await decryptClip(ringOf([2, got.key]), "clip-id-1", payload), secret);
});

test("handoff can't be opened by anyone else or relabelled to another epoch", async () => {
  const vaultKey = await generateVaultKey();
  const phone = await generateDeviceKey();
  const nosy = await generateDeviceKey();
  const { ephemeralPublicKey, wrapped } = await wrapVaultKey(vaultKey, 2, phone.publicKey);
  await assert.rejects(unwrapVaultKey(nosy, ephemeralPublicKey, wrapped));
  await assert.rejects(unwrapVaultKey(phone, ephemeralPublicKey, wrapped.replace("v2.2.", "v2.3.")));
});

test("device private keys can't be exported", async () => {
  const dev = await generateDeviceKey();
  assert.equal(dev.privateKey.extractable, false);
  await assert.rejects(crypto.subtle.exportKey("pkcs8", dev.privateKey));
});

test("safety code exposes a swapped public key", async () => {
  const phone = await generateDeviceKey();
  const attacker = await generateDeviceKey();
  const onPhone = await safetyCode(phone.publicKey);
  assert.match(onPhone, /^\d{4} \d{4} \d{4}$/);
  assert.equal(onPhone, await safetyCode(phone.publicKey));
  assert.notEqual(onPhone, await safetyCode(attacker.publicKey));
});

test("attestations only verify for the exact device, key and epoch, and need the vault key", async () => {
  const key = await generateVaultKey();
  const dev = await generateDeviceKey();
  const other = await generateDeviceKey();
  const mac = await attestDevice(key, 1, "device-1", dev.publicKey);
  assert.match(mac, /^[A-Za-z0-9_-]{43}$/);
  assert.ok(await verifyDevice(key, 1, "device-1", dev.publicKey, mac));
  assert.ok(!(await verifyDevice(key, 1, "device-1", other.publicKey, mac))); // server swapped the key
  assert.ok(!(await verifyDevice(key, 1, "device-2", dev.publicKey, mac))); // moved to another device id
  assert.ok(!(await verifyDevice(key, 2, "device-1", dev.publicKey, mac))); // replayed in another epoch
  assert.ok(!(await verifyDevice(await generateVaultKey(), 1, "device-1", dev.publicKey, mac))); // made without the key
  assert.ok(!(await verifyDevice(key, 1, "device-1", dev.publicKey, null)));
});

// ---------- recovery phrase ----------

const fixedKey = async () => importVaultKey(Uint8Array.from({ length: 32 }, (_, i) => i * 7 + 3));

test("word list is 2048 distinct words with unique 4-letter starts", () => {
  assert.equal(WORDLIST.length, 2048);
  assert.equal(new Set(WORDLIST).size, 2048);
  assert.equal(new Set(WORDLIST.map((w) => w.slice(0, 4))).size, 2048);
  assert.ok(WORDLIST.every((w) => /^[a-z]{4,7}$/.test(w)));
});

test("recovery phrase: 24 words that read back into the same key", async () => {
  const key = await generateVaultKey();
  const words = await keyToPhrase(key);
  assert.equal(words.length, 24);
  assert.ok(words.every((w) => WORDLIST.includes(w)));
  const back = await phraseToKey(words.join(" "));
  assert.ok(back.ok);
  assert.deepEqual(await exportVaultKey(back.key), await exportVaultKey(key));
});

test("phrase entry is forgiving about case, spacing, commas, numbering and short forms", async () => {
  const key = await fixedKey();
  const words = await keyToPhrase(key);
  const messy = words.map((w, i) => `${i + 1}. ${i % 2 ? w.toUpperCase() : w.slice(0, Math.max(4, w.length - 1))}`).join(",\n  ");
  const back = await phraseToKey(messy);
  assert.ok(back.ok, back.ok ? "" : back.error);
  assert.deepEqual(await exportVaultKey(back.key), await exportVaultKey(key));
});

test("phrase entry catches typos, wrong length, and swapped words", async () => {
  const words = await keyToPhrase(await fixedKey());
  const bad = (w: string[]) => phraseToKey(w.join(" "));
  assert.match((await bad(words.slice(0, 23)) as { error: string }).error, /24 words/);
  assert.match((await bad([...words.slice(0, 5), "zzzz", ...words.slice(6)]) as { error: string }).error, /Word 6/);
  const wrongWord = [...words];
  wrongWord[10] = WORDLIST[(WORDLIST.indexOf(words[10]) + 1) % 2048];
  assert.equal((await bad(wrongWord)).ok, false); // checksum
  const swapped = [...words];
  [swapped[3], swapped[4]] = [swapped[4], swapped[3]];
  assert.equal((await bad(swapped)).ok, false);
});

test("recovery proof: stable per key, different per key, never equal to the key", async () => {
  const k1 = await fixedKey();
  const a = await recoveryAuth(k1);
  assert.deepEqual(a, await recoveryAuth(k1));
  assert.match(a.authSecret, /^[A-Za-z0-9_-]{43}$/);
  assert.match(a.verifier, /^[0-9a-f]{64}$/);
  assert.notEqual((await recoveryAuth(await generateVaultKey())).verifier, a.verifier);
  assert.ok(!toB64(await exportVaultKey(k1)).includes(a.authSecret.slice(0, 12)));
  assert.notEqual(a.authSecret, toB64(await exportVaultKey(k1)));
});

// ---------- rotation ----------

async function member(id: string, name: string, key: CryptoKey, epoch: number) {
  const dk = await generateDeviceKey();
  const info: DeviceInfo = { id, name, createdAt: 0, lastSeen: null, publicKey: dk.publicKey, attestation: await attestDevice(key, epoch, id, dk.publicKey) };
  return { dk, info };
}

test("rotation: new key for everyone who stays, nothing for the removed device, old phrase replaced", async () => {
  const key = await generateVaultKey();
  const a = await member("dev-a", "Laptop", key, 1);
  const b = await member("dev-b", "Phone", key, 1);
  const c = await member("dev-c", "Lost tablet", key, 1);
  const r = await prepareRotation({ key, epoch: 1, selfId: "dev-a", devices: [a.info, b.info, c.info], removeIds: ["dev-c"] });

  assert.equal(r.newEpoch, 2);
  assert.deepEqual(r.entries.map((e) => e.deviceId), ["dev-a", "dev-b"]); // the removed one is not given the new key
  const forSelf = r.entries.find((e) => e.deviceId === "dev-a")!;
  assert.equal(forSelf.wrapped, undefined); // we already have it
  assert.ok(await verifyDevice(r.newKey, 2, "dev-a", a.dk.publicKey, forSelf.attestation)); // re-attested under the NEW key
  assert.equal(r.verifier, (await recoveryAuth(r.newKey)).verifier);
  assert.notEqual(r.verifier, (await recoveryAuth(key)).verifier);

  // the remaining device can open its wrapped key and it is the new key
  const forB = r.entries.find((e) => e.deviceId === "dev-b")!;
  const got = await unwrapVaultKey(b.dk, forB.ephemeralPublicKey!, forB.wrapped!);
  assert.equal(got.epoch, 2);
  assert.deepEqual(await exportVaultKey(got.key), await exportVaultKey(r.newKey));
  // the removed device can't
  await assert.rejects(unwrapVaultKey(c.dk, forB.ephemeralPublicKey!, forB.wrapped!));
});

test("rotation refuses to hand the new key to a device whose public key the server swapped", async () => {
  const key = await generateVaultKey();
  const a = await member("dev-a", "Laptop", key, 1);
  const b = await member("dev-b", "Phone", key, 1);
  const attacker = await generateDeviceKey();
  const swapped: DeviceInfo = { ...b.info, publicKey: attacker.publicKey }; // server substitutes its own key for the phone
  await assert.rejects(prepareRotation({ key, epoch: 1, selfId: "dev-a", devices: [a.info, swapped], removeIds: [] }), /Couldn't verify “Phone”/);
  const unattested: DeviceInfo = { ...b.info, attestation: null };
  await assert.rejects(prepareRotation({ key, epoch: 1, selfId: "dev-a", devices: [a.info, unattested], removeIds: [] }), /Couldn't verify/);
  // a swapped key for a device being removed doesn't matter
  const ok = await prepareRotation({ key, epoch: 1, selfId: "dev-a", devices: [a.info, swapped], removeIds: ["dev-b"] });
  assert.equal(ok.entries.length, 1);
});

test("file round trip: ciphertext hides the bytes, and is bound to the file id and key version", async () => {
  const key = await generateVaultKey();
  const ring = ringOf([1, key]);
  const bytes = new Uint8Array(200_000).map((_, i) => (i * 31) % 256);
  const sealedBytes = await encryptBlob(key, 1, "file-id-0001", bytes);
  assert.equal(sealedBytes.length, bytes.length + 4 + 12 + 16);
  assert.deepEqual(await decryptBlob(ring, "file-id-0001", sealedBytes), bytes);
  await assert.rejects(decryptBlob(ring, "file-id-0002", sealedBytes)); // server hands back a different file's id
  const tampered = sealedBytes.slice();
  tampered[500] ^= 1;
  await assert.rejects(decryptBlob(ring, "file-id-0001", tampered));
  const relabelled = sealedBytes.slice();
  new DataView(relabelled.buffer).setUint32(0, 2); // claims a different key version
  await assert.rejects(decryptBlob(ringOf([1, key], [2, key]), "file-id-0001", relabelled));
  assert.notDeepEqual(await encryptBlob(key, 1, "file-id-0001", bytes), sealedBytes); // fresh IV each time
});

test("files sealed under an old key stay readable through the key ring; a missing key is a clear error", async () => {
  const k1 = await generateVaultKey();
  const k2 = await generateVaultKey();
  const old = await encryptBlob(k1, 1, "file-id-0003", new Uint8Array([1, 2, 3]));
  assert.deepEqual(await decryptBlob(ringOf([1, k1], [2, k2]), "file-id-0003", old), new Uint8Array([1, 2, 3]));
  await assert.rejects(decryptBlob(ringOf([2, k2]), "file-id-0003", old), /key version 1/);
});

test("clip metadata for a file survives encryption", async () => {
  const key = await generateVaultKey();
  const file = { id: "file-id-0004", name: "notes.pdf", mime: "application/pdf", size: 1234 };
  const payload = await encryptClip(key, 1, "clip-id-9", { ...secret, kind: "FILE", content: "notes.pdf", file });
  assert.deepEqual((await decryptClip(ringOf([1, key]), "clip-id-9", payload)).file, file);
});
