import { useEffect, useRef, useState } from "react";
import { Check, Copy, Laptop, LockKeyhole, LogOut, Pencil, Plus, QrCode as QrIcon, RefreshCw, Trash2, Wifi } from "lucide-react";
import * as api from "../api.ts";
import { engine, type SyncSnapshot } from "../sync.ts";
import { QrCode } from "./QrCode.tsx";
import { ScanDialog, canScan } from "./ScanDialog.tsx";
import { cryptoAvailable } from "../lib/crypto.ts";
import { safetyCode } from "../lib/crypto.ts";
import { RemoveDialog, SecurityPanel } from "./SecurityPanel.tsx";
import { guessDeviceName, normalizeServerUrl, timeAgo } from "../lib/util.ts";
import { syncLabel } from "./Chrome.tsx";
import { writeClipboardText } from "../lib/clipboard.ts";

interface Props { sync: SyncSnapshot; notify: (message: string) => void; initialMode?: Mode }
export type Mode = "join" | "create" | "recover";

export function DevicesPage({ sync, notify, initialMode }: Props) {
  return (
    <section className="subpage page">
      <label>CROSS-DEVICE WORKSPACE</label>
      <h1>Your devices<i>.</i></h1>
      <p>Everything you copy on one device shows up on all the others.</p>
      {!sync.config ? <Connect notify={notify} initialMode={initialMode} /> : sync.mySafetyCode ? <Waiting sync={sync} /> : <Connected sync={sync} notify={notify} />}
    </section>
  );
}

// ---------- not connected yet: join a vault or create one ----------

function Connect({ notify, initialMode }: { notify: (m: string) => void; initialMode?: Mode }) {
  // A pair link looks like  https://your-app/?pair=ABCD2345&server=https://your-server
  const params = new URLSearchParams(location.search);
  const [mode, setMode] = useState<Mode>(initialMode ?? "join");
  const [phrase, setPhrase] = useState("");
  const [server, setServer] = useState(params.get("server") ?? "");
  const [code, setCode] = useState(params.get("pair") ?? "");
  const [setupKey, setSetupKey] = useState("");
  const [deviceName, setDeviceName] = useState(guessDeviceName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [scanning, setScanning] = useState(false);

  // If this page is served by the ClipVault server itself, fill in its address.
  useEffect(() => {
    if (server) return;
    api.health(location.origin).then((ok) => ok && setServer(location.origin));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  if (!cryptoAvailable()) {
    return (
      <div className="panel">
        <p className="formerror"><LockKeyhole size={14} /> Encryption needs a secure page.</p>
        <p className="hint">
          ClipVault encrypts your clips on this device before they're synced, and browsers only allow that on
          <b> https://</b> pages or <b>localhost</b>. Open ClipVault through HTTPS (see the README) and try again.
          Your clips are still saved on this device in the meantime.
        </p>
      </div>
    );
  }

  async function submit() {
    setError("");
    const base = normalizeServerUrl(server);
    if (!base) return setError("Enter your server address.");
    if (mode === "join" && !code.trim()) return setError("Enter the pair code shown on your other device.");
    if (location.protocol === "https:" && base.startsWith("http://") && !/localhost|127\.0\.0\.1/.test(base)) {
      return setError("This page is on HTTPS, so browsers block an http:// server. Put your server behind HTTPS (see the README).");
    }
    if (mode === "recover" && !phrase.trim()) return setError("Type your 24 recovery words.");
    setBusy(true);
    try {
      if (mode === "join") {
        await engine.joinWithCode({ serverUrl: base, code, deviceName });
        notify("Joined. Now approve this device from your other device.");
      } else if (mode === "recover") {
        await engine.recoverWithPhrase({ serverUrl: base, phrase, deviceName });
        setPhrase("");
        notify("Recovered. Your clips are coming back.");
      } else {
        // The vault key is made here and never leaves your devices in readable form.
        await engine.createVault({ serverUrl: base, deviceName, setupKey });
        notify("Vault created. Write down your recovery phrase, then add your other devices.");
      }
      history.replaceState(null, "", location.pathname); // drop ?pair= from the address bar
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel">
      <div className="tabs2">
        <button className={mode === "join" ? "on" : ""} onClick={() => setMode("join")}>Join</button>
        <button className={mode === "create" ? "on" : ""} onClick={() => setMode("create")}>New vault</button>
        <button className={mode === "recover" ? "on" : ""} onClick={() => setMode("recover")}>Recover</button>
      </div>
      <p className="hint">
        {mode === "join"
          ? "On a device that's already connected, open Devices and tap “Add a device”. Scan its QR code with your camera, or type the code."
          : mode === "recover"
          ? "Lost every device? Type the 24-word recovery phrase you wrote down. It unlocks your existing vault on this device."
          : "Do this once, on your first device. Clips already saved here will be uploaded."}
      </p>

      <label className="field"><span>Server address</span>
        <input value={server} onChange={(e) => setServer(e.target.value)} placeholder="https://clips.example.com" inputMode="url" autoCapitalize="off" autoCorrect="off" />
      </label>
      {mode === "join" && canScan() && (
        <button className="ghost" type="button" onClick={() => setScanning(true)}><QrIcon size={14} /> Scan QR code</button>
      )}
      {scanning && (
        <ScanDialog
          onClose={() => setScanning(false)}
          onFound={(pair) => { setCode(pair.code); if (pair.server) setServer(pair.server); setScanning(false); }}
        />
      )}
      {mode === "join" ? (
        <label className="field"><span>Pair code</span>
          <input className="codeinput" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="ABCD-2345" autoCapitalize="characters" autoCorrect="off" maxLength={12} />
        </label>
      ) : mode === "recover" ? (
        <label className="field"><span>Recovery phrase (24 words)</span>
          <textarea className="phrasebox" rows={4} value={phrase} onChange={(e) => setPhrase(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" />
        </label>
      ) : (
        <label className="field"><span>Setup key <em>(only if your server requires one)</em></span>
          <input value={setupKey} onChange={(e) => setSetupKey(e.target.value)} type="password" autoComplete="off" />
        </label>
      )}
      <label className="field"><span>This device's name</span>
        <input value={deviceName} onChange={(e) => setDeviceName(e.target.value)} maxLength={60} />
      </label>

      {error && <p className="formerror">{error}</p>}
      <button className="primary" onClick={submit} disabled={busy}>
        <Wifi /> {busy ? "Connecting…" : mode === "join" ? "Join vault" : mode === "recover" ? "Recover vault" : "Create vault"}
      </button>
    </div>
  );
}

// ---------- joined, waiting for an existing device to approve ----------

function Waiting({ sync }: { sync: SyncSnapshot }) {
  const failed = sync.status === "error";
  return (
    <div className="panel">
      <div className="panelhead"><b><LockKeyhole size={15} /> {failed ? "Couldn't finish joining" : "Waiting for approval"}</b></div>
      {failed ? (
        <p className="formerror">{sync.message}</p>
      ) : (
        <>
          <p className="hint">Open ClipVault on a device that's already connected. It will ask you to approve this device. Only approve if the codes match:</p>
          <div className="paybox"><small>Safety code for this device</small><div className="bigcode small">{sync.mySafetyCode}</div></div>
          <p className="hint">This keeps the vault's encryption key private: it is sent straight from your other device to this one, and your server can't read it.</p>
        </>
      )}
      <button className="ghost danger" onClick={() => void engine.disconnect()}><LogOut size={14} /> {failed ? "Start over" : "Cancel"}</button>
    </div>
  );
}

// ---------- connected: devices, pairing, status ----------

function Connected({ sync, notify }: Props) {
  const config = sync.config!;
  const label = syncLabel(sync);
  const [pair, setPair] = useState<{ code: string; expiresAt: number } | null>(null);
  const [now, setNow] = useState(Date.now());
  const [copied, setCopied] = useState(false);

  useEffect(() => { void engine.refreshDevices(); }, []);
  useEffect(() => {
    if (!pair) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [pair]);

  // The code is single-use: once a new device shows up in the list, hide it.
  const knownDevices = useRef(sync.devices.length);
  useEffect(() => {
    if (sync.devices.length > knownDevices.current) setPair(null);
    knownDevices.current = sync.devices.length;
  }, [sync.devices.length]);

  const secondsLeft = pair ? Math.max(0, Math.round((pair.expiresAt - now) / 1000)) : 0;
  useEffect(() => { if (pair && secondsLeft === 0) setPair(null); }, [pair, secondsLeft]);

  async function addDevice() {
    try { setPair(await api.startPairing(config)); }
    catch (e) { notify((e as Error).message); }
  }

  const pairLink = pair ? `${location.origin}/?pair=${pair.code}&server=${encodeURIComponent(config.serverUrl)}` : "";
  const pretty = (c: string) => `${c.slice(0, 4)}-${c.slice(4)}`;

  async function copy(text: string) {
    try { await writeClipboardText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }
    catch { notify("Couldn't copy. Select the text and copy it manually."); }
  }

  const [removing, setRemoving] = useState<{ id: string; name: string } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  async function saveName(id: string) {
    try { await engine.renameDevice(id, nameDraft); setRenaming(null); notify("Renamed."); }
    catch (e) { notify((e as Error).message); }
  }

  return (
    <>
      <div className="panel statusrow">
        <div>
          <b><span className={(sync.status === "syncing" ? "dot spin " : "dot ") + label.tone} />{label.text}</b>
          <small>{sync.lastSyncAt ? `Last synced ${timeAgo(sync.lastSyncAt)}` : "Not synced yet"} · {config.serverUrl}</small>
          {sync.message && <small className="formerror">{sync.message}</small>}
        </div>
        <button className="ghost" onClick={() => void engine.syncNow()}><RefreshCw size={14} /> Sync now</button>
      </div>

      <div className="panel">
        <div className="panelhead">
          <b>Connected devices</b>
          <button className="primary" onClick={addDevice}><Plus /> Add a device</button>
        </div>

        {pair && (
          <div className="paybox">
            <small>On the new device: ClipVault → Devices → Join. Then approve it here.</small>
            <div className="pairrow">
              <div className="pairqr">
                <QrCode text={pairLink} label="QR code to join this vault" />
                <small>Scan with the new device's camera</small>
              </div>
              <div className="paircode">
                <small>or type this code</small>
                <div className="bigcode">{pretty(pair.code)}</div>
              </div>
            </div>
            {/^(localhost|127\.)/.test(location.hostname) && <small className="formerror">You're on localhost, so another device can't open this QR link. Type the code instead, or open ClipVault through your server's address.</small>}
            <div className="paybtns">
              <button className="ghost" onClick={() => copy(pair.code)}>{copied ? <Check size={14} /> : <Copy size={14} />} Copy code</button>
              <button className="ghost" onClick={() => copy(pairLink)}><Copy size={14} /> Copy pair link</button>
              <span className="timer">Expires in {Math.floor(secondsLeft / 60)}:{String(secondsLeft % 60).padStart(2, "0")}</span>
            </div>
          </div>
        )}

        <ul className="devicelist">
          {sync.devices.map((d) => (
            <li key={d.id}>
              <Laptop />
              <span>
                {renaming === d.id ? (
                  <form className="renameform" onSubmit={(e) => { e.preventDefault(); void saveName(d.id); }}>
                    <input autoFocus value={nameDraft} maxLength={60} aria-label="Device name" onChange={(e) => setNameDraft(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") setRenaming(null); }} />
                    <button className="primary" type="submit" disabled={!nameDraft.trim()}>Save</button>
                    <button className="ghost" type="button" onClick={() => setRenaming(null)}>Cancel</button>
                  </form>
                ) : (
                  <b>{d.name}{d.id === config.deviceId && <em className="you">This device</em>}</b>
                )}
                <small>{d.id === config.deviceId ? "Active now" : d.lastSeen ? `Last seen ${timeAgo(d.lastSeen)}` : "Never seen"} · <SafetyCode publicKey={d.publicKey} /></small>
              </span>
              {renaming !== d.id && (
                <button className="iconbtn quiet" onClick={() => { setRenaming(d.id); setNameDraft(d.name); }} aria-label={`Rename ${d.name}`}><Pencil size={15} /></button>
              )}
              {d.id !== config.deviceId && (
                <button className="iconbtn" onClick={() => setRemoving({ id: d.id, name: d.name })} aria-label={`Remove ${d.name}`}><Trash2 size={15} /></button>
              )}
            </li>
          ))}
          {sync.devices.length === 0 && <li className="muted">Loading devices…</li>}
        </ul>
      </div>

      <SecurityPanel sync={sync} notify={notify} />
      {removing && <RemoveDialog device={removing} onClose={() => setRemoving(null)} notify={notify} />}

      <button className="ghost danger" onClick={async () => { if (confirm("Disconnect this device? Your clips stay here but stop syncing.")) await engine.disconnect(); }}>
        <LogOut size={14} /> Disconnect this device
      </button>
    </>
  );
}

/** The device's safety code, so you can re-check later that nobody swapped its key. */
function SafetyCode({ publicKey }: { publicKey: string }) {
  const [code, setCode] = useState("");
  useEffect(() => { void safetyCode(publicKey).then(setCode).catch(() => setCode("")); }, [publicKey]);
  return code ? <code title="Safety code: the same code shows on that device">{code}</code> : null;
}
