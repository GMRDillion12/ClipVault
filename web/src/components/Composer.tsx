import { useRef, useState } from "react";
import { ArrowDownToLine, Paperclip, X } from "lucide-react";

interface Props {
  onClose: () => void;
  /** Return true if saved, so the box can clear itself. */
  onSave: (text: string) => Promise<boolean>;
  /** Images and files chosen, dropped or pasted. */
  onFiles: (files: File[]) => Promise<void>;
}

export function Composer({ onClose, onSave, onFiles }: Props) {
  const [draft, setDraft] = useState("");
  const [over, setOver] = useState(false);
  const pick = useRef<HTMLInputElement>(null);
  return (
    <section
      className={"composer" + (over ? " dropping" : "")}
      onDragOver={(e) => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setOver(true); } }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => { setOver(false); if (e.dataTransfer.files.length) { e.preventDefault(); void onFiles([...e.dataTransfer.files]); } }}
    >
      <div className="composehead">
        <div>
          <b>Save a new clip</b>
          <p>Paste or type something you want to keep.</p>
        </div>
        <button onClick={onClose} aria-label="Close"><X /></button>
      </div>
      <textarea
        autoFocus value={draft} onChange={(e) => setDraft(e.target.value)}
        onPaste={(e) => { if (e.clipboardData.files.length) { e.preventDefault(); void onFiles([...e.clipboardData.files]); } }}
        placeholder="Paste text, a link, or code here. You can also paste or drop an image or file."
      />
      <div className="composebottom">
        <span>
          {draft.length} characters
          <button className="ghost" type="button" onClick={() => pick.current?.click()}><Paperclip size={14} /> Attach</button>
          <input ref={pick} type="file" multiple hidden onChange={(e) => { const f = [...(e.target.files ?? [])]; e.target.value = ""; if (f.length) void onFiles(f); }} />
        </span>
        <button className="primary" onClick={async () => { if (await onSave(draft)) setDraft(""); }}>
          Save clip <ArrowDownToLine />
        </button>
      </div>
    </section>
  );
}
