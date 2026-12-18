import { useRef, useState } from "react";
import { ArrowDownToLine, ClipboardCopy, Paperclip } from "lucide-react";

interface Props {
  /** Return true if saved, so the box can clear itself. */
  onSave: (text: string) => Promise<boolean>;
  /** Images and files chosen, dropped or pasted. */
  onFiles: (files: File[]) => Promise<void>;
  /** Read whatever is on the system clipboard. */
  onImport: () => void;
}

/** The capture bar at the top of the clip list: a one-line box that opens up while you use it. */
export function QuickAdd({ onSave, onFiles, onImport }: Props) {
  const [draft, setDraft] = useState("");
  const [focused, setFocused] = useState(false);
  const [over, setOver] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const open = focused || draft.length > 0;

  async function save() {
    if (!draft.trim()) return;
    if (await onSave(draft)) setDraft("");
  }

  return (
    <div
      ref={box}
      className={"quickadd" + (open ? " open" : "") + (over ? " dropping" : "")}
      onFocus={(e) => { if (e.target instanceof HTMLTextAreaElement) setFocused(true); }} // not the icon buttons, or they vanish before the tap lands
      onBlur={(e) => { if (!box.current?.contains(e.relatedTarget as Node)) setFocused(false); }}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { setOver(false); if (e.dataTransfer.files.length) { e.preventDefault(); void onFiles([...e.dataTransfer.files]); } }}
    >
      <div className="row">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void save(); } }}
          onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); void onFiles([...e.clipboardData.files]); } }}
          placeholder="Paste or type a clip, or drop a file…"
          aria-label="New clip"
          rows={1}
        />
        {!open && (
          <span className="miniicons">
            <button className="mini" onClick={onImport} aria-label="Import from clipboard" title="Import what's on your clipboard"><ClipboardCopy /></button>
            <button className="mini" onClick={() => pick.current?.click()} aria-label="Attach a file" title="Attach a file"><Paperclip /></button>
          </span>
        )}
      </div>
      <div className="qaactions">
        <button className="ghost" type="button" onClick={onImport} aria-label="Import clipboard" title="Import what's on your clipboard"><ClipboardCopy size={15} /> <span className="lbl">Import clipboard</span></button>
        <button className="ghost" type="button" onClick={() => pick.current?.click()} aria-label="Attach a file" title="Attach a file"><Paperclip size={15} /> <span className="lbl">Attach</span></button>
        <span className="grow" />
        <small>{draft.length ? `${draft.length} characters · Ctrl+Enter` : "Ctrl+V anywhere also saves"}</small>
        <button className="primary save" type="button" onClick={save} disabled={!draft.trim()}>Save clip <ArrowDownToLine /></button>
      </div>
      <input ref={pick} type="file" multiple hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; if (f.length) void onFiles(f); }} />
    </div>
  );
}
