/** Everything the UI can do to clips. Each change is saved locally first, then synced in the background. */
import { getAllClips, pruneBlobCache, putClip, putFileClip, putManyClips, updateClip } from "./storage.ts";
import { engine } from "./sync.ts";
import { hashText, kindOf, uuid } from "./lib/util.ts";
import { nextVersion } from "./lib/merge.ts";
import { writeClipboardText } from "./lib/clipboard.ts";
import type { Clip } from "./types.ts";

export const MAX_CLIP_BYTES = 256 * 1024;
/** Largest image or file. Encrypted it is a few bytes bigger; the server accepts up to 15 MB. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Formats every browser can show in an <img>. SVG is treated as a plain file on purpose. */
const PREVIEWABLE = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i;

export type AddResult = "added" | "bumped" | "unchanged";

/** Text that this app itself put on the clipboard, so auto-capture doesn't re-import it. */
let selfCopied = "";
export const wasCopiedByApp = (s: string) => s === selfCopied;

export async function addClip(content: string): Promise<AddResult> {
  if (!content.trim()) throw new Error("Add some text first.");
  if (new TextEncoder().encode(content).length > MAX_CLIP_BYTES) throw new Error("That clip is too large (256 KB max).");

  const hash = hashText(content);
  const live = (await getAllClips()).filter((c) => c.deletedAt === null).sort((a, b) => b.createdAt - a.createdAt);
  const existing = live.find((c) => c.hash === hash && c.content === content);

  if (existing) {
    // Same text copied again: move it to the top instead of storing a duplicate.
    if (existing.id === live[0].id) return "unchanged";
    const now = Date.now();
    await updateClip(existing.id, (c) => ({ ...c, createdAt: now, updatedAt: nextVersion(c.updatedAt, now), dirty: 1 }));
    engine.syncSoon();
    return "bumped";
  }

  const now = Date.now();
  const clip: Clip = {
    id: uuid(),
    content,
    kind: kindOf(content),
    hash,
    deviceId: engine.getSnapshot().config?.deviceId ?? "local",
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    favorite: false,
    dirty: 1,
  };
  await putClip(clip);
  engine.syncSoon();
  return "added";
}

/** Save an image or file as a clip. The bytes stay on this device until sync uploads them (encrypted). */
export async function addFileClip(file: File): Promise<void> {
  if (file.size === 0) throw new Error(`“${file.name || "That file"}” is empty.`);
  if (file.size > MAX_FILE_BYTES) throw new Error(`“${file.name}” is too large (${Math.round(MAX_FILE_BYTES / 1024 / 1024)} MB max).`);
  const mime = file.type || "application/octet-stream";
  const isImage = PREVIEWABLE.test(mime);
  const name = (file.name || (isImage ? "image" : "file")).replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").slice(0, 120);
  const id = uuid();
  const now = Date.now();
  await putFileClip(
    {
      id, content: name, kind: isImage ? "IMAGE" : "FILE", hash: hashText(`${id}:${file.size}`),
      deviceId: engine.getSnapshot().config?.deviceId ?? "local",
      createdAt: now, updatedAt: now, deletedAt: null, favorite: false, dirty: 1,
      file: { id, name, mime, size: file.size },
    },
    new Blob([file], { type: mime }),
  );
  engine.syncSoon();
}

/** Save a file that arrived as a pasted image or a downloaded blob, giving it a sensible name. */
export const addImageBlob = (blob: Blob) => addFileClip(new File([blob], `image-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.${(blob.type.split("/")[1] || "png").replace("jpeg", "jpg")}`, { type: blob.type }));

export async function setFavorite(id: string, favorite: boolean) {
  await updateClip(id, (c) => ({ ...c, favorite, updatedAt: nextVersion(c.updatedAt), dirty: 1 }));
  engine.syncSoon();
}

/** Deleting keeps an empty "tombstone" so the delete reaches your other devices. */
export async function deleteClip(id: string) {
  const now = Date.now();
  await updateClip(id, (c) => ({ ...c, content: "", deletedAt: now, updatedAt: nextVersion(c.updatedAt, now), dirty: 1 }));
  void pruneBlobCache(); // frees the stored file on this device; the server drops its copy when the delete syncs
  engine.syncSoon();
}

/** Put an image on the system clipboard (browsers only accept PNG there, so other formats are converted). */
export async function copyImage(blob: Blob) {
  const png = blob.type === "image/png" ? blob : await toPng(blob);
  await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
}

async function toPng(blob: Blob): Promise<Blob> {
  const bmp = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bmp.width;
  canvas.height = bmp.height;
  canvas.getContext("2d")!.drawImage(bmp, 0, 0);
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("Couldn't convert the image."))), "image/png"));
}

/** Save a file to the person's Downloads. */
export function downloadBlob(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Put text on the system clipboard. */
export async function copyToClipboard(text: string) {
  await writeClipboardText(text);
  selfCopied = text;
}

// ---------- history limit, clear, export / import ----------

/** Keep only the newest `limit` non-favorite clips; older ones are deleted (and the delete syncs). 0 = unlimited. */
export async function pruneHistory(limit: number): Promise<number> {
  if (!limit) return 0;
  const old = (await getAllClips())
    .filter((c) => c.deletedAt === null && !c.favorite)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(limit);
  if (!old.length) return 0;
  const now = Date.now();
  await putManyClips(old.map((c) => ({ ...c, content: "", deletedAt: now, updatedAt: nextVersion(c.updatedAt, now), dirty: 1 as const })));
  void pruneBlobCache();
  engine.syncSoon();
  return old.length;
}

/** Delete every clip (favorites too when `includeFavorites`). Synced devices get the deletes. */
export async function clearAll(includeFavorites: boolean): Promise<number> {
  const victims = (await getAllClips()).filter((c) => c.deletedAt === null && (includeFavorites || !c.favorite));
  const now = Date.now();
  await putManyClips(victims.map((c) => ({ ...c, content: "", deletedAt: now, updatedAt: nextVersion(c.updatedAt, now), dirty: 1 as const })));
  void pruneBlobCache();
  engine.syncSoon();
  return victims.length;
}

/** A plain JSON backup of your live clips. It is NOT encrypted: keep the file somewhere safe. */
export async function exportClips(): Promise<string> {
  const clips = (await getAllClips())
    .filter((c) => c.deletedAt === null && !c.file) // files aren't included (see Settings)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((c) => ({ content: c.content, kind: c.kind, favorite: c.favorite, createdAt: c.createdAt }));
  return JSON.stringify({ app: "clipvault", version: 1, exportedAt: Date.now(), clips }, null, 2);
}

/** Add clips from an export. Skips text you already have. Returns how many were added. */
export async function importClips(json: string): Promise<number> {
  let data: unknown;
  try { data = JSON.parse(json); } catch { throw new Error("That file isn't valid JSON."); }
  const list = (data as { app?: string; clips?: unknown }).clips;
  if ((data as { app?: string }).app !== "clipvault" || !Array.isArray(list)) throw new Error("That isn't a ClipVault export.");
  const have = new Set((await getAllClips()).filter((c) => c.deletedAt === null).map((c) => c.content));
  const deviceId = engine.getSnapshot().config?.deviceId ?? "local";
  const now = Date.now();
  const fresh: Clip[] = [];
  for (const raw of list.slice(0, 5000)) {
    const r = raw as { content?: unknown; favorite?: unknown; createdAt?: unknown };
    if (typeof r.content !== "string" || !r.content.trim() || have.has(r.content)) continue;
    if (new TextEncoder().encode(r.content).length > MAX_CLIP_BYTES) continue;
    have.add(r.content);
    const createdAt = typeof r.createdAt === "number" && r.createdAt > 0 && r.createdAt <= now ? r.createdAt : now;
    fresh.push({
      id: uuid(), content: r.content, kind: kindOf(r.content), hash: hashText(r.content), deviceId,
      createdAt, updatedAt: now, deletedAt: null, favorite: r.favorite === true, dirty: 1,
    });
  }
  await putManyClips(fresh);
  engine.syncSoon();
  return fresh.length;
}
