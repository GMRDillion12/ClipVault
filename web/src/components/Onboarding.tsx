import type { CSSProperties, ReactNode } from "react";
import { ClipboardCopy, MonitorSmartphone, Plus, ShieldCheck } from "lucide-react";

export type StartChoice = "create" | "join" | "local";

/** Shown once, on a brand-new install: pick how to start. */
export function Onboarding({ onChoose }: { onChoose: (c: StartChoice) => void }) {
  const items: { id: StartChoice; icon: ReactNode; title: string; text: string }[] = [
    { id: "create", icon: <Plus />, title: "Set up my first device", text: "Create your private vault on your own server. You'll get a recovery phrase and can add more devices after." },
    { id: "join", icon: <MonitorSmartphone />, title: "Join a vault I already have", text: "Type or scan a pair code from a device that's already connected." },
    { id: "local", icon: <ClipboardCopy />, title: "Just use it on this device", text: "Everything stays in this browser. You can connect a server any time later." },
  ];
  return (
    <div className="onboard" role="dialog" aria-modal="true" aria-label="Welcome to ClipVault">
      <div className="ob">
        <div className="logo"><span className="brandicon"><ClipboardCopy /></span>ClipVault</div>
        <div style={{ display: "grid", gap: 12 }}>
          <h1>Copy here.<br />Paste <i>anywhere.</i></h1>
          <p>Your clipboard history, synced between all your devices, end-to-end encrypted. Your server never sees what you copy.</p>
        </div>
        <div className="obchoices">
          {items.map((it, i) => (
            <button key={it.id} className="obchoice" style={{ "--i": i } as CSSProperties} onClick={() => onChoose(it.id)}>
              <span className="oi">{it.icon}</span>
              <span><b>{it.title}</b><span>{it.text}</span></span>
            </button>
          ))}
        </div>
        <small><ShieldCheck size={12} style={{ verticalAlign: "-2px" }} /> Encrypted on your device before it's ever sent.</small>
      </div>
    </div>
  );
}
