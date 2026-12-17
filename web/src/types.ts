export type ClipKind = "TEXT" | "LINK" | "CODE" | "IMAGE" | "FILE";

/** An attached file (or image). The bytes are stored and sent separately, encrypted, under `id`. */
export interface FileMeta {
  /** Also the id of the encrypted file on the server. */
  id: string;
  name: string;
  mime: string;
  size: number;
}

/** A clip as stored on this device. Same shape the server uses, plus `dirty`. */
export interface Clip {
  id: string;
  content: string;
  kind: ClipKind;
  /** Quick fingerprint of the content, used to spot duplicates. Not a security hash. */
  hash: string;
  /** Which device last wrote this clip ("local" until this device is paired). */
  deviceId: string;
  createdAt: number;
  /** Changes on every edit; the newest updatedAt wins when devices disagree. */
  updatedAt: number;
  /** Set when deleted. Deleted clips are kept as empty "tombstones" so the delete can sync. */
  deletedAt: number | null;
  favorite: boolean;
  /** Set for IMAGE and FILE clips; `content` then holds the file name (so search works). */
  file?: FileMeta;
  /** 1 = has changes the server hasn't seen yet. */
  dirty: 0 | 1;
}

/** A clip in readable form (what's stored locally, minus `dirty`). Never sent to the server as-is. */
export type ClipDTO = Omit<Clip, "dirty">;

/** A clip as it travels to / from the server: the text, kind, hash and favorite are sealed inside `payload`. */
export interface WireClip {
  id: string;
  payload: string; // "" for deleted clips
  deviceId: string;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  /** Plain id of the attached encrypted file, so the server can delete it when the clip is deleted. */
  blobId?: string | null;
}

/** A device that joined with a pair code and is waiting for the vault key. */
export interface PendingDevice {
  id: string;
  name: string;
  publicKey: string;
  /** 12-digit safety code computed from publicKey; must match what the new device shows. */
  code: string;
}

export interface DeviceInfo {
  id: string;
  name: string;
  createdAt: number;
  lastSeen: number | null;
  /** This device's public key, and the vault-key MAC that vouches for it (used to check the server isn't lying). */
  publicKey: string;
  attestation: string | null;
}

export interface SyncConfig {
  serverUrl: string;
  token: string;
  vaultId: string;
  deviceId: string;
  deviceName: string;
}
