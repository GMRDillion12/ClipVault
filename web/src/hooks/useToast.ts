import { useCallback, useEffect, useRef, useState } from "react";

export function useToast(ms = 3500) {
  const [message, setMessage] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const clear = useCallback(() => setMessage(""), []);
  const show = useCallback((m: string) => {
    setMessage(m);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setMessage(""), ms);
  }, [ms]);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { message, show, clear };
}
