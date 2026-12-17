import { useState } from "react";
import { LockKeyhole } from "lucide-react";
import { engine } from "../sync.ts";
import type { PendingDevice } from "../types.ts";

/** Shown on an already-connected device when a new device wants the vault key. */
export function ApprovalDialog({ device, notify }: { device: PendingDevice; notify: (m: string) => void }) {
  const [busy, setBusy] = useState(false);

  async function run(action: () => Promise<void>, done: string) {
    setBusy(true);
    try { await action(); notify(done); }
    catch (e) { notify((e as Error).message); }
    finally { setBusy(false); }
  }

  return (
    <div className="modalback">
      <div className="modal" role="dialog" aria-modal="true" aria-label="Approve new device">
        <span className="modalicon"><LockKeyhole /></span>
        <h3>Approve “{device.name}”?</h3>
        <p>This device wants to join your vault and read your clips. Check that this code is the same one it shows:</p>
        <div className="bigcode small">{device.code}</div>
        <p className="hint">If the codes differ, or you didn't just add a device, choose Reject.</p>
        <div className="modalbtns">
          <button className="ghost danger" disabled={busy} onClick={() => run(() => engine.reject(device), "Device rejected and removed.")}>Reject</button>
          <button className="primary" disabled={busy} onClick={() => run(() => engine.approve(device), `${device.name} approved. It will start syncing.`)}>Codes match, approve</button>
        </div>
      </div>
    </div>
  );
}
