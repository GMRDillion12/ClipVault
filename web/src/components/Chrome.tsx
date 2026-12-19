/** App frame pieces: sidebar, mobile tab bar, header. */
import type { ReactNode } from "react";
import { Archive, ArrowDownToLine, Clipboard, ClipboardCopy, Heart, MonitorSmartphone, Settings2 } from "lucide-react";
import type { SyncSnapshot } from "../sync.ts";

export type Tab = "home" | "history" | "devices" | "settings";
export type Go = (tab: Tab, favorites?: boolean) => void;

export function syncLabel(s: SyncSnapshot): { text: string; note: string; tone: "ok" | "warn" | "bad" } {
  switch (s.status) {
    case "local": return { text: "Local only", note: "Clips stay on this device. Add a device to start syncing.", tone: "warn" };
    case "syncing":
      if (s.slow) return { text: "Waking server…", note: "Waking up your server, this can take a minute. Your clips are safe on this device.", tone: "warn" };
      return { text: "Syncing…", note: "Talking to your server.", tone: "ok" };
    case "waiting": return { text: "Waiting for approval", note: "Approve this device from one that's already connected.", tone: "warn" };
    case "offline": return { text: "Offline", note: "Changes are saved here and will sync later.", tone: "warn" };
    case "unauthorized": return { text: "Disconnected", note: "This device was removed from the vault.", tone: "bad" };
    case "error": return { text: "Sync problem", note: s.message, tone: "bad" };
    default: return { text: `Synced · ${s.devices.length || 1} device${s.devices.length === 1 ? "" : "s"}`, note: "Your clips are up to date.", tone: "ok" };
  }
}

export function Sidebar({ tab, favorites, go, sync }: { tab: Tab; favorites: boolean; go: Go; sync: SyncSnapshot }) {
  const label = syncLabel(sync);
  return (
    <aside className="sidebar">
      <div className="brand"><span className="brandicon"><ClipboardCopy /></span>ClipVault</div>
      <small>WORKSPACE</small>
      <button className={tab === "home" ? "nav active" : "nav"} onClick={() => go("home")}><Archive />Overview</button>
      <button className={tab === "history" && !favorites ? "nav active" : "nav"} onClick={() => go("history")}><Clipboard />Clipboard history</button>
      <button className={tab === "history" && favorites ? "nav active" : "nav"} onClick={() => go("history", true)}><Heart />Favorites</button>
      <small className="manage">MANAGE</small>
      <button className={tab === "devices" ? "nav active" : "nav"} onClick={() => go("devices")}><MonitorSmartphone />Devices</button>
      <button className={tab === "settings" ? "nav active" : "nav"} onClick={() => go("settings")}><Settings2 />Settings</button>
      <div className="sidefoot">
        <span><span className={"dot " + label.tone} />{label.text}</span>
        <p>{label.note}</p>
      </div>
    </aside>
  );
}

export function MobileBar({ tab, go }: { tab: Tab; go: Go }) {
  const item = (t: Tab, text: string, icon: ReactNode) => (
    <button className={tab === t ? "sel" : ""} onClick={() => go(t)}>{icon}{text}</button>
  );
  return (
    <nav className="mobilebar">
      {item("home", "Home", <Archive />)}
      {item("history", "History", <Clipboard />)}
      {item("devices", "Devices", <MonitorSmartphone />)}
      {item("settings", "Settings", <Settings2 />)}
    </nav>
  );
}

/** Small status pill: tap it to open Devices. The dot pulses when everything is in sync and spins while syncing. */
function SyncPill({ sync, onClick }: { sync: SyncSnapshot; onClick: () => void }) {
  const label = syncLabel(sync);
  const dot = sync.status === "syncing" ? "dot spin" : "dot " + label.tone + (sync.status === "idle" ? " live" : "");
  return (
    <button className="syncpill" onClick={onClick} aria-label={`${label.text}. Open devices.`} title={label.note}>
      <span className={dot} />{label.text}
    </button>
  );
}

export function Header({ crumb, canInstall, onInstall, sync, onSync, onHelp }: { crumb: string; canInstall: boolean; onInstall: () => void; sync: SyncSnapshot; onSync: () => void; onHelp: () => void }) {
  return (
    <header>
      <div className="mobilebrand"><span className="brandicon"><ClipboardCopy /></span>ClipVault</div>
      <div className="crumb">Workspace <span>/</span> {crumb}</div>
      <div className="headright">
        {canInstall && <button className="install" onClick={onInstall}><ArrowDownToLine size={15} /> Install</button>}
        <SyncPill sync={sync} onClick={onSync} />
        <button className="helpbtn" onClick={onHelp} aria-label="Show the quick tour" title="Quick tour">?</button>
        <b className="avatar">CV</b>
      </div>
    </header>
  );
}
