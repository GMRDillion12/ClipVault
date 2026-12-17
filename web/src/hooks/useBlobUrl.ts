import { useEffect, useState } from "react";
import { getBlobRecord, onChange } from "../storage.ts";
import type { Clip } from "../types.ts";

/** A preview URL for an image clip, once its bytes are on this device (null until then). */
export function useBlobUrl(clip: Clip): string | null {
  const [url, setUrl] = useState<string | null>(null);
  const id = clip.kind === "IMAGE" ? clip.file?.id : undefined;

  useEffect(() => {
    if (!id) return;
    let alive = true;
    let current: string | null = null;
    const load = async () => {
      if (current) return; // already showing
      const rec = await getBlobRecord(id).catch(() => undefined);
      if (!alive || !rec) return;
      current = URL.createObjectURL(rec.data);
      setUrl(current);
    };
    void load();
    const off = onChange(() => void load()); // the background download finishing triggers this
    return () => { alive = false; off(); if (current) URL.revokeObjectURL(current); setUrl(null); };
  }, [id]);

  return url;
}
