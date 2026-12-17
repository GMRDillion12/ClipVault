/**
 * ClipVault end-to-end encryption, using the browser's built-in WebCrypto (no extra libraries).
 *
 *  - The VAULT KEY is a random AES-256-GCM key made on the first device. It never leaves your devices in readable form.
 *    Every clip is sealed with it before upload. The server only ever stores the scrambled `payload`.
 *  - Each key has an EPOCH number (1, 2, 3...). Rotating the key (for example after removing a device) starts a new epoch.
 *    Payloads say which epoch sealed them: "v2.<epoch>.<data>". Devices keep old keys so they can still read old clips.
 *  - Every DEVICE has its own long-term key pair (ECDH P-256). To give a device the vault key, an existing device wraps it
 *    for that device's public key, so only that device can open it. The server just relays the bytes.
 *  - A dishonest server could swap a device's public key. Two defences: a SAFETY CODE both screens compare when a device is
 *    added, and an ATTESTATION: a MAC, made with the vault key, over "this device id owns this public key". The server can't
 *    make it, so before a rotation hands out a new key, the rotating device checks every attestation.
 *  - The RECOVERY PHRASE is the vault key written as 24 words. A secret derived from the key (one-way) lets a new device
 *    prove it holds the phrase; the server stores only a hash of that secret.
 *
 * WebCrypto only exists on HTTPS pages and localhost. On plain http:// there is no encryption, so sync is refused.
 */
import type { ClipKind, DeviceInfo, FileMeta } from "../types.ts";
import { WORDLIST } from "./wordlist.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();

export const cryptoAvailable = () => typeof crypto !== "undefined" && !!crypto.subtle;

// ---------- base64url ----------

export function toB64(bytes: ArrayBuffer | Uint8Array): string {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let bin = "";
  for (const b of u8) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64(s: string): Uint8Array<ArrayBuffer> {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// ---------- vault keys and the key ring ----------

/** All vault keys this device knows, by epoch. Old ones stay so old clips remain readable. */
export type KeyRing = Map<number, CryptoKey>;

export const currentEpoch = (ring: KeyRing) => Math.max(0, ...ring.keys());

export const generateVaultKey = () => crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, true, ["encrypt", "decrypt"]);

/** Kept extractable on purpose: this device must be able to pass the key on to the next device and write the phrase. */
export const importVaultKey = (raw: Uint8Array<ArrayBuffer>) => crypto.subtle.importKey("raw", raw, "AES-GCM", true, ["encrypt", "decrypt"]);

export async function exportVaultKey(key: CryptoKey): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", key));
}

// ---------- sealing and opening ----------

async function seal(key: CryptoKey, plaintext: Uint8Array<ArrayBuffer>, aad: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12)); // fresh random IV every time
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(aad) }, key, plaintext));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return toB64(out);
}

async function open(key: CryptoKey, data: string, aad: string): Promise<Uint8Array<ArrayBuffer>> {
  const raw = fromB64(data);
  if (raw.length < 12 + 16) throw new Error("Payload too short.");
  // Throws if the key is wrong or anything (payload, clip id or epoch) was altered.
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12), additionalData: enc.encode(aad) }, key, raw.slice(12)));
}

const SEALED = /^v2\.(\d{1,9})\.([A-Za-z0-9_-]+)$/;

/** Which key version sealed this payload? null if it isn't one of ours. */
export function payloadEpoch(payload: string): number | null {
  const m = SEALED.exec(payload);
  return m ? Number(m[1]) : null;
}

/** Everything about a clip that the server must not see. */
export interface ClipSecret {
  content: string;
  kind: ClipKind;
  hash: string;
  favorite: boolean;
  file?: FileMeta;
}

/** The clip id and key version are bound in as "additional data", so the server can't move ciphertext between clips or relabel it. */
export async function encryptClip(key: CryptoKey, epoch: number, id: string, secret: ClipSecret): Promise<string> {
  return `v2.${epoch}.` + (await seal(key, enc.encode(JSON.stringify(secret)), `clip:${epoch}:${id}`));
}

export async function decryptClip(ring: KeyRing, id: string, payload: string): Promise<ClipSecret> {
  const m = SEALED.exec(payload);
  if (!m) throw new Error("Unknown payload format.");
  const epoch = Number(m[1]);
  const key = ring.get(epoch);
  if (!key) throw new Error(`This device doesn't have key version ${epoch}.`);
  const s = JSON.parse(dec.decode(await open(key, m[2], `clip:${epoch}:${id}`))) as ClipSecret;
  if (typeof s.content !== "string") throw new Error("Malformed clip.");
  return s;
}

// ---------- files (images and attachments) ----------

/**
 * A file is sealed as its own blob: [key version: 4 bytes][random IV: 12 bytes][ciphertext].
 * The file id and key version are bound in as additional data, so the server can't hand back a different file.
 */
export async function encryptBlob(key: CryptoKey, epoch: number, id: string, bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(`blob:${epoch}:${id}`) }, key, bytes));
  const out = new Uint8Array(4 + 12 + ct.length);
  new DataView(out.buffer).setUint32(0, epoch);
  out.set(iv, 4);
  out.set(ct, 16);
  return out;
}

export async function decryptBlob(ring: KeyRing, id: string, data: Uint8Array<ArrayBuffer>): Promise<Uint8Array<ArrayBuffer>> {
  if (data.length < 4 + 12 + 16) throw new Error("File data too short.");
  const epoch = new DataView(data.buffer, data.byteOffset).getUint32(0);
  const key = ring.get(epoch);
  if (!key) throw new Error(`This device doesn't have key version ${epoch}.`);
  // Throws if the key is wrong or anything (bytes, file id or key version) was altered.
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: data.slice(4, 16), additionalData: enc.encode(`blob:${epoch}:${id}`) }, key, data.slice(16)));
}

// ---------- device keys and key handoff ----------

export interface DeviceKey {
  /** Sent to the server; shown as a safety code. */
  publicKey: string;
  /** Never leaves this device and can't be exported (non-extractable); can be stored in IndexedDB as-is. */
  privateKey: CryptoKey;
}

export async function generateDeviceKey(): Promise<DeviceKey> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  return { publicKey: toB64(await crypto.subtle.exportKey("raw", pair.publicKey)), privateKey: pair.privateKey };
}

/**
 * For programs that keep their keys in a file instead of the browser's database (the desktop companion).
 * The private key is exported once as a JWK to be stored; reload it with `loadDeviceKey`. In the browser use
 * `generateDeviceKey`, whose private key can never be read out.
 */
export async function generateExportableDeviceKey(): Promise<{ device: DeviceKey; privateJwk: JsonWebKey }> {
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { device: await loadDeviceKey(toB64(await crypto.subtle.exportKey("raw", pair.publicKey)), privateJwk), privateJwk };
}

export async function loadDeviceKey(publicKey: string, privateJwk: JsonWebKey): Promise<DeviceKey> {
  return { publicKey, privateKey: await crypto.subtle.importKey("jwk", privateJwk, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]) };
}

async function deriveWrapKey(privateKey: CryptoKey, peerPublicKey: string, epoch: number, recipientPub: string, ephemeralPub: string): Promise<CryptoKey> {
  const peer = await crypto.subtle.importKey("raw", fromB64(peerPublicKey), { name: "ECDH", namedCurve: "P-256" }, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: peer }, privateKey, 256);
  const hkdf = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    // Epoch and both public keys go into the derivation so the result is tied to exactly this exchange.
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(`clipvault-handoff-v2|${epoch}|${recipientPub}|${ephemeralPub}`) },
    hkdf,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/** Wrap a vault key so only the device owning `recipientPublicKey` can open it. */
export async function wrapVaultKey(vaultKey: CryptoKey, epoch: number, recipientPublicKey: string): Promise<{ ephemeralPublicKey: string; wrapped: string }> {
  const eph = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"]);
  const ephemeralPublicKey = toB64(await crypto.subtle.exportKey("raw", eph.publicKey));
  const wrapKey = await deriveWrapKey(eph.privateKey, recipientPublicKey, epoch, recipientPublicKey, ephemeralPublicKey);
  return { ephemeralPublicKey, wrapped: `v2.${epoch}.` + (await seal(wrapKey, await exportVaultKey(vaultKey), `handoff:${epoch}`)) };
}

/** Open a wrapped vault key with this device's own private key. */
export async function unwrapVaultKey(own: DeviceKey, ephemeralPublicKey: string, wrapped: string): Promise<{ epoch: number; key: CryptoKey }> {
  const m = SEALED.exec(wrapped);
  if (!m) throw new Error("Unknown key format.");
  const epoch = Number(m[1]);
  const wrapKey = await deriveWrapKey(own.privateKey, ephemeralPublicKey, epoch, own.publicKey, ephemeralPublicKey);
  return { epoch, key: await importVaultKey(await open(wrapKey, m[2], `handoff:${epoch}`)) };
}

/**
 * A 12-digit code (like "4829 1375 0268") computed from a device public key. The new device and the approving device
 * each compute it themselves. If they match, the server didn't swap the key.
 */
export async function safetyCode(publicKey: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", fromB64(publicKey)));
  let n = 0n;
  for (let i = 0; i < 6; i++) n = (n << 8n) | BigInt(hash[i]);
  const digits = (n % 1_000_000_000_000n).toString().padStart(12, "0");
  return `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
}

// ---------- attestations: proof that a public key belongs to a vault member ----------

async function deriveFromVaultKey(vaultKey: CryptoKey, info: string, usage: "hmac" | "bits"): Promise<CryptoKey | Uint8Array<ArrayBuffer>> {
  const hkdf = await crypto.subtle.importKey("raw", await exportVaultKey(vaultKey), "HKDF", false, usage === "hmac" ? ["deriveKey"] : ["deriveBits"]);
  const params = { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: enc.encode(info) };
  return usage === "hmac"
    ? crypto.subtle.deriveKey(params, hkdf, { name: "HMAC", hash: "SHA-256", length: 256 }, false, ["sign", "verify"])
    : new Uint8Array(await crypto.subtle.deriveBits(params, hkdf, 256));
}

const attestMessage = (epoch: number, deviceId: string, publicKey: string) => enc.encode(`clipvault-device-v1|${epoch}|${deviceId}|${publicKey}`);

export async function attestDevice(vaultKey: CryptoKey, epoch: number, deviceId: string, publicKey: string): Promise<string> {
  const mac = (await deriveFromVaultKey(vaultKey, "clipvault-attest-v1", "hmac")) as CryptoKey;
  return toB64(await crypto.subtle.sign("HMAC", mac, attestMessage(epoch, deviceId, publicKey)));
}

export async function verifyDevice(vaultKey: CryptoKey, epoch: number, deviceId: string, publicKey: string, attestation: string | null): Promise<boolean> {
  if (!attestation) return false;
  try {
    const mac = (await deriveFromVaultKey(vaultKey, "clipvault-attest-v1", "hmac")) as CryptoKey;
    return await crypto.subtle.verify("HMAC", mac, fromB64(attestation), attestMessage(epoch, deviceId, publicKey));
  } catch {
    return false;
  }
}

// ---------- recovery phrase ----------

/**
 * Proof-of-phrase for the server. `authSecret` is derived one-way from the vault key; the server stores only its hash
 * (`verifier`). Knowing the verifier doesn't reveal the secret, and the secret doesn't reveal the key.
 */
export async function recoveryAuth(vaultKey: CryptoKey): Promise<{ authSecret: string; verifier: string }> {
  const authSecret = toB64((await deriveFromVaultKey(vaultKey, "clipvault-recovery-auth-v1", "bits")) as Uint8Array<ArrayBuffer>);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(authSecret)));
  return { authSecret, verifier: [...digest].map((b) => b.toString(16).padStart(2, "0")).join("") };
}

const WORD_INDEX = new Map(WORDLIST.map((w, i) => [w, i]));
const PREFIX_INDEX = new Map(WORDLIST.map((w, i) => [w.slice(0, 4), i]));

/** 24 words = 256 key bits + an 8-bit checksum, 11 bits per word. */
export async function keyToPhrase(vaultKey: CryptoKey): Promise<string[]> {
  const raw = await exportVaultKey(vaultKey);
  const check = new Uint8Array(await crypto.subtle.digest("SHA-256", raw))[0];
  let bits = "";
  for (const b of raw) bits += b.toString(2).padStart(8, "0");
  bits += check.toString(2).padStart(8, "0");
  const words: string[] = [];
  for (let i = 0; i < 24; i++) words.push(WORDLIST[parseInt(bits.slice(i * 11, i * 11 + 11), 2)]);
  return words;
}

export type PhraseResult = { ok: true; key: CryptoKey } | { ok: false; error: string };

/** Reads a typed phrase back into the vault key. Forgiving about case, spacing, and words typed as their first 4 letters. */
export async function phraseToKey(text: string): Promise<PhraseResult> {
  const typed = text.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (typed.length !== 24) return { ok: false, error: `A recovery phrase has 24 words. You entered ${typed.length}.` };
  let bits = "";
  for (let i = 0; i < 24; i++) {
    const w = typed[i];
    // exact word, or the start of a word (at least 4 letters, e.g. "abol" for "abolish")
    let idx = WORD_INDEX.get(w);
    if (idx === undefined && w.length >= 4) {
      const candidate = PREFIX_INDEX.get(w.slice(0, 4));
      if (candidate !== undefined && WORDLIST[candidate].startsWith(w)) idx = candidate;
    }
    if (idx === undefined) return { ok: false, error: `Word ${i + 1} (“${w}”) isn't in the list. Check the spelling.` };
    bits += idx.toString(2).padStart(11, "0");
  }
  const raw = new Uint8Array(32);
  for (let i = 0; i < 32; i++) raw[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  const check = parseInt(bits.slice(256, 264), 2);
  if (new Uint8Array(await crypto.subtle.digest("SHA-256", raw))[0] !== check) {
    return { ok: false, error: "Those words don't form a valid phrase. A word is probably wrong or out of order." };
  }
  return { ok: true, key: await importVaultKey(raw) };
}

// ---------- rotation ----------

export interface RotationEntry {
  deviceId: string;
  attestation: string;
  ephemeralPublicKey?: string;
  wrapped?: string;
}

/**
 * Everything a device must send to move the vault to a new key. Before handing the new key to anyone it checks that
 * every remaining device's public key was vouched for by someone holding the current key (so the server can't slip in its own).
 */
export async function prepareRotation(opts: {
  key: CryptoKey;
  epoch: number;
  selfId: string;
  devices: DeviceInfo[];
  removeIds: string[];
}): Promise<{ newKey: CryptoKey; newEpoch: number; verifier: string; entries: RotationEntry[] }> {
  const remaining = opts.devices.filter((d) => !opts.removeIds.includes(d.id));
  for (const d of remaining) {
    if (d.id === opts.selfId) continue; // we know our own key
    if (!(await verifyDevice(opts.key, opts.epoch, d.id, d.publicKey, d.attestation))) {
      throw new Error(`Couldn't verify “${d.name}”. For safety the key wasn't changed. Remove that device first if you don't recognise it.`);
    }
  }
  const newKey = await generateVaultKey();
  const newEpoch = opts.epoch + 1;
  const entries: RotationEntry[] = [];
  for (const d of remaining) {
    const attestation = await attestDevice(newKey, newEpoch, d.id, d.publicKey);
    entries.push(d.id === opts.selfId ? { deviceId: d.id, attestation } : { deviceId: d.id, attestation, ...(await wrapVaultKey(newKey, newEpoch, d.publicKey)) });
  }
  return { newKey, newEpoch, verifier: (await recoveryAuth(newKey)).verifier, entries };
}
