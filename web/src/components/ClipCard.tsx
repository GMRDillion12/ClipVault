import { useEffect, useRef, useState, type CSSProperties } from "react";
import { Check, Code2, Copy, Download, ExternalLink, File as FileIcon, FileText, Heart, Image as ImageIcon, Laptop, Link2, Trash2 } from "lucide-react";
import { timeAgo } from "../lib/util.ts";
import { useBlobUrl } from "../hooks/useBlobUrl.ts";
import { engine } from "../sync.ts";
import { copyImage, downloadBlob } from "../clips.ts";
import { Lightbox } from "./Lightbox.tsx";
import type { Clip } from "../types.ts";

interface Props {
  clip: Clip;
  /** Position in the list, used to stagger the entrance animation. */
  index: number;
  /** Name of the device this clip came from; undefined for this device. */
  from?: string;
  /** Copy text to the clipboard. Resolves true if it worked. */
  onCopy: (text: string) => Promise<boolean>;
  onFavorite: (clip: Clip) => void;
  onDelete: (clip: Clip) => void;
  notify: (message: string) => void;
  /** True when this device syncs, so unsynced clips can say so. */
  syncing: boolean;
}

const size = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function hostOf(url: string): string {
  try { return new URL(url.trim()).hostname.replace(/^www\./, ""); } catch { return ""; }
}

export function ClipCard({ clip, index, from, onCopy, onFavorite, onDelete, notify, syncing }: Props) {
  const Icon = clip.kind === "LINK" ? Link2 : clip.kind === "CODE" ? Code2 : clip.kind === "IMAGE" ? ImageIcon : clip.kind === "FILE" ? FileIcon : FileText;
  const preview = useBlobUrl(clip);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false); // "Copied" confirmation
  const [leaving, setLeaving] = useState(false);
  const [viewing, setViewing] = useState(false);
  const [fetched, setFetched] = useState<string | null>(null); // full image fetched on demand if it hasn't downloaded yet
  useEffect(() => () => { if (fetched) URL.revokeObjectURL(fetched); }, [fetched]);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);
  const file = clip.file;
  useEffect(() => () => timers.current.forEach(clearTimeout), []);

  const flash = () => {
    setDone(true);
    timers.current.push(setTimeout(() => setDone(false), 1600));
  };

  async function copyText() {
    if (await onCopy(clip.content)) flash();
  }

  async function run(action: (blob: Blob) => Promise<void>, ok?: () => void) {
    if (!file) return;
    setBusy(true);
    try { await action(await engine.fetchFile(clip)); ok?.(); }
    catch (e) { notify(e instanceof Error && e.message ? e.message : "Couldn't get that file."); }
    finally { setBusy(false); }
  }

  async function view() {
    if (preview) { setViewing(true); return; }
    if (!file) return;
    setBusy(true);
    try { setFetched(URL.createObjectURL(await engine.fetchFile(clip))); setViewing(true); }
    catch (e) { notify(e instanceof Error && e.message ? e.message : "Couldn't load that image."); }
    finally { setBusy(false); }
  }

  function remove() {
    setLeaving(true); // let the exit animation play, then actually delete
    timers.current.push(setTimeout(() => onDelete(clip), 240));
  }

  const host = clip.kind === "LINK" ? hostOf(clip.content) : "";

  return (
    <article className={`clip k-${clip.kind.toLowerCase()}${leaving ? " leaving" : ""}${done ? " copied" : ""}`} style={{ "--i": Math.min(index, 12) } as CSSProperties}>
      <div className="cliptop">
        <span className={"kind " + clip.kind.toLowerCase()}><Icon /></span>
        <small>{clip.kind}</small>
        <div className="spacer" />
        {clip.kind === "LINK" && (
          <a className="openlink" href={clip.content.trim()} target="_blank" rel="noopener noreferrer" aria-label="Open link"><ExternalLink /></a>
        )}
        <button className={clip.favorite ? "fav on" : "fav"} onClick={() => onFavorite(clip)} aria-label={clip.favorite ? "Remove from favorites" : "Add to favorites"} aria-pressed={clip.favorite}>
          <Heart fill={clip.favorite ? "currentColor" : "none"} />
        </button>
        <button className="delete" onClick={remove} aria-label="Delete">
          <Trash2 />
        </button>
      </div>
      {file ? (
        <div className="filebody">
          {clip.kind === "IMAGE" ? (
            <button className="thumbbtn" onClick={() => void view()} aria-label={`View ${file.name} full size`} title="View full size">
              {preview ? <img className="thumb" src={preview} alt="" loading="lazy" /> : <div className="thumb ph"><ImageIcon /></div>}
            </button>
          ) : null}
          <p className="clipcontent filename">{file.name}</p>
          <small className="muted">{file.mime.split("/")[1] || file.mime} · {size(file.size)}</small>
        </div>
      ) : (
        <div className="clipbody" onClick={copyText} role="button" tabIndex={0} aria-label="Copy this clip" onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); void copyText(); } }}>
          {host && <p className="linkhost">{host}</p>}
          <p className="clipcontent">{clip.content}</p>
        </div>
      )}
      <div className="clipbottom">
        <span>
          {timeAgo(clip.createdAt)}
          {from && <span className="fromdevice"><Laptop size={11} /> {from}</span>}
          {syncing && clip.dirty === 1 && <span className="pending" title="Not synced yet"> · syncing</span>}
        </span>
        {file ? (
          <span className="btnrow">
            {clip.kind === "IMAGE" && (
              <button className={"copybtn" + (done ? " done" : "")} disabled={busy} onClick={() => run((b) => copyImage(b), flash)}>
                {done ? <Check /> : <Copy />} {done ? "Copied" : "Copy"}
              </button>
            )}
            <button className="copybtn" disabled={busy} onClick={() => run(async (b) => downloadBlob(b, file.name))}><Download /> {busy ? "…" : "Save"}</button>
          </span>
        ) : (
          <button className={"copybtn" + (done ? " done" : "")} onClick={copyText}>
            {done ? <Check /> : <Copy />} {done ? "Copied" : "Copy"}
          </button>
        )}
      </div>
      {viewing && (preview || fetched) && (
        <Lightbox src={(preview || fetched)!} name={file?.name ?? "Image"} meta={file ? `${file.mime.split("/")[1] || file.mime} · ${size(file.size)}` : undefined}
          onSave={file ? () => void run(async (b) => downloadBlob(b, file.name)) : undefined} onClose={() => setViewing(false)} />
      )}
    </article>
  );
}
