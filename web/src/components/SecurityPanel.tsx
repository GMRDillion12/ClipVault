import { useState, type CSSProperties } from "react";
import { AlertTriangle, KeyRound, ShieldCheck, Trash2 } from "lucide-react";
import { engine, type SyncSnapshot } from "../sync.ts";

/**
 * The 24 recovery words. Deliberately no "copy" button: ClipVault is a clipboard manager,
 * so a copied phrase would be saved into the very history that syncs to the server's clip list.
 * Write it on paper.
 */
export function PhraseDialog({ onClose, notify, mustConfirm }: { onClose: () => void; notify: (m: string) => void; mustConfirm: boolean }) {
  const [words, setWords] = useState<string[] | null>(null);
  const [error, setError] = useState("");

  async function reveal() {
    try { setWords(await engine.getPhrase()); } catch (e) { setError((e as Error).message); }
  }
  async function done() {
    if (mustConfirm) { await engine.confirmPhraseSaved(); notify("Recovery phrase saved."); }
    onClose();
  }

  return (
    <div className="modalback">
      <div className="modal wide" role="dialog" aria-modal="true" aria-label="Recovery phrase">
        <span className="modalicon"><KeyRound /></span>
        <h3>Your recovery phrase</h3>
        <p>
          If you ever lose <b>all</b> your devices, these 24 words are the only way back into your vault.
          Anyone who has them can read your clips, so keep them private. Write them on paper, in order.
        </p>
        {words ? (
          <ol className="phrase">{words.map((w, i) => <li key={i} style={{ "--i": i } as CSSProperties}><em>{i + 1}</em>{w}</li>)}</ol>
        ) : (
          <button className="ghost" onClick={reveal}>Show my 24 words</button>
        )}
        {error && <p className="formerror">{error}</p>}
        <p className="hint">Don't screenshot or copy them. There's no copy button on purpose, because ClipVault would sync the copy.</p>
        <div className="modalbtns">
          {!mustConfirm && <button className="ghost" onClick={onClose}>Close</button>}
          {(words || !mustConfirm) && mustConfirm && <button className="primary" onClick={done}>I've written them down</button>}
        </div>
      </div>
    </div>
  );
}

/** Type the phrase back to prove the paper copy is right. Checked on this device only. */
function TestPhrase({ onClose }: { onClose: () => void }) {
  const [text, setText] = useState("");
  const [result, setResult] = useState<{ ok: boolean; msg: string } | null>(null);
  async function check() {
    const r = await engine.checkPhrase(text);
    setResult(r.ok ? { ok: true, msg: "Perfect. That phrase unlocks this vault." } : { ok: false, msg: r.error });
    if (r.ok) setText("");
  }
  return (
    <div className="modalback">
      <div className="modal wide" role="dialog" aria-modal="true" aria-label="Test recovery phrase">
        <span className="modalicon"><ShieldCheck /></span>
        <h3>Test your phrase</h3>
        <p>Type the 24 words from your paper copy. Nothing is sent anywhere; it's compared on this device.</p>
        <textarea className="phrasebox" rows={4} value={text} onChange={(e) => { setText(e.target.value); setResult(null); }} autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        {result && <p className={result.ok ? "okmsg" : "formerror"}>{result.msg}</p>}
        <div className="modalbtns">
          <button className="ghost" onClick={onClose}>Close</button>
          <button className="primary" onClick={check} disabled={!text.trim()}>Check</button>
        </div>
      </div>
    </div>
  );
}

/** Remove a device, with the choice to also change the vault key. */
export function RemoveDialog({ device, onClose, notify }: { device: { id: string; name: string }; onClose: () => void; notify: (m: string) => void }) {
  const [busy, setBusy] = useState(false);
  async function run(rotate: boolean) {
    setBusy(true);
    try {
      await engine.removeDevice(device, rotate);
      notify(rotate ? `${device.name} removed and the key changed. Save your new recovery phrase.` : `${device.name} removed.`);
      onClose();
    } catch (e) {
      notify((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <div className="modalback">
      <div className="modal" role="dialog" aria-modal="true" aria-label="Remove device">
        <span className="modalicon"><Trash2 /></span>
        <h3>Remove “{device.name}”?</h3>
        <p>It will stop syncing. But it already holds the current encryption key, so it could still read anything it already downloaded.</p>
        <p><b>Changing the key</b> locks it out of everything new: ClipVault makes a new key, gives it to your other devices, and re-encrypts your clips. Choose this if the device was lost or stolen.</p>
        <div className="stack">
          <button className="primary" disabled={busy} onClick={() => run(true)}>{busy ? "Working…" : "Remove and change key (recommended)"}</button>
          <button className="ghost" disabled={busy} onClick={() => run(false)}>Just remove</button>
          <button className="ghost" disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </div>
    </div>
  );
}

/** Security panel on the Devices page. */
export function SecurityPanel({ sync, notify }: { sync: SyncSnapshot; notify: (m: string) => void }) {
  const [dialog, setDialog] = useState<"phrase" | "test" | null>(null);
  const [rotating, setRotating] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [deleting, setDeleting] = useState(false);

  async function rotate() {
    if (!confirm("Change the encryption key?\n\nEvery other device gets the new key automatically, and your recovery phrase changes: the old words stop working and you'll write down new ones.")) return;
    setRotating(true);
    try { await engine.rotateKey([]); notify("Key changed. Write down your new recovery phrase."); setDialog("phrase"); }
    catch (e) { notify((e as Error).message); }
    finally { setRotating(false); }
  }

  async function deleteVault() {
    setDeleting(true);
    try { await engine.deleteVaultEverywhere(); notify("Vault deleted from the server. Your clips remain on this device."); }
    catch (e) { notify((e as Error).message); setDeleting(false); }
  }

  return (
    <>
      <div className="panel">
        <div className="panelhead"><b><ShieldCheck size={15} /> Security</b><small className="muted">Key version {sync.epoch}</small></div>
        <ul className="devicelist">
          <li><KeyRound /><span><b>Recovery phrase</b><small>24 words that get you back in if every device is lost.</small></span>
            <button className="ghost" onClick={() => setDialog("phrase")}>Show</button></li>
          <li><ShieldCheck /><span><b>Test my phrase</b><small>Check your paper copy is right, before you need it.</small></span>
            <button className="ghost" onClick={() => setDialog("test")}>Test</button></li>
          <li><KeyRound /><span><b>Change encryption key</b><small>Makes a new key for every device. Use it if you think the key leaked.</small></span>
            <button className="ghost" disabled={rotating} onClick={rotate}>{rotating ? "Working…" : "Change"}</button></li>
        </ul>
      </div>

      <div className="panel dangerzone">
        <div className="panelhead"><b><AlertTriangle size={15} /> Danger zone</b></div>
        <p className="hint">Deletes the vault and every synced clip from your server and signs out all devices. Clips already on this device stay here. This can't be undone.</p>
        <label className="field"><span>Type <b>DELETE</b> to confirm</span>
          <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoCapitalize="off" autoCorrect="off" />
        </label>
        <button className="ghost danger" disabled={confirmText !== "DELETE" || deleting} onClick={deleteVault}><Trash2 size={14} /> {deleting ? "Deleting…" : "Delete vault from server"}</button>
      </div>

      {dialog === "phrase" && <PhraseDialog onClose={() => setDialog(null)} notify={notify} mustConfirm={sync.needsPhraseSave} />}
      {dialog === "test" && <TestPhrase onClose={() => setDialog(null)} />}
    </>
  );
}
