import { useMemo } from "react";
import { qrMatrix, qrPath } from "../lib/qr.ts";

/** Draws `text` as a QR code (SVG, so it stays sharp at any size). Dark-on-white with the quiet border scanners need. */
export function QrCode({ text, label }: { text: string; label: string }) {
  const qr = useMemo(() => {
    try {
      const matrix = qrMatrix(text);
      return { size: matrix.length, path: qrPath(matrix) };
    } catch {
      return null; // text too long for this generator
    }
  }, [text]);
  if (!qr) return null;
  const q = 4; // quiet zone, in modules
  return (
    <svg className="qr" viewBox={`${-q} ${-q} ${qr.size + q * 2} ${qr.size + q * 2}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect x={-q} y={-q} width={qr.size + q * 2} height={qr.size + q * 2} fill="#fff" />
      <path d={qr.path} fill="#000" />
    </svg>
  );
}
