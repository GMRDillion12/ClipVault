import { useEffect } from "react";
import { addClip, wasCopiedByApp } from "../clips.ts";
import { canReadClipboard, readClipboardText } from "../lib/clipboard.ts";

/**
 * Browsers can't watch the clipboard in the background. The closest thing: when you come back
 * to ClipVault (tab gets focus), read the clipboard once and save it if it's new.
 * Chrome/Edge ask for permission once. Safari and Firefox may refuse; manual import still works.
 */
export function useClipboardCapture(enabled: boolean, onCaptured: (text: string) => void) {
  useEffect(() => {
    if (!enabled || !canReadClipboard()) return;
    let last = "";
    let busy = false;

    const capture = async () => {
      if (busy || document.visibilityState !== "visible" || !document.hasFocus()) return;
      busy = true;
      try {
        const text = await readClipboardText();
        if (!text.trim() || text === last || wasCopiedByApp(text)) return;
        last = text;
        if ((await addClip(text)) === "added") onCaptured(text);
      } catch {
        /* permission denied, empty clipboard or too large: stay quiet */
      } finally {
        busy = false;
      }
    };

    void capture();
    window.addEventListener("focus", capture);
    document.addEventListener("visibilitychange", capture);
    return () => {
      window.removeEventListener("focus", capture);
      document.removeEventListener("visibilitychange", capture);
    };
  }, [enabled, onCaptured]);
}
