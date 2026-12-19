import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Download, X } from "lucide-react";

interface Props {
  src: string;
  name: string;
  meta?: string;
  onSave?: () => void;
  onClose: () => void;
}

/** Full-screen image viewer. Tap the picture to zoom in or out, tap outside it (or press Esc) to close. */
export function Lightbox({ src, name, meta, onSave, onClose }: Props) {
  const [zoom, setZoom] = useState(false);
  const closeBtn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    closeBtn.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden"; // the page behind shouldn't scroll
    return () => { document.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [onClose]);

  // Portal: the clip card has its own animation/transform, which would trap a fixed-position child inside it.
  return createPortal(
    <div className="lightbox" role="dialog" aria-modal="true" aria-label={`Preview of ${name}`} onClick={onClose}>
      <div className="lbbar" onClick={(e) => e.stopPropagation()}>
        <span className="lbname"><b>{name}</b>{meta && <small>{meta}</small>}</span>
        {onSave && <button className="lbbtn" onClick={onSave} aria-label="Save image"><Download /></button>}
        <button className="lbbtn" ref={closeBtn} onClick={onClose} aria-label="Close preview"><X /></button>
      </div>
      <div className={"lbstage" + (zoom ? " zoom" : "")}>
        <img className="lbimg" src={src} alt={name} onClick={(e) => { e.stopPropagation(); setZoom((z) => !z); }} />
      </div>
      <p className="lbhint">{zoom ? "Tap the picture to fit it on screen" : "Tap the picture to zoom in"}</p>
    </div>,
    document.body,
  );
}
