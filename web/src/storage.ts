/**
 * Local storage (IndexedDB). Two stores:
 *  - "clips": every clip on this device, including deleted ones (as tombstones) until the server has seen the delete
 *  - "meta":  small key/value settings (sync login, sync cursor)
 *  - "blobs":  the bytes of image / file clips that are on this device ({id, data, uploaded})
 * Version 1 (the starter) only had clips with {id, content, kind, createdAt, favorite}; upgrade fills in the rest.
 */
import type { Clip, ClipDTO } from "./types.ts";
import { resolveClip } from "./lib/merge.ts";
import { hashText } from "./lib/util.ts";

const DB_NAME = "clipvault-local";
const DB_VERSION = 3;

// ---------- change notifications (this tab + other tabs) ----------
const listeners = new Set<() => void>();
const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("clipvault") : null;
channel?.addEventListener("message", () => listeners.forEach((f) => f()));

export function onChange(cb: () => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
function notify() {
  listeners.forEach((f) => f());
  channel?.postMessage("changed");
}

// ---------- opening the database ----------
let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = req.result;
      const tx = req.transaction!;
      if (!db.objectStoreNames.contains("clips")) db.createObjectStore("clips", { keyPath: "id" });
      if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
      if (!db.objectStoreNames.contains("blobs")) db.createObjectStore("blobs", { keyPath: "id" });
      if (event.oldVersion === 1) upgradeV1Clips(tx.objectStore("clips"));
    };
    req.onsuccess = () => {
      req.result.onversionchange = () => { req.result.close(); dbPromise = null; };
      resolve(req.result);
    };
    req.onerror = () => { dbPromise = null; reject(req.error); };
  });
  return dbPromise;
}

/** Give starter-version clips the new fields and mark them to upload on first sync. */
function upgradeV1Clips(store: IDBObjectStore) {
  store.openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
    if (!cursor) return;
    const old = cursor.value;
    const upgraded: Clip = {
      id: old.id,
      content: old.content,
      kind: old.kind,
      hash: hashText(old.content),
      deviceId: "local",
      createdAt: old.createdAt,
      updatedAt: old.createdAt,
      deletedAt: null,
      favorite: !!old.favorite,
      dirty: 1,
    };
    cursor.update(upgraded);
    cursor.continue();
  };
}

const done = <T>(req: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });

const finished = (tx: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });

// ---------- clips ----------

/** Everything, including tombstones. The sync engine needs these. */
export async function getAllClips(): Promise<Clip[]> {
  const db = await openDb();
  return done(db.transaction("clips").objectStore("clips").getAll() as IDBRequest<Clip[]>);
}

/** What the UI shows: not deleted, newest first. */
export async function getLiveClips(): Promise<Clip[]> {
  return (await getAllClips()).filter((c) => c.deletedAt === null).sort((a, b) => b.createdAt - a.createdAt);
}

export async function putClip(clip: Clip): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("clips", "readwrite");
  tx.objectStore("clips").put(clip);
  await finished(tx);
  notify();
}

/** Save many clips in one transaction (used by import). */
export async function putManyClips(clips: Clip[]): Promise<void> {
  if (!clips.length) return;
  const db = await openDb();
  const tx = db.transaction("clips", "readwrite");
  for (const c of clips) tx.objectStore("clips").put(c);
  await finished(tx);
  notify();
}

/** Read-modify-write one clip atomically. Return null/undefined from `change` to leave it alone. */
export async function updateClip(id: string, change: (c: Clip) => Clip | null | undefined): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("clips", "readwrite");
  const store = tx.objectStore("clips");
  store.get(id).onsuccess = (e) => {
    const current = (e.target as IDBRequest<Clip | undefined>).result;
    const next = current && change(current);
    if (next) store.put(next);
  };
  await finished(tx);
  notify();
}

/** After connecting to a vault: make sure every existing clip gets uploaded. */
export async function markAllDirty(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("clips", "readwrite");
  const store = tx.objectStore("clips");
  store.openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
    if (!cursor) return;
    cursor.update({ ...cursor.value, dirty: 1 });
    cursor.continue();
  };
  await finished(tx);
}

/**
 * Apply a sync response in ONE transaction, so edits made while the request was in flight can't be lost.
 * Returns how many brand-new clips arrived from other devices.
 */
export async function mergeSyncResult(pushed: Clip[], remote: ClipDTO[]): Promise<number> {
  const pushedVersion = new Map(pushed.map((c) => [c.id, c.updatedAt]));
  const remoteById = new Map(remote.map((c) => [c.id, c]));
  const ids = new Set([...pushedVersion.keys(), ...remoteById.keys()]);

  const db = await openDb();
  const tx = db.transaction("clips", "readwrite");
  const store = tx.objectStore("clips");
  let arrived = 0;

  for (const id of ids) {
    store.get(id).onsuccess = (e) => {
      const local = (e.target as IDBRequest<Clip | undefined>).result;
      const remoteClip = remoteById.get(id);
      const next = resolveClip(local, pushedVersion.get(id), remoteClip);
      if (!next) return;
      if (!local && remoteClip && remoteClip.deletedAt === null) arrived++;
      store.put(next);
    };
  }
  await finished(tx);
  if (ids.size) notify();
  return arrived;
}

// ---------- files (the bytes of IMAGE / FILE clips) ----------

/** `uploaded` 0 = this device made it and still has to send it (encrypted) to the server. */
export interface BlobRecord { id: string; data: Blob; uploaded: 0 | 1 }

/** Save a new file clip and its bytes together, so a cleanup can never see one without the other. */
export async function putFileClip(clip: Clip, data: Blob): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["clips", "blobs"], "readwrite");
  tx.objectStore("clips").put(clip);
  tx.objectStore("blobs").put({ id: clip.file!.id, data, uploaded: 0 } satisfies BlobRecord);
  await finished(tx);
  notify();
}

export async function getBlobRecord(id: string): Promise<BlobRecord | undefined> {
  const db = await openDb();
  return done(db.transaction("blobs").objectStore("blobs").get(id) as IDBRequest<BlobRecord | undefined>);
}

/** Keep a file downloaded from the server (already uploaded, so it's never sent back). */
export async function putDownloadedBlob(id: string, data: Blob): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("blobs", "readwrite");
  const store = tx.objectStore("blobs");
  store.get(id).onsuccess = (e) => { if (!(e.target as IDBRequest).result) store.put({ id, data, uploaded: 1 } satisfies BlobRecord); };
  await finished(tx);
  notify();
}

export async function markBlobUploaded(id: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("blobs", "readwrite");
  const store = tx.objectStore("blobs");
  store.get(id).onsuccess = (e) => {
    const r = (e.target as IDBRequest<BlobRecord | undefined>).result;
    if (r) store.put({ ...r, uploaded: 1 });
  };
  await finished(tx);
}

/** Ids of every file stored on this device. */
export async function listBlobIds(): Promise<Set<string>> {
  const db = await openDb();
  return new Set(await done(db.transaction("blobs").objectStore("blobs").getAllKeys() as IDBRequest<string[]>));
}

/** Free space: drop stored files that no live clip uses any more (deleted or removed by another device). */
export async function pruneBlobCache(): Promise<void> {
  const db = await openDb();
  const tx = db.transaction(["clips", "blobs"], "readwrite");
  const wanted = new Set<string>();
  tx.objectStore("clips").openCursor().onsuccess = (e) => {
    const cursor = (e.target as IDBRequest<IDBCursorWithValue | null>).result;
    if (cursor) {
      const c = cursor.value as Clip;
      if (c.deletedAt === null && c.file) wanted.add(c.file.id);
      cursor.continue();
      return;
    }
    const blobs = tx.objectStore("blobs");
    blobs.openKeyCursor().onsuccess = (ev) => {
      const k = (ev.target as IDBRequest<IDBCursor | null>).result;
      if (!k) return;
      if (!wanted.has(k.primaryKey as string)) blobs.delete(k.primaryKey);
      k.continue();
    };
  };
  await finished(tx);
}

// ---------- meta ----------

export async function getMeta<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  return done(db.transaction("meta").objectStore("meta").get(key) as IDBRequest<T | undefined>);
}

export async function setMeta(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("meta", "readwrite");
  tx.objectStore("meta").put(value, key);
  await finished(tx);
}

export async function delMeta(key: string): Promise<void> {
  const db = await openDb();
  const tx = db.transaction("meta", "readwrite");
  tx.objectStore("meta").delete(key);
  await finished(tx);
}
