/**
 * ClipVault desktop companion.
 *
 * Browsers can't watch the clipboard in the background. This small program can: it checks your clipboard a
 * couple of times a second, and every new piece of text is encrypted here and synced to your vault, exactly like a
 * clip saved in the web app. Other devices see it straight away.
 *
 *   join     link this computer to a vault using a pair code (then approve it from the web app)
 *   recover  link this computer with your 24-word recovery phrase
 *   run      watch the clipboard and sync (leave it running; see README for autostart)
 *   status   show what this computer is linked to
 *   unlink   forget the vault on this computer
 *
 * It shares its crypto and server calls with the web app (../../web/src), so both speak the same protocol.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import * as api from "../../web/src/api.ts";
import {
  attestDevice, currentEpoch, decryptClip, encryptClip, exportVaultKey, fromB64, generateExportableDeviceKey, importVaultKey, loadDeviceKey,
  phraseToKey, recoveryAuth, safetyCode, toB64, unwrapVaultKey, type DeviceKey, type KeyRing,
} from "../../web/src/lib/crypto.ts";
import { hashText, kindOf, uuid } from "../../web/src/lib/util.ts";
import type { SyncConfig, WireClip } from "../../web/src/types.ts";
import { detectBackend, type ClipboardBackend } from "./clipboard.ts";

const MAX_CLIP_BYTES = 256 * 1024;
const POLL_MS = Number(process.env.CLIPVAULT_POLL_MS ?? 700);
const SYNC_MS = 60_000;

// ---------- the little file this program remembers things in ----------

interface QueuedClip { id: string; content: string; createdAt: number }
interface State {
  config: SyncConfig;
  publicKey: string;
  privateJwk: JsonWebKey;
  /** [epoch, raw key as base64url]. Empty while waiting for an existing device to approve this one. */
  keys: [number, string][];
  cursor: number;
  queue: QueuedClip[];
}

const HOME = process.env.CLIPVAULT_HOME ?? join(homedir(), ".clipvault");
const FILE = join(HOME, "companion.json");

function loadState(): State | null {
  try { return JSON.parse(readFileSync(FILE, "utf8")) as State; } catch { return null; }
}
function saveState(s: State) {
  mkdirSync(dirname(FILE), { recursive: true, mode: 0o700 });
  const tmp = FILE + ".tmp";
  writeFileSync(tmp, JSON.stringify(s), { mode: 0o600 }); // holds the keys: owner-only
  renameSync(tmp, FILE);
  try { chmodSync(FILE, 0o600); } catch { /* not supported on this OS */ }
}

const log = (...a: unknown[]) => console.log(new Date().toLocaleTimeString(), ...a);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function ringOf(s: State): Promise<KeyRing> {
  const ring: KeyRing = new Map();
  for (const [epoch, raw] of s.keys) ring.set(epoch, await importVaultKey(fromB64(raw)));
  return ring;
}
async function addKey(s: State, ring: KeyRing, epoch: number, key: CryptoKey) {
  ring.set(epoch, key);
  s.keys = [...s.keys.filter(([e]) => e !== epoch), [epoch, toB64(await exportVaultKey(key))]];
}

// ---------- commands that link this computer ----------

function arg(name: string, fallback = ""): string {
  const i = process.argv.indexOf("--" + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}

async function joinCmd() {
  const server = arg("server").replace(/\/+$/, "");
  const code = arg("code");
  if (!server || !code) throw new Error('Usage: join --server https://clips.example.com --code ABCD2345 [--name "My PC"]');
  const name = arg("name", `${hostname()} (companion)`);
  const { device, privateJwk } = await generateExportableDeviceKey();
  const creds = await api.claimPairCode(server, code, name, device.publicKey);
  const state: State = {
    config: { serverUrl: server, token: creds.token, vaultId: creds.vaultId, deviceId: creds.deviceId, deviceName: name },
    publicKey: device.publicKey, privateJwk, keys: [], cursor: 0, queue: [],
  };
  saveState(state);
  console.log(`\nSafety code for this computer:   ${await safetyCode(device.publicKey)}\n`);
  console.log("In ClipVault on a connected device, approve “" + name + "” ONLY if it shows the same code.");
  console.log("Waiting for approval (Ctrl+C to cancel)…");
  const deadline = Date.now() + 15 * 60_000;
  while (Date.now() < deadline) {
    const res = await api.getHandoff(state.config).catch(() => null);
    if (res?.ready) {
      const got = await unwrapVaultKey(device, res.ephemeralPublicKey, res.wrapped);
      const ring: KeyRing = new Map();
      await addKey(state, ring, got.epoch, got.key);
      saveState(state);
      console.log("Approved. This computer is linked. Start it with:  npm start");
      return;
    }
    await sleep(2000);
  }
  throw new Error("Timed out waiting for approval. Run join again with a new code.");
}

async function recoverCmd() {
  const server = arg("server").replace(/\/+$/, "");
  const phrase = arg("phrase");
  if (!server || !phrase) throw new Error('Usage: recover --server https://clips.example.com --phrase "word1 word2 … word24"');
  const parsed = await phraseToKey(phrase);
  if (!parsed.ok) throw new Error(parsed.error);
  const name = arg("name", `${hostname()} (companion)`);
  const { device, privateJwk } = await generateExportableDeviceKey();
  const creds = await api.recover(server, (await recoveryAuth(parsed.key)).authSecret, name, device.publicKey);
  const config: SyncConfig = { serverUrl: server, token: creds.token, vaultId: creds.vaultId, deviceId: creds.deviceId, deviceName: name };
  await api.setAttestation(config, await attestDevice(parsed.key, creds.epoch, creds.deviceId, device.publicKey));
  const state: State = { config, publicKey: device.publicKey, privateJwk, keys: [], cursor: 0, queue: [] };
  await addKey(state, new Map(), creds.epoch, parsed.key);
  saveState(state);
  console.log("Recovered. This computer is linked. Start it with:  npm start");
}

// ---------- the watcher ----------

class KeyMissing extends Error {}

class Companion {
  private ring: KeyRing = new Map();
  private deviceKey!: DeviceKey;
  private busy = false;
  private again = false;
  private startedAt = Date.now();
  /** Text we put on the clipboard ourselves, so we don't send it back. */
  private lastWritten = "";
  private last: string | null = null;
  readonly mirror: boolean;

  constructor(private state: State, private clip: ClipboardBackend, mirror: boolean) {
    this.mirror = mirror;
  }

  async init() {
    this.ring = await ringOf(this.state);
    this.deviceKey = await loadDeviceKey(this.state.publicKey, this.state.privateJwk);
    // Whatever is on the clipboard right now was copied before we started; don't upload it.
    this.last = await this.clip.read();
  }

  /** Watch the clipboard. Resolves never; Ctrl+C ends the process. */
  async watch() {
    for (;;) {
      await sleep(POLL_MS);
      const cur = await this.clip.read();
      if (cur === null || cur === this.last) continue;
      this.last = cur;
      if (cur === this.lastWritten) continue; // that was us
      this.capture(cur);
    }
  }

  capture(text: string) {
    if (!text.trim()) return;
    if (new TextEncoder().encode(text).length > MAX_CLIP_BYTES) return log("Skipped a clip that's over 256 KB.");
    this.state.queue.push({ id: uuid(), content: text, createdAt: Date.now() });
    saveState(this.state);
    log(`Captured ${text.length} characters.`);
    void this.sync();
  }

  async sync() {
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    try {
      await this.syncOnce();
    } catch (e) {
      const err = e as api.ApiFail;
      if (err.status === 401) { log("This computer was removed from the vault. Run join again."); process.exit(2); }
      if (e instanceof KeyMissing) { log("This computer doesn't have the newest key. Run unlink, then join again."); process.exit(3); }
      log("Sync problem (will retry):", err.message);
    } finally {
      this.busy = false;
      if (this.again) { this.again = false; void this.sync(); }
    }
  }

  private async syncOnce() {
    const { config } = this.state;
    for (let page = 0; page < 100; page++) {
      const epoch = currentEpoch(this.ring);
      const key = this.ring.get(epoch);
      if (!key) {
        // Still waiting for the approving device's key.
        const res = await api.getHandoff(config);
        if (!res.ready) return;
        const got = await unwrapVaultKey(this.deviceKey, res.ephemeralPublicKey, res.wrapped);
        await addKey(this.state, this.ring, got.epoch, got.key);
        saveState(this.state);
        continue;
      }
      const batch = this.state.queue.slice(0, 200);
      const wire: WireClip[] = await Promise.all(batch.map(async (q) => ({
        id: q.id, deviceId: config.deviceId, createdAt: q.createdAt, updatedAt: q.createdAt, deletedAt: null, blobId: null,
        payload: await encryptClip(key, epoch, q.id, { content: q.content, kind: kindOf(q.content), hash: hashText(q.content), favorite: false }),
      })));
      let res: Awaited<ReturnType<typeof api.syncRequest>>;
      try {
        res = await api.syncRequest(config, this.state.cursor, wire);
      } catch (e) {
        if ((e as api.ApiFail).code === "key_changed") { await this.fetchKey((e as api.ApiFail).epoch); continue; }
        throw e;
      }
      if (res.epoch > currentEpoch(this.ring)) await this.fetchKey(res.epoch);
      const sent = new Set(batch.map((q) => q.id));
      this.state.queue = this.state.queue.filter((q) => !sent.has(q.id));
      this.state.cursor = res.cursor;
      saveState(this.state);
      if (batch.length) log(`Synced ${batch.length} clip${batch.length === 1 ? "" : "s"}.`);
      await this.receive(res.clips);
      if (!res.hasMore && this.state.queue.length === 0) return;
      if (!res.hasMore && batch.length < 200) return;
    }
  }

  private async fetchKey(epoch: number) {
    const res = await api.getHandoff(this.state.config, epoch);
    if (!res.ready) throw new KeyMissing();
    const got = await unwrapVaultKey(this.deviceKey, res.ephemeralPublicKey, res.wrapped).catch(() => { throw new KeyMissing(); });
    await addKey(this.state, this.ring, got.epoch, got.key);
    saveState(this.state);
    log(`Switched to the new encryption key (version ${got.epoch}).`);
  }

  /** Clips from other devices. With --mirror, the newest new one becomes what's on this computer's clipboard. */
  private async receive(wire: WireClip[]) {
    if (!this.mirror) return;
    let newest: { text: string; at: number } | null = null;
    for (const w of wire) {
      if (w.deletedAt !== null || w.deviceId === this.state.config.deviceId || w.createdAt < this.startedAt) continue;
      try {
        const c = await decryptClip(this.ring, w.id, w.payload);
        if (c.kind === "IMAGE" || c.kind === "FILE" || !c.content) continue;
        if (!newest || w.createdAt > newest.at) newest = { text: c.content, at: w.createdAt };
      } catch { /* not readable with our keys; skip */ }
    }
    if (newest && newest.text !== this.last) {
      this.lastWritten = newest.text;
      this.last = newest.text;
      await this.clip.write(newest.text);
      log("Copied a clip from another device to this computer's clipboard.");
    }
  }

  /** Live updates: the server pings us when something changes. */
  async listen() {
    let delay = 1000;
    for (;;) {
      try {
        const res = await fetch(`${this.state.config.serverUrl}/api/events`, { headers: { Authorization: `Bearer ${this.state.config.token}` } });
        if (res.status === 401) { log("This computer was removed from the vault."); process.exit(2); }
        if (!res.ok || !res.body) throw new Error("event stream failed");
        delay = 1000;
        void this.sync();
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buf.indexOf("\n\n")) >= 0) {
            if (buf.slice(0, end).includes("event: change")) void this.sync();
            buf = buf.slice(end + 2);
          }
        }
      } catch { /* reconnect below */ }
      await sleep(delay);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

async function runCmd() {
  const state = loadState();
  if (!state) throw new Error("Not linked yet. Run:  npm run join -- --server https://… --code ABCD2345");
  const clip = await detectBackend();
  const mirror = process.argv.includes("--mirror");
  const c = new Companion(state, clip, mirror);
  await c.init();
  log(`ClipVault companion running. Watching the clipboard (${clip.name}).${mirror ? " Mirroring clips from other devices." : ""}`);
  log(`Linked as “${state.config.deviceName}” to ${state.config.serverUrl}. Ctrl+C to stop.`);
  setInterval(() => void c.sync(), SYNC_MS);
  void c.listen();
  void c.sync();
  await c.watch();
}

function status() {
  const s = loadState();
  if (!s) return console.log("Not linked.");
  console.log(`Linked as “${s.config.deviceName}” to ${s.config.serverUrl}`);
  console.log(s.keys.length ? `Key versions held: ${s.keys.map(([e]) => e).join(", ")}` : "Waiting for approval (no key yet).");
  console.log(`Clips waiting to upload: ${s.queue.length}`);
}

async function unlink() {
  const s = loadState();
  if (s) await api.revokeDevice(s.config, s.config.deviceId).catch(() => undefined);
  if (existsSync(FILE)) writeFileSync(FILE, "{}");
  try { renameSync(FILE, FILE + ".old"); } catch { /* ignore */ }
  console.log("Unlinked. Your clips remain in the vault.");
}

const commands: Record<string, () => Promise<void> | void> = { join: joinCmd, recover: recoverCmd, run: runCmd, status, unlink };
const cmd = process.argv[2];
if (!cmd || !commands[cmd]) {
  console.log("Usage: companion.ts <join|recover|run|status|unlink>   (see companion/README.md)");
  process.exit(cmd ? 1 : 0);
}
Promise.resolve(commands[cmd]()).then(
  () => { if (cmd !== "run") process.exit(0); },
  (e: Error) => { console.error("Error:", e.message); process.exit(1); },
);
