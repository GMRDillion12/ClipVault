import { useEffect, useState } from "react";
import { getLiveClips, onChange } from "../storage.ts";
import type { Clip } from "../types.ts";

/** Live list of clips; refreshes whenever storage changes (local edits, sync, other tabs). */
export function useClips() {
  const [clips, setClips] = useState<Clip[]>([]);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    const load = () =>
      getLiveClips()
        .then((c) => alive && setClips(c))
        .catch(() => alive && setError("Local storage could not be opened."));
    load().then(() => alive && setReady(true));
    const off = onChange(load);
    return () => { alive = false; off(); };
  }, []);

  return { clips, ready, error };
}
