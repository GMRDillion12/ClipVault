/** Small helpers for the installable-app (PWA) side of ClipVault. */

export const isStandalone = (): boolean =>
  window.matchMedia?.("(display-mode: standalone)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;

export type Platform = "ios-safari" | "ios-other" | "android" | "desktop";

export function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  const ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  if (ios) return /CriOS|FxiOS|EdgiOS|OPiOS/.test(ua) ? "ios-other" : "ios-safari";
  if (/Android/.test(ua)) return "android";
  return "desktop";
}

/**
 * Ask the browser not to clear ClipVault's storage when the device is low on space. This matters: your device's
 * encryption key and unsent clips live there. Returns true if protected.
 */
export async function protectStorage(): Promise<boolean> {
  try {
    if (!navigator.storage?.persist) return false;
    if (await navigator.storage.persisted()) return true;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

export async function storageIsProtected(): Promise<boolean> {
  try { return !!(await navigator.storage?.persisted?.()); } catch { return false; }
}

/**
 * Register the service worker (offline support). When a newer version of the app has been downloaded in the
 * background, `onUpdate` is called with a function that switches to it and reloads. We never swap it silently,
 * so a page that's open and in use never ends up half old, half new.
 */
let pending: (() => void) | null = null;
const listeners = new Set<(apply: () => void) => void>();
/** Be told when a newer version of the app is ready (also fires right away if one already is). Returns an unsubscribe. */
export function onUpdateReady(cb: (apply: () => void) => void): () => void {
  listeners.add(cb);
  if (pending) cb(pending);
  return () => listeners.delete(cb);
}

export function registerServiceWorker() {
  const onUpdate = (apply: () => void) => { pending = apply; listeners.forEach((l) => l(apply)); };
  if (!("serviceWorker" in navigator)) return;
  let reloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (reloading) return;
    reloading = true;
    location.reload();
  });
  const hadController = !!navigator.serviceWorker.controller;

  navigator.serviceWorker.register("/sw.js").then((reg) => {
    const offer = (worker: ServiceWorker) => onUpdate(() => worker.postMessage({ type: "SKIP_WAITING" }));
    // A new version might already be waiting from an earlier visit.
    if (reg.waiting && hadController) offer(reg.waiting);
    reg.addEventListener("updatefound", () => {
      const worker = reg.installing;
      if (!worker) return;
      worker.addEventListener("statechange", () => {
        if (worker.state === "installed" && navigator.serviceWorker.controller) offer(worker);
      });
    });
    // Look for a new version when the app is opened again, and every hour while it stays open.
    const check = () => { void reg.update().catch(() => {}); };
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") check(); });
    setInterval(check, 60 * 60 * 1000);
  }).catch(console.error);
}
