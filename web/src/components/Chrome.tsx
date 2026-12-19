/** App frame pieces: sidebar, mobile tab bar, header. */
import { useRef, useState, type ReactNode } from "react";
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

interface NavItem { id: string; text: string; icon: ReactNode; tab: Tab; favorites?: boolean }

/**
 * The phone's bottom bar. Tap an item as usual, or press anywhere on the bar and slide your finger across it:
 * the highlight follows your finger and the page changes when you lift it.
 */
export function MobileBar({ tab, favorites, go }: { tab: Tab; favorites: boolean; go: Go }) {
  const items: NavItem[] = [
    { id: "home", text: "Home", icon: <Archive />, tab: "home" },
    { id: "history", text: "History", icon: <Clipboard />, tab: "history" },
    { id: "favorites", text: "Favorites", icon: <Heart />, tab: "history", favorites: true },
    { id: "devices", text: "Devices", icon: <MonitorSmartphone />, tab: "devices" },
    { id: "settings", text: "Settings", icon: <Settings2 />, tab: "settings" },
  ];
  const activeIdx = Math.max(0, items.findIndex((it) => it.tab === tab && !!it.favorites === (tab === "history" && favorites)));
  const nav = useRef<HTMLElement>(null);
  const drag = useRef<{ id: number; x0: number; moved: boolean } | null>(null);
  const swallowClick = useRef(false);
  const [over, setOver] = useState<number | null>(null);      // slot under the finger while dragging
  const [fingerX, setFingerX] = useState<number | null>(null); // pill position (px) while dragging

  const geometry = () => {
    const r = nav.current!.getBoundingClientRect();
    return { left: r.left + 8, slot: (r.width - 16) / items.length };
  };
  const slotAt = (clientX: number) => {
    const g = geometry();
    return Math.max(0, Math.min(items.length - 1, Math.floor((clientX - g.left) / g.slot)));
  };

  function onPointerDown(e: React.PointerEvent) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    drag.current = { id: e.pointerId, x0: e.clientX, moved: false };
  }
  function onPointerMove(e: React.PointerEvent) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.x0) < 8) return; // still a tap
      d.moved = true;
      try { nav.current?.setPointerCapture(e.pointerId); } catch { /* fine without it */ }
    }
    const g = geometry();
    setFingerX(Math.max(0, Math.min(g.slot * (items.length - 1), e.clientX - g.left - g.slot / 2)));
    const idx = slotAt(e.clientX);
    setOver((prev) => { if (prev !== idx) { try { navigator.vibrate?.(6); } catch { /* ignore */ } } return idx; });
  }
  function finish(e: React.PointerEvent, commit: boolean) {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    if (d.moved) {
      swallowClick.current = true;
      setTimeout(() => { swallowClick.current = false; }, 350);
      try { nav.current?.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
      if (commit) { const it = items[slotAt(e.clientX)]; go(it.tab, !!it.favorites); }
    }
    setOver(null); setFingerX(null);
  }

  const shownIdx = over ?? activeIdx;
  return (
    <nav
      ref={nav}
      className={"mobilebar" + (fingerX !== null ? " dragging" : "")}
      aria-label="Main"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => finish(e, true)}
      onPointerCancel={(e) => finish(e, false)}
      onClickCapture={(e) => { if (swallowClick.current) { e.stopPropagation(); e.preventDefault(); } }}
    >
      <span className="navpill" aria-hidden="true" data-testid="navpill"
        style={{ transform: fingerX !== null ? `translateX(${fingerX}px)` : `translateX(${activeIdx * 100}%)` }} />
      {items.map((it, i) => (
        <button key={it.id} className={(i === activeIdx ? "sel" : "") + (fingerX !== null && i === shownIdx ? " pre" : "")} aria-current={i === activeIdx ? "page" : undefined} onClick={() => go(it.tab, !!it.favorites)}>
          {it.icon}{it.text}
        </button>
      ))}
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
