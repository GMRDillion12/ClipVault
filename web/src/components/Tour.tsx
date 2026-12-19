import { useEffect, useRef, useState, type ReactNode } from "react";
import { Archive, Clipboard, ClipboardCopy, MonitorSmartphone, ShieldCheck } from "lucide-react";

interface Step { icon: ReactNode; title: string; body: ReactNode; tips?: ReactNode[] }

const isPhone = () => { try { return window.matchMedia("(max-width: 680px)").matches; } catch { return false; } };

/** A short, skippable walkthrough in plain words. Opens on first use and from Settings or the ? button. */
export function Tour({ synced, onClose }: { synced: boolean; onClose: () => void }) {
  const phone = isPhone();
  const steps: Step[] = [
    {
      icon: <ClipboardCopy />,
      title: "Welcome to ClipVault",
      body: "Copy something on one device and paste it on another. ClipVault keeps a history of everything you save and shares it between your phone and your computer. This takes about a minute.",
    },
    {
      icon: <Clipboard />,
      title: "Save a clip, use a clip",
      body: "Everything starts on the first page.",
      tips: [
        <>Type or paste in the box at the top, then press <b>Save</b>.</>,
        <>Copied something somewhere else? Tap <b>Import clipboard</b> to bring it in.</>,
        <>Tap any saved clip to copy it again, then paste it wherever you like.</>,
        <>The heart keeps a clip as a favorite. The bin deletes it, and you get a few seconds to <b>Undo</b>.</>,
      ],
    },
    {
      icon: <Archive />,
      title: "Finding your way around",
      body: phone ? "Use the bar at the bottom of the screen. You can tap it, or slide your finger along it:" : "Use the menu on the left:",
      tips: [
        <><b>{phone ? "Home" : "Overview"}</b>: your newest clips and the box to add one.</>,
        <><b>{phone ? "History" : "Clipboard history"}</b>: every clip, with search and filters.</>,
        <><b>Favorites</b>: the clips you marked with a heart.</>,
        <><b>Devices</b>: connect your phone, laptop or tablet.</>,
        <><b>Settings</b>: dark or light, how many clips to keep, and installing the app.</>,
      ],
    },
    {
      icon: <MonitorSmartphone />,
      title: "Put it on your other devices",
      body: synced ? "Your clips are already syncing. To add another device:" : "Right now your clips stay on this device. To sync them:",
      tips: synced
        ? [
            <>Open <b>Devices</b> and press <b>Add a device</b>. A code and a QR picture appear.</>,
            <>On the new device, open ClipVault, choose <b>Join a vault I already have</b>, then type the code or scan the QR.</>,
            <>Approve it on this device when asked. Both screens show the same numbers; check they match.</>,
          ]
        : [
            <>Open <b>Devices</b> and press <b>Create vault</b> to set up your private space.</>,
            <>On your other device, open ClipVault, choose <b>Join a vault I already have</b>, then type the code or scan the QR.</>,
            <>Your clips are scrambled before they leave a device, so the server can't read them.</>,
          ],
    },
    {
      icon: <ShieldCheck />,
      title: "Keep your recovery phrase safe",
      body: "Your vault comes with 24 secret words. They are the only way back in if you lose all your devices.",
      tips: [
        <>Write them on paper and keep it somewhere safe. Don't take a screenshot.</>,
        <>You can see them again any time in <b>Devices</b>, under <b>Recovery phrase</b>.</>,
        <>Want it to feel like a normal app? In <b>Settings</b>, use <b>Install as an app</b>.</>,
      ],
    },
  ];
  const [i, setI] = useState(0);
  const last = i === steps.length - 1;
  const s = steps[i];
  const next = useRef<HTMLButtonElement>(null);

  useEffect(() => { next.current?.focus(); }, [i]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight") setI((n) => Math.min(n + 1, steps.length - 1));
      else if (e.key === "ArrowLeft") setI((n) => Math.max(n - 1, 0));
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose, steps.length]);

  return (
    <div className="modalback" role="presentation">
      <div className="modal tour" role="dialog" aria-modal="true" aria-label="ClipVault tour" key={i}>
        <span className="modalicon">{s.icon}</span>
        <small className="tourstep">Step {i + 1} of {steps.length}</small>
        <h3>{s.title}</h3>
        <p>{s.body}</p>
        {s.tips && <ul className="tourtips">{s.tips.map((t, n) => <li key={n}>{t}</li>)}</ul>}
        <div className="tourdots" aria-hidden="true">{steps.map((_, n) => <i key={n} className={n === i ? "on" : ""} />)}</div>
        <div className="modalbtns">
          {i > 0 ? <button className="ghost" onClick={() => setI(i - 1)}>Back</button> : <button className="ghost" onClick={onClose}>Skip</button>}
          <button className="primary" ref={next} onClick={() => (last ? onClose() : setI(i + 1))}>{last ? "Got it" : "Next"}</button>
        </div>
        {i > 0 && !last && <button className="tourskip" onClick={onClose}>Skip the tour</button>}
      </div>
    </div>
  );
}
