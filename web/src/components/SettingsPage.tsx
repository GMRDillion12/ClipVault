import { useEffect, useRef, useState } from "react";
import { AppWindow, ClipboardCheck, Database, Download, History, LockKeyhole, Palette, Trash2, Upload, Wifi } from "lucide-react";
import { clearAll, exportClips, importClips } from "../clips.ts";
import { syncLabel } from "./Chrome.tsx";
import type { SyncSnapshot } from "../sync.ts";
import { detectPlatform, isStandalone, protectStorage, storageIsProtected } from "../lib/pwa.ts";

interface Props {
  /** Set when the browser can show its own "install" prompt. */
  install: (() => Promise<void>) | null;
  onTour: () => void;
  sync: SyncSnapshot;
  autoCapture: boolean;
  setAutoCapture: (on: boolean) => void;
  historyLimit: number;
  setHistoryLimit: (n: number) => void;
  notify: (m: string) => void;
  theme: "system" | "light" | "dark";
  setTheme: (t: "system" | "light" | "dark") => void;
}

export function SettingsPage({ install, onTour, sync, autoCapture, setAutoCapture, historyLimit, setHistoryLimit, notify, theme, setTheme }: Props) {
  const label = syncLabel(sync);
  const fileRef = useRef<HTMLInputElement>(null);

  async function doExport() {
    const url = URL.createObjectURL(new Blob([await exportClips()], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `clipvault-export-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  async function doImport(file: File | undefined) {
    if (!file) return;
    try { const n = await importClips(await file.text()); notify(n ? `Imported ${n} clip${n === 1 ? "" : "s"}.` : "Nothing new to import."); }
    catch (e) { notify((e as Error).message); }
    if (fileRef.current) fileRef.current.value = "";
  }
  async function doClear() {
    if (!confirm("Delete all clips except favorites? On synced devices they're deleted everywhere.")) return;
    notify(`Deleted ${await clearAll(false)} clips.`);
  }
  const installed = isStandalone();
  const platform = detectPlatform();
  const [protectedStorage, setProtectedStorage] = useState<boolean | null>(null);
  useEffect(() => { void storageIsProtected().then(setProtectedStorage); }, []);

  return (
    <section className="subpage page">
      <label>PREFERENCES</label>
      <h1>Settings<i>.</i></h1>
      <p>Manage your ClipVault experience.</p>
      <div className="settings">
        <div data-testid="tour-row">
          <ClipboardCheck />
          <span><b>Quick tour</b><small>A one-minute walkthrough of how ClipVault works.</small></span>
          <button className="ghost" onClick={onTour}>Show me</button>
        </div>
        <div data-testid="install-row">
          <AppWindow />
          <span>
            <b>Install as an app</b>
            <small>
              {installed ? "ClipVault is installed on this device. It opens on its own and works offline."
                : install ? "Add ClipVault to your home screen or desktop. It opens like an app and works offline."
                : platform === "ios-safari" ? "On iPhone/iPad: tap the Share button in Safari, then “Add to Home Screen”."
                : platform === "ios-other" ? "On iPhone/iPad, open this page in Safari, tap Share, then “Add to Home Screen”."
                : platform === "android" ? "In Chrome: open the ⋮ menu, then “Install app” (or “Add to Home screen”)."
                : "In Chrome or Edge: use the install icon at the right end of the address bar, or the menu, then “Install ClipVault”."}
            </small>
          </span>
          {installed ? <em>Installed</em> : install ? <button className="primary" onClick={() => void install()}>Install</button> : null}
        </div>
        <div data-testid="persist-row">
          <LockKeyhole />
          <span>
            <b>Keep my data safe from auto-cleanup</b>
            <small>Your device key and unsent clips live in this browser. This asks the browser not to clear them when space runs low.</small>
          </span>
          {protectedStorage ? <em>Protected</em> : <button className="ghost" onClick={async () => { const ok = await protectStorage(); setProtectedStorage(ok); notify(ok ? "Storage is protected." : "The browser didn't allow it. Installing the app usually helps."); }}>Protect</button>}
        </div>
        <div>
          <Database />
          <span><b>Storage</b><small>Saved in this browser first (IndexedDB), so ClipVault works offline.</small></span>
          <em>Active</em>
        </div>
        <div>
          <Wifi />
          <span><b>Sync</b><small>{sync.config ? `Server: ${sync.config.serverUrl}` : "Not connected. Open Devices to set it up."}</small></span>
          <em className={label.tone !== "ok" ? "warnText" : ""}>{label.text}</em>
        </div>
        <div>
          <ClipboardCheck />
          <span>
            <b>Capture clipboard when I return to ClipVault</b>
            <small>Browsers can't watch the clipboard in the background. With this on, ClipVault checks it each time you switch back to this tab. Chrome and Edge ask permission once.</small>
          </span>
          <label className="switch">
            <input type="checkbox" checked={autoCapture} onChange={(e) => setAutoCapture(e.target.checked)} />
            <i />
          </label>
        </div>
        <div>
          <Palette />
          <span><b>Appearance</b><small>Follow your device, or pick light or dark.</small></span>
          <span className="seg" role="radiogroup" aria-label="Theme">
            {(["system", "light", "dark"] as const).map((t) => (
              <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? "on" : ""} onClick={() => setTheme(t)}>{t[0].toUpperCase() + t.slice(1)}</button>
            ))}
          </span>
        </div>
        <div>
          <History />
          <span><b>History limit</b><small>Older clips are deleted automatically once you pass this. Favorites are never removed.</small></span>
          <select value={historyLimit} onChange={(e) => setHistoryLimit(Number(e.target.value))} aria-label="History limit">
            <option value={100}>100 clips</option><option value={500}>500 clips</option><option value={1000}>1,000 clips</option><option value={0}>Unlimited</option>
          </select>
        </div>
        <div>
          <Download />
          <span><b>Export / import</b><small>Back up your clips as a JSON file, or bring them in from one. The file is not encrypted, so keep it somewhere safe.</small></span>
          <span className="btnrow">
            <button className="ghost" onClick={doExport}><Download size={14} /> Export</button>
            <button className="ghost" onClick={() => fileRef.current?.click()}><Upload size={14} /> Import</button>
            <input ref={fileRef} type="file" accept="application/json,.json" hidden onChange={(e) => void doImport(e.target.files?.[0])} />
          </span>
        </div>
        <div>
          <Trash2 />
          <span><b>Clear clips</b><small>Delete everything except favorites.</small></span>
          <button className="ghost danger nomargin" onClick={doClear}>Clear</button>
        </div>
        <div>
          <LockKeyhole />
          <span>
            <b>End-to-end encryption</b>
            <small>Clips are encrypted on your device before syncing, using a key that only your devices hold. Your server stores scrambled data and can't read them. It can still see when you sync and roughly how many clips and how large.</small>
          </span>
          <em>On</em>
        </div>
      </div>
    </section>
  );
}
