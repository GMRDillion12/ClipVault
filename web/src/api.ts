/** Talks to the ClipVault sync server. Every function throws ApiFail with a human-readable message. */
import type { DeviceInfo, SyncConfig, WireClip } from "./types.ts";

export class ApiFail extends Error {
  /** HTTP status, or 0 when the server couldn't be reached at all. */
  status: number;
  /** Machine-readable reason from the server, e.g. "key_changed". */
  code: string;
  /** For "key_changed": the vault's current key version. */
  epoch: number;
  constructor(status: number, message: string, extra: { code?: string; epoch?: number } = {}) {
    super(message);
    this.status = status;
    this.code = extra.code ?? "";
    this.epoch = extra.epoch ?? 0;
  }
}

async function call<T>(base: string, path: string, opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;

  let res: Response;
  try {
    res = await fetch(base + path, { method: opts.method ?? "GET", headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  } catch {
    throw new ApiFail(0, "Can't reach the server. Check the address and your connection.");
  }
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiFail(res.status, data?.error ?? `Server error (${res.status}).`, data ?? {});
  return data as T;
}

/** True if a ClipVault server answers at this address. */
export async function health(base: string): Promise<boolean> {
  try {
    const res = await fetch(base + "/api/health");
    return (await res.json()).ok === true;
  } catch {
    return false;
  }
}

export interface Credentials { vaultId: string; deviceId: string; token: string; epoch: number }

export const createVault = (base: string, deviceName: string, setupKey: string, publicKey: string, recoveryVerifier: string) =>
  call<Credentials>(base, "/api/vaults", { method: "POST", body: { deviceName, publicKey, recoveryVerifier }, headers: setupKey ? { "X-Setup-Key": setupKey } : {} });

export const recover = (base: string, authSecret: string, deviceName: string, publicKey: string) =>
  call<Credentials>(base, "/api/recover", { method: "POST", body: { authSecret, deviceName, publicKey } });

export const setAttestation = (c: SyncConfig, attestation: string) =>
  call<{ ok: true }>(c.serverUrl, "/api/devices/self/attestation", { method: "PUT", token: c.token, body: { attestation } });

export const rotateVault = (c: SyncConfig, body: { fromEpoch: number; revokeDeviceIds: string[]; recoveryVerifier: string; entries: unknown[] }) =>
  call<{ epoch: number }>(c.serverUrl, "/api/vault/rotate", { method: "POST", token: c.token, body });

export const deleteVault = (c: SyncConfig) => call<{ ok: true }>(c.serverUrl, "/api/vault", { method: "DELETE", token: c.token });

export const claimPairCode = (base: string, code: string, deviceName: string, publicKey: string) =>
  call<Credentials>(base, "/api/pair/claim", { method: "POST", body: { code, deviceName, publicKey } });

/** Devices waiting for the vault key (the server returns raw public keys; the app adds the safety code). */
export const listPending = (c: SyncConfig) =>
  call<{ pending: { id: string; name: string; publicKey: string }[] }>(c.serverUrl, "/api/pair/pending", { token: c.token });

export const sendHandoff = (c: SyncConfig, targetDeviceId: string, epoch: number, ephemeralPublicKey: string, wrapped: string, attestation: string) =>
  call<{ ok: true }>(c.serverUrl, "/api/pair/handoff", { method: "POST", token: c.token, body: { targetDeviceId, epoch, ephemeralPublicKey, wrapped, attestation } });

/** The newest vault key wrapped for this device, or the one for a specific key version. */
export const getHandoff = (c: SyncConfig, epoch?: number) =>
  call<{ ready: false } | { ready: true; epoch: number; fromDeviceId: string; ephemeralPublicKey: string; wrapped: string }>(
    c.serverUrl,
    "/api/pair/handoff" + (epoch === undefined ? "" : `?epoch=${epoch}`),
    { token: c.token },
  );

export const startPairing = (c: SyncConfig) => call<{ code: string; expiresAt: number }>(c.serverUrl, "/api/pair/start", { method: "POST", token: c.token });

export const listDevices = (c: SyncConfig) => call<{ devices: DeviceInfo[]; currentDeviceId: string }>(c.serverUrl, "/api/devices", { token: c.token });

export const revokeDevice = (c: SyncConfig, id: string) => call<{ ok: true }>(c.serverUrl, `/api/devices/${encodeURIComponent(id)}`, { method: "DELETE", token: c.token });

export const renameDevice = (c: SyncConfig, id: string, name: string) =>
  call<{ name: string }>(c.serverUrl, `/api/devices/${encodeURIComponent(id)}/name`, { method: "PUT", token: c.token, body: { name } });

export const syncRequest = (c: SyncConfig, since: number, clips: WireClip[]) =>
  call<{ cursor: number; clips: WireClip[]; hasMore: boolean; epoch: number }>(c.serverUrl, "/api/sync", { method: "POST", token: c.token, body: { since, clips } });

/** Upload an encrypted file. The server only ever sees scrambled bytes. */
export async function putBlob(c: SyncConfig, id: string, bytes: Uint8Array<ArrayBuffer>): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${c.serverUrl}/api/blobs/${encodeURIComponent(id)}`, {
      method: "PUT", headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/octet-stream" }, body: bytes,
    });
  } catch {
    throw new ApiFail(0, "Can't reach the server. Check the address and your connection.");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiFail(res.status, data?.error ?? `Upload failed (${res.status}).`, data ?? {});
  }
}

export async function getBlob(c: SyncConfig, id: string): Promise<Uint8Array<ArrayBuffer>> {
  let res: Response;
  try {
    res = await fetch(`${c.serverUrl}/api/blobs/${encodeURIComponent(id)}`, { headers: { Authorization: `Bearer ${c.token}` } });
  } catch {
    throw new ApiFail(0, "Can't reach the server. Check the address and your connection.");
  }
  if (!res.ok) {
    const data = await res.json().catch(() => null);
    throw new ApiFail(res.status, data?.error ?? `Download failed (${res.status}).`, data ?? {});
  }
  return new Uint8Array(await res.arrayBuffer());
}
