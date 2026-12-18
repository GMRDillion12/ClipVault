import { useCallback, useEffect, useRef, useState } from "react";

export interface ToastAction { label: string; run: () => void }

export function useToast(ms = 3500) {
  const [message, setMessage] = useState("");
  const [action, setAction] = useState<ToastAction | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = useCallback(() => { setMessage(""); setAction(null); }, []);
  /** Show a message. Pass `action` for a button on it (e.g. Undo); `holdMs` keeps it up longer. */
  const show = useCallback((m: string, opts?: { action?: ToastAction; holdMs?: number }) => {
    setMessage(m);
    setAction(opts?.action ?? null);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => { setMessage(""); setAction(null); }, opts?.holdMs ?? ms);
  }, [ms]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { message, action, show, clear };
}
