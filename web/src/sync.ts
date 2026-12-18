/**
 * The sync engine. One instance for the whole app.
 *
 *  - Encrypts local changes (clips marked `dirty`) and pushes them; pulls remote ones and decrypts them.
 *  - Holds this device's key pair and the KEY RING (every vault key it has been given, by version/epoch).
 *  - Handles adding devices (approval + key handoff), key rotation, and recovery from the phrase.
 *  - Stays live by listening to the server's event stream; falls back to polling.
 *  - Re-syncs when the tab becomes visible or the network comes back.
 * The UI reads `engine.getSnapshot()` through useSyncExternalStore (see hooks/useSync.ts).
 */
import {
  delMeta, getAllClips, getBlobRecord, getMeta, listBlobIds, markAllDirty, markBlobUploaded, mergeSyncResult, pruneBlobCache, putDownloadedBlob, setMeta,
} from "./storage.ts";
import * as api from "./api.ts";
import {
  attestDevice, currentEpoch, decryptBlob, decryptClip, encryptBlob, encryptClip, exportVaultKey, generateDeviceKey, generateVaultKey, keyToPhrase, phraseToKey,
  prepareRotation, recoveryAuth, safetyCode, unwrapVaultKey, wrapVaultKey, type DeviceKey, type KeyRing,
} from "./lib/crypto.ts";
import { sleep } from "./lib/util.ts";
import type { Clip, ClipDTO, DeviceInfo, PendingDevice, SyncConfig, WireClip } from "./types.ts";

export type SyncStatus = "local" | "idle" | "syncing" | "waiting" | "offline" | "unauthorized" | "error";

export interface SyncSnapshot {
  status: SyncStatus;
  config: SyncConfig | null;
  devices: DeviceInfo[];
  /** Other devices asking for the vault key; shown to the user for approval. */
  pending: PendingDevice[];
  /** While status is "waiting": this device's own safety code, to compare with the approving device. */
  mySafetyCode: string;
  lastSyncAt: number | null;
  message: string;
  /** Running total of clips that arrived from other devices this session. */
  received: number;
  /** The key version this device writes with (0 until it has a key). */
  epoch: number;
  /** True after this device made a new vault key: the person must write down the new recovery phrase. */
  needsPhraseSave: boolean;
  /** True when a sync has been running for a few seconds (e.g. a free-plan server waking from sleep). */
  slow: boolean;
}

const BATCH = 500;
const POLL_MS = 60_000;
const DEVICES_MS = 5 * 60_000;
const WAIT_POLL_MS = 3_000;
const SLOW_MS = 4_000; // after this long "Syncing…" turns into the "waking up your server" note
const AUTO_IMAGE_BYTES = 5 * 1024 * 1024; // images up to this size are downloaded in the background so they show as previews
const AUTO_IMAGES_PER_SYNC = 8;

/** This device was never given the key version the vault now uses. */
class KeyMissing extends Error {}

class SyncEngine {
  private snap: SyncSnapshot = {
    status: "local", config: null, devices: [], pending: [], mySafetyCode: "", lastSyncAt: null, message: "", received: 0, epoch: 0, needsPhraseSave: false, slow: false,
  };
  private listeners = new Set<() => void>();
  private ring: KeyRing = new Map();
  private deviceKey: DeviceKey | null = null;
  private running = false;
  private slowTimer: ReturnType<typeof setTimeout> | undefined;
  private rerun = false;
  private debounce: ReturnType<typeof setTimeout> | undefined;
  private poll: ReturnType<typeof setInterval> | undefined;
  private abort: AbortController | undefined;
  private devicesFetchedAt = 0;

  // ----- for useSyncExternalStore -----
  subscribe = (cb: () => void) => { this.listeners.add(cb); return () => this.listeners.delete(cb); };
  getSnapshot = () => this.snap;
  private set(patch: Partial<SyncSnapshot>) {
    this.snap = { ...this.snap, ...patch };
    this.listeners.forEach((f) => f());
  }

  private currentKey(): CryptoKey | null {
    const e = currentEpoch(this.ring);
    return e ? this.ring.get(e)! : null;
  }

  // ----- secrets on this device -----

  private async loadSecrets() {
    this.ring = new Map((await getMeta<[number, CryptoKey][]>("keys")) ?? []);
    this.deviceKey = (await getMeta<DeviceKey>("deviceKey")) ?? null;
    this.set({ epoch: currentEpoch(this.ring), needsPhraseSave: (await getMeta<boolean>("needsPhraseSave")) ?? false });
  }

  private async saveRing() {
    await setMeta("keys", [...this.ring.entries()]);
    this.set({ epoch: currentEpoch(this.ring) });
  }

  /** Remember everything needed to be a member of a vault. Used after creating, joining or recovering. */
  private async adopt(config: SyncConfig, deviceKey: DeviceKey, ring: KeyRing, needsPhraseSave: boolean) {
    await setMeta("sync", config);
    await setMeta("deviceKey", deviceKey);
    await setMeta("keys", [...ring.entries()]);
    await setMeta("needsPhraseSave", needsPhraseSave);
    await setMeta("cursor", 0);
  }

  // ----- lifecycle -----

  /** Call once on app start: resume syncing if this device is already paired. */
  async resume() {
    const config = await getMeta<SyncConfig>("sync");
    if (config) await this.start(config);
  }

  /** First device: makes the vault key, the device key and the recovery proof, then registers the vault. */
  async createVault(opts: { serverUrl: string; deviceName: string; setupKey: string }) {
    const key = await generateVaultKey();
    const deviceKey = await generateDeviceKey();
    const creds = await api.createVault(opts.serverUrl, opts.deviceName, opts.setupKey, deviceKey.publicKey, (await recoveryAuth(key)).verifier);
    const config: SyncConfig = { serverUrl: opts.serverUrl, token: creds.token, vaultId: creds.vaultId, deviceId: creds.deviceId, deviceName: opts.deviceName };
    await this.adopt(config, deviceKey, new Map([[creds.epoch, key]]), true); // the person must now save the phrase
    await api.setAttestation(config, await attestDevice(key, creds.epoch, creds.deviceId, deviceKey.publicKey));
    await markAllDirty(); // upload anything already saved on this device
    await this.start(config);
  }

  /** Join with a pair code: this device waits until an existing device approves it and sends the vault key. */
  async joinWithCode(opts: { serverUrl: string; code: string; deviceName: string }) {
    const deviceKey = await generateDeviceKey();
    const creds = await api.claimPairCode(opts.serverUrl, opts.code, opts.deviceName, deviceKey.publicKey);
    const config: SyncConfig = { serverUrl: opts.serverUrl, token: creds.token, vaultId: creds.vaultId, deviceId: creds.deviceId, deviceName: opts.deviceName };
    await this.adopt(config, deviceKey, new Map(), false);
    await this.start(config);
  }

  /** Every device is gone: the 24-word phrase proves ownership and gives back the key. */
  async recoverWithPhrase(opts: { serverUrl: string; phrase: string; deviceName: string }) {
    const parsed = await phraseToKey(opts.phrase);
    if (!parsed.ok) throw new Error(parsed.error);
    const deviceKey = await generateDeviceKey();
    const creds = await api.recover(opts.serverUrl, (await recoveryAuth(parsed.key)).authSecret, opts.deviceName, deviceKey.publicKey);
    const config: SyncConfig = { serverUrl: opts.serverUrl, token: creds.token, vaultId: creds.vaultId, deviceId: creds.deviceId, deviceName: opts.deviceName };
    await this.adopt(config, deviceKey, new Map([[creds.epoch, parsed.key]]), false);
    await api.setAttestation(config, await attestDevice(parsed.key, creds.epoch, creds.deviceId, deviceKey.publicKey));
    await markAllDirty();
    await this.start(config);
  }

  /** Leave the vault. Clips stay readable on this device; it forgets the keys and stops syncing. */
  async disconnect() {
    this.stop();
    this.ring = new Map();
    this.deviceKey = null;
    for (const k of ["sync", "cursor", "keys", "deviceKey", "needsPhraseSave", "vaultKey", "joinKeys"]) await delMeta(k);
    this.set({ config: null, devices: [], pending: [], mySafetyCode: "", status: "local", message: "", lastSyncAt: null, epoch: 0, needsPhraseSave: false, slow: false });
  }

  private async start(config: SyncConfig) {
    this.stop();
    await this.loadSecrets();
    this.abort = new AbortController();
    const hasKey = this.ring.size > 0;
    this.set({
      config, pending: [], message: "",
      status: hasKey ? "idle" : this.deviceKey ? "waiting" : "error",
      mySafetyCode: !hasKey && this.deviceKey ? await safetyCode(this.deviceKey.publicKey) : "",
    });
    if (!hasKey && !this.deviceKey) {
      this.set({ message: "This device was set up with an older ClipVault version. Disconnect it and set it up again." });
      return;
    }
    window.addEventListener("online", this.onOnline);
    window.addEventListener("offline", this.onOffline);
    document.addEventListener("visibilitychange", this.onVisible);
    this.poll = setInterval(() => void this.syncNow(), hasKey ? POLL_MS : WAIT_POLL_MS);
    void this.listen(this.abort.signal);
    void this.syncNow();
  }

  private stop() {
    this.abort?.abort();
    clearInterval(this.poll);
    clearTimeout(this.debounce);
    window.removeEventListener("online", this.onOnline);
    window.removeEventListener("offline", this.onOffline);
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  private onOnline = () => void this.syncNow();
  private onOffline = () => this.set({ status: "offline", message: "You're offline. Changes will sync when you're back." });
  private onVisible = () => { if (document.visibilityState === "visible") void this.syncNow(); };

  // ----- syncing -----

  /** Call after any local change; waits a moment so quick edits go in one request. */
  syncSoon() {
    if (!this.snap.config) return;
    clearTimeout(this.debounce);
    this.debounce = setTimeout(() => void this.syncNow(), 400);
  }

  async syncNow() {
    const config = this.snap.config;
    if (!config || this.snap.status === "unauthorized") return;
    if (this.running) { this.rerun = true; return; }
    this.running = true;
    try {
      // No vault key yet: the only thing to do is check whether an existing device has sent it.
      if (this.ring.size === 0) {
        if (this.deviceKey) await this.tryReceiveKey(config);
        return;
      }
      this.set({ status: "syncing" });
      clearTimeout(this.slowTimer);
      this.slowTimer = setTimeout(() => { if (this.running && this.snap.status === "syncing") this.set({ slow: true }); }, SLOW_MS);
      this.uploadProblem = "";
      const { received, failed } = await this.runOnce(config);
      this.set({
        status: "idle",
        message: this.uploadProblem || (failed ? `${failed} clip${failed === 1 ? "" : "s"} couldn't be decrypted and ${failed === 1 ? "was" : "were"} skipped.` : ""),
        lastSyncAt: Date.now(),
        received: this.snap.received + received,
      });
      if (Date.now() - this.devicesFetchedAt > DEVICES_MS) void this.refreshDevices();
      void this.checkPending();
    } catch (err) {
      const e = err as api.ApiFail;
      if (err instanceof KeyMissing) this.set({ status: "error", message: "This device doesn't have the newest encryption key. Disconnect it and join again from another device." });
      else if (e.status === 401) this.set({ status: "unauthorized", message: "This device was removed from the vault. Reconnect to keep syncing." });
      else if (e.status === 0) this.set({ status: "offline", message: e.message });
      else this.set({ status: "error", message: e.message || "Sync failed." });
    } finally {
      this.running = false;
      clearTimeout(this.slowTimer);
      if (this.snap.slow) this.set({ slow: false });
      if (this.rerun) { this.rerun = false; void this.syncNow(); }
    }
  }

  /** One full push + pull. */
  private async runOnce(config: SyncConfig): Promise<{ received: number; failed: number }> {
    let cursor = (await getMeta<number>("cursor")) ?? 0;
    let received = 0;
    let failed = 0;
    const skip = new Set<string>(); // clips whose file can't be uploaded right now; they stay dirty and are retried next sync
    for (let page = 0; page < 200; page++) {
      const epoch = currentEpoch(this.ring);
      const key = this.ring.get(epoch)!;
      const dirty = (await getAllClips()).filter((c) => c.dirty && !skip.has(c.id)).slice(0, BATCH);
      // Files go up first: the server refuses a clip whose file it doesn't have yet.
      for (let i = dirty.length - 1; i >= 0; i--) {
        const why = await this.uploadFile(config, key, epoch, dirty[i]);
        if (why) { skip.add(dirty[i].id); dirty.splice(i, 1); this.uploadProblem = why; }
      }
      let res: Awaited<ReturnType<typeof api.syncRequest>>;
      try {
        res = await api.syncRequest(config, cursor, await Promise.all(dirty.map((c) => toWire(key, epoch, c))));
      } catch (err) {
        // The vault moved to a newer key while we were offline: fetch it, then send again sealed with it.
        if ((err as api.ApiFail).code === "key_changed") { await this.fetchKey(config, (err as api.ApiFail).epoch); continue; }
        throw err;
      }
      if (res.epoch > currentEpoch(this.ring)) await this.fetchKey(config, res.epoch);
      const opened = await openAll(this.ring, res.clips);
      failed += opened.failed;
      received += await mergeSyncResult(dirty, opened.clips);
      if (opened.clips.some((c) => c.deletedAt !== null)) void pruneBlobCache();
      cursor = res.cursor;
      await setMeta("cursor", cursor);
      if (!res.hasMore && dirty.length < BATCH) break;
    }
    void this.prefetchImages(config);
    return { received, failed };
  }

  // ----- files -----

  private uploadProblem = "";

  /** Send this clip's encrypted file if it hasn't gone up yet. Returns a reason string if it couldn't (network errors are thrown). */
  private async uploadFile(config: SyncConfig, key: CryptoKey, epoch: number, clip: Clip): Promise<string> {
    if (!clip.file || clip.deletedAt !== null) return "";
    const rec = await getBlobRecord(clip.file.id);
    if (!rec || rec.uploaded) return ""; // already on the server (or never downloaded here, so nothing to send)
    try {
      const bytes = new Uint8Array(await rec.data.arrayBuffer());
      await api.putBlob(config, clip.file.id, await encryptBlob(key, epoch, clip.file.id, bytes));
      await markBlobUploaded(clip.file.id);
      return "";
    } catch (e) {
      const err = e as api.ApiFail;
      if (err.status === 0 || err.status === 401 || err.status >= 500) throw e; // not the file's fault: stop and report
      return `“${clip.file.name}” couldn't be uploaded: ${err.message}`;
    }
  }

  /** Get a file's bytes: from this device if it has them, otherwise download and decrypt. */
  async fetchFile(clip: Clip): Promise<Blob> {
    if (!clip.file) throw new Error("This clip has no file.");
    const have = await getBlobRecord(clip.file.id);
    if (have) return have.data;
    const config = this.snap.config;
    if (!config || this.ring.size === 0) throw new Error("This file isn't on this device yet, and sync isn't connected.");
    const bytes = await decryptBlob(this.ring, clip.file.id, await api.getBlob(config, clip.file.id));
    const blob = new Blob([bytes], { type: clip.file.mime });
    await putDownloadedBlob(clip.file.id, blob);
    return blob;
  }

  /** Download small images in the background so their previews appear without a tap. */
  private async prefetchImages(config: SyncConfig) {
    if (!config || this.ring.size === 0) return;
    try {
      const have = await listBlobIds();
      const wanted = (await getAllClips())
        .filter((c) => c.deletedAt === null && c.kind === "IMAGE" && c.file && c.file.size <= AUTO_IMAGE_BYTES && !have.has(c.file.id))
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, AUTO_IMAGES_PER_SYNC);
      for (const c of wanted) await this.fetchFile(c).catch(() => undefined);
    } catch { /* previews are a nicety; failures show up when the person taps the clip */ }
  }

  async refreshDevices() {
    const config = this.snap.config;
    if (!config || this.ring.size === 0) return;
    try {
      const { devices } = await api.listDevices(config);
      this.devicesFetchedAt = Date.now();
      this.set({ devices });
      // Another device may have renamed this one; keep our saved name in step.
      const me = devices.find((d) => d.id === config.deviceId);
      if (me && me.name !== config.deviceName) {
        const next = { ...config, deviceName: me.name };
        await setMeta("sync", next);
        this.set({ config: next });
      }
    } catch { /* the next sync will surface real problems */ }
  }

  // ----- getting keys from other devices -----

  /** Fetch the wrapped key for a newer key version and add it to the ring. */
  private async fetchKey(config: SyncConfig, epoch: number) {
    if (!this.deviceKey) throw new KeyMissing();
    const res = await api.getHandoff(config, epoch);
    if (!res.ready) throw new KeyMissing();
    const got = await unwrapVaultKey(this.deviceKey, res.ephemeralPublicKey, res.wrapped).catch(() => { throw new KeyMissing(); });
    this.ring.set(got.epoch, got.key);
    await this.saveRing();
  }

  /** New device: has an approving device sent the key yet? */
  private async tryReceiveKey(config: SyncConfig) {
    const res = await api.getHandoff(config);
    if (!res.ready) { this.set({ status: "waiting" }); return; }
    try {
      const got = await unwrapVaultKey(this.deviceKey!, res.ephemeralPublicKey, res.wrapped);
      this.ring.set(got.epoch, got.key);
    } catch {
      clearInterval(this.poll);
      this.set({ status: "error", message: "Couldn't unlock the vault key. Disconnect this device and join again with a new code." });
      return;
    }
    await this.saveRing();
    await setMeta("cursor", 0);
    await markAllDirty(); // upload anything already saved on this device
    clearInterval(this.poll);
    this.poll = setInterval(() => void this.syncNow(), POLL_MS);
    this.set({ status: "idle", mySafetyCode: "", message: "" });
    this.rerun = true; // sync for real as soon as this round is over
  }

  // ----- adding devices (approval) -----

  /** Existing device: look for new devices waiting for approval. */
  async checkPending() {
    const config = this.snap.config;
    if (!config || this.ring.size === 0) return;
    try {
      const { pending } = await api.listPending(config);
      const withCodes = await Promise.all(pending.map(async (d) => ({ ...d, code: await safetyCode(d.publicKey) })));
      const same = withCodes.length === this.snap.pending.length && withCodes.every((d, i) => d.id === this.snap.pending[i].id);
      if (!same) this.set({ pending: withCodes });
    } catch { /* not critical */ }
  }

  /** Existing device: the person confirmed the safety codes match. Send the key, wrapped for that device only. */
  async approve(device: PendingDevice) {
    const config = this.snap.config;
    const key = this.currentKey();
    if (!config || !key) return;
    const epoch = currentEpoch(this.ring);
    const { ephemeralPublicKey, wrapped } = await wrapVaultKey(key, epoch, device.publicKey);
    const attestation = await attestDevice(key, epoch, device.id, device.publicKey); // vouches for this public key
    await api.sendHandoff(config, device.id, epoch, ephemeralPublicKey, wrapped, attestation);
    await this.checkPending();
    await this.refreshDevices();
  }

  /** Give a device a new name (this one or any other in the vault). */
  async renameDevice(id: string, name: string) {
    const config = this.snap.config;
    if (!config) return;
    const { name: saved } = await api.renameDevice(config, id, name);
    if (id === config.deviceId) {
      const next = { ...config, deviceName: saved };
      await setMeta("sync", next);
      this.set({ config: next });
    }
    await this.refreshDevices();
  }

  /** Existing device: the codes didn't match, or the person doesn't know this device. Remove it. */
  async reject(device: PendingDevice) {
    const config = this.snap.config;
    if (!config) return;
    await api.revokeDevice(config, device.id);
    await this.checkPending();
    await this.refreshDevices();
  }

  // ----- removing devices and rotating the key -----

  /**
   * Remove a device. With `rotate`, also switch the whole vault to a NEW key that the removed device never gets,
   * so even if it (or someone holding it) still has the old key, it can't read anything new.
   */
  async removeDevice(device: { id: string; name: string }, rotate: boolean) {
    const config = this.snap.config;
    if (!config) return;
    if (rotate) await this.rotateKey([device.id]);
    else await api.revokeDevice(config, device.id);
    await this.refreshDevices();
  }

  /** Move the vault to a new key (optionally removing devices at the same time). Every remaining device gets the new key. */
  async rotateKey(removeIds: string[] = []) {
    const config = this.snap.config;
    const key = this.currentKey();
    if (!config || !key || !this.deviceKey) throw new Error("This device can't change the key right now.");
    // Pull first: every clip must be on this device so it can re-encrypt it with the new key.
    if (!this.running) {
      this.running = true;
      try { await this.runOnce(config); } finally { this.running = false; }
    }
    const epoch = currentEpoch(this.ring);
    const { devices } = await api.listDevices(config);
    const plan = await prepareRotation({ key, epoch, selfId: config.deviceId, devices, removeIds });
    try {
      await api.rotateVault(config, { fromEpoch: epoch, revokeDeviceIds: removeIds, recoveryVerifier: plan.verifier, entries: plan.entries });
    } catch (e) {
      const code = (e as api.ApiFail).code;
      if (code === "key_changed" || code === "devices_changed") throw new Error("Something changed while this was happening (another device may have joined or changed the key). Nothing was changed. Please try again.");
      throw e;
    }
    this.ring.set(plan.newEpoch, plan.newKey);
    await this.saveRing();
    await setMeta("needsPhraseSave", true);
    this.set({ needsPhraseSave: true });
    await markAllDirty(); // every clip is re-sealed with the new key and uploaded
    this.syncSoon();
  }

  // ----- recovery phrase -----

  /** The 24 words for the current key. Show them, never store or copy them anywhere. */
  async getPhrase(): Promise<string[]> {
    const key = this.currentKey();
    if (!key) throw new Error("No key on this device yet.");
    return keyToPhrase(key);
  }

  /** Does this typed phrase match the key this device holds? (Checked locally; nothing is sent anywhere.) */
  async checkPhrase(text: string): Promise<{ ok: true } | { ok: false; error: string }> {
    const key = this.currentKey();
    const parsed = await phraseToKey(text);
    if (!parsed.ok) return parsed;
    const same = !!key && toHex(await exportVaultKey(key)) === toHex(await exportVaultKey(parsed.key));
    return same ? { ok: true } : { ok: false, error: "That phrase is valid but it's not the current one for this vault. If you changed the key recently, use the newest phrase." };
  }

  async confirmPhraseSaved() {
    await setMeta("needsPhraseSave", false);
    this.set({ needsPhraseSave: false });
  }

  // ----- deleting everything on the server -----

  /** Delete the vault and every synced clip from the server. Clips on this device stay here. */
  async deleteVaultEverywhere() {
    const config = this.snap.config;
    if (!config) return;
    await api.deleteVault(config);
    await this.disconnect();
  }

  // ----- live updates -----

  /** Keeps a connection open; the server pings it whenever something changes in the vault. */
  private async listen(signal: AbortSignal) {
    let delay = 1000;
    while (!signal.aborted) {
      const config = this.snap.config;
      if (!config) return;
      try {
        const res = await fetch(`${config.serverUrl}/api/events`, { headers: { Authorization: `Bearer ${config.token}` }, signal });
        if (res.status === 401) return; // syncNow reports this to the user
        if (!res.ok || !res.body) throw new Error("event stream failed");
        delay = 1000;
        this.syncSoon(); // we may have missed pings while disconnected
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let end: number;
          while ((end = buffer.indexOf("\n\n")) >= 0) {
            const block = buffer.slice(0, end);
            buffer = buffer.slice(end + 2);
            if (block.includes("event: change")) this.syncSoon();
          }
        }
      } catch {
        if (signal.aborted) return;
      }
      await sleep(delay, signal);
      delay = Math.min(delay * 2, 30_000);
    }
  }
}

const toHex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

// ---------- encrypt / decrypt at the edge ----------

/** Seal a local clip for upload. Deleted clips carry no payload at all. */
async function toWire(key: CryptoKey, epoch: number, c: Clip): Promise<WireClip> {
  const base = { id: c.id, deviceId: c.deviceId, createdAt: c.createdAt, updatedAt: c.updatedAt, deletedAt: c.deletedAt, blobId: c.file?.id ?? null };
  if (c.deletedAt !== null) return { ...base, payload: "" };
  return { ...base, payload: await encryptClip(key, epoch, c.id, { content: c.content, kind: c.kind, hash: c.hash, favorite: c.favorite, file: c.file }) };
}

/** Open what came from the server. A clip that fails to decrypt is skipped, never stored half-broken. */
async function openAll(ring: KeyRing, wire: WireClip[]): Promise<{ clips: ClipDTO[]; failed: number }> {
  const clips: ClipDTO[] = [];
  let failed = 0;
  for (const w of wire) {
    const base = { id: w.id, deviceId: w.deviceId, createdAt: w.createdAt, updatedAt: w.updatedAt, deletedAt: w.deletedAt };
    if (w.deletedAt !== null) { clips.push({ ...base, content: "", kind: "TEXT", hash: "", favorite: false }); continue; }
    try {
      clips.push({ ...base, ...(await decryptClip(ring, w.id, w.payload)) });
    } catch {
      failed++;
    }
  }
  return { clips, failed };
}

export const engine = new SyncEngine();
