import { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";
import { parsePairLink } from "../lib/util.ts";

// BarcodeDetector is built into Chrome/Edge/Android browsers; TypeScript doesn't ship its types yet.
interface Detector { detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]> }
type DetectorCtor = new (opts: { formats: string[] }) => Detector;
const getDetectorCtor = () => (window as unknown as { BarcodeDetector?: DetectorCtor }).BarcodeDetector;

/** True when this browser can scan QR codes itself. Otherwise people scan with their phone's camera app, which opens the link. */
export const canScan = () => !!getDetectorCtor() && !!navigator.mediaDevices?.getUserMedia;

export function ScanDialog({ onFound, onClose }: { onFound: (pair: { code: string; server: string }) => void; onClose: () => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState("");
  // Keep the latest callback in a ref so a re-render of the parent doesn't restart the camera.
  const found = useRef(onFound);
  found.current = onFound;

  useEffect(() => {
    let stream: MediaStream | undefined;
    let timer: ReturnType<typeof setInterval> | undefined;
    let stopped = false;

    (async () => {
      try {
        const Detector = getDetectorCtor()!;
        const detector = new Detector({ formats: ["qr_code"] });
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
        if (stopped || !video.current) return stream.getTracks().forEach((t) => t.stop());
        video.current.srcObject = stream;
        await video.current.play();
        timer = setInterval(async () => {
          if (!video.current) return;
          try {
            for (const hit of await detector.detect(video.current)) {
              const pair = parsePairLink(hit.rawValue);
              if (pair) { found.current(pair); return; }
            }
          } catch { /* a frame failed to decode; try the next one */ }
        }, 300);
      } catch {
        setError("Couldn't open the camera. Allow camera access, or type the code instead.");
      }
    })();

    return () => {
      stopped = true;
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, []);

  return (
    <div className="modalback">
      <div className="modal" role="dialog" aria-modal="true" aria-label="Scan pair code">
        <h3>Scan the QR code</h3>
        <p>Point the camera at the QR code on your connected device.</p>
        {error ? <p className="formerror">{error}</p> : <video ref={video} className="scanvideo" playsInline muted />}
        <button className="ghost" onClick={onClose}><X size={14} /> Cancel</button>
      </div>
    </div>
  );
}
