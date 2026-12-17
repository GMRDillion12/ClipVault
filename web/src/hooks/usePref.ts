import { useState } from "react";

/** A setting remembered in this browser (localStorage). Works even if storage is blocked. */
export function usePref<T>(key: string, fallback: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem("clipvault:" + key);
      return raw === null ? fallback : (JSON.parse(raw) as T);
    } catch {
      return fallback;
    }
  });
  const set = (v: T) => {
    setValue(v);
    try { localStorage.setItem("clipvault:" + key, JSON.stringify(v)); } catch { /* ignore */ }
  };
  return [value, set];
}
