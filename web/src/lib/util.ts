import type { ClipKind } from "../types.ts";

/** UUID v4. `crypto.randomUUID` only exists on HTTPS/localhost, so build it from getRandomValues. */
export function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** Fast 53-bit text fingerprint (cyrb53). Works on plain-HTTP pages, unlike crypto.subtle. */
export function hashText(str: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + "-" + str.length.toString(36);
}

export function kindOf(s: string): ClipKind {
  if (/^https?:\/\//i.test(s.trim())) return "LINK";
  if (s.includes("\n") || /[{};]|=>/.test(s)) return "CODE";
  return "TEXT";
}

export function timeAgo(ms: number, now = Date.now()): string {
  const m = Math.floor((now - ms) / 60000);
  if (m < 1) return "Just now";
  if (m < 60) return `${m}m ago`;
  if (m < 1440) return `${Math.floor(m / 60)}h ago`;
  return `${Math.floor(m / 1440)}d ago`;
}

/** A friendly default like "Chrome on Android" for the device-name box. */
export function guessDeviceName(): string {
  const ua = navigator.userAgent;
  const os = /Android/i.test(ua) ? "Android" : /iPhone|iPad|iPod/i.test(ua) ? "iOS" : /Windows/i.test(ua) ? "Windows" : /Mac OS X/i.test(ua) ? "Mac" : /Linux/i.test(ua) ? "Linux" : "Device";
  const browser = /Edg\//.test(ua) ? "Edge" : /OPR\//.test(ua) ? "Opera" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  return `${browser} on ${os}`;
}

/** "example.com:8787" -> "https://example.com:8787"; localhost and LAN addresses default to http. */
export function normalizeServerUrl(input: string): string {
  let s = input.trim().replace(/\/+$/, "");
  if (!s) return "";
  if (!/^https?:\/\//i.test(s)) {
    const local = /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(s);
    s = (local ? "http://" : "https://") + s;
  }
  return s;
}

export const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); resolve(); }, { once: true });
  });

/** Reads a ClipVault pair link (what the QR code holds): https://app/?pair=CODE&server=URL */
export function parsePairLink(text: string): { code: string; server: string } | null {
  try {
    const url = new URL(text.trim());
    const code = url.searchParams.get("pair");
    if (!code || !/^[A-Za-z0-9-]{6,12}$/.test(code)) return null;
    return { code: code.toUpperCase(), server: url.searchParams.get("server") ?? "" };
  } catch {
    return null;
  }
}
