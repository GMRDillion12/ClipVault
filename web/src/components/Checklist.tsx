import { Check } from "lucide-react";

interface Props {
  hasVault: boolean;
  phraseSaved: boolean;
  deviceCount: number;
  onPhrase: () => void;
  onAddDevice: () => void;
  onDismiss: () => void;
}

/** Setup progress on the home page until the vault has a saved phrase and a second device. */
export function Checklist({ hasVault, phraseSaved, deviceCount, onPhrase, onAddDevice, onDismiss }: Props) {
  const steps = [
    { done: hasVault, text: "Create your vault" },
    { done: hasVault && phraseSaved, text: "Write down your recovery phrase", action: !phraseSaved ? { label: "Show it", run: onPhrase } : undefined },
    { done: deviceCount >= 2, text: "Add a second device", action: deviceCount < 2 ? { label: "Add device", run: onAddDevice } : undefined },
  ];
  const finished = steps.filter((s) => s.done).length;
  if (finished === steps.length) return null;
  return (
    <section className="checklist" aria-label="Setup progress">
      <div className="panelhead"><h3>Finish setting up · {finished} of {steps.length}</h3><button className="ghost" onClick={onDismiss}>Hide</button></div>
      <div className="progressbar" role="progressbar" aria-valuenow={finished} aria-valuemin={0} aria-valuemax={steps.length}><i style={{ width: `${(finished / steps.length) * 100}%` }} /></div>
      <ol>
        {steps.map((s) => (
          <li key={s.text} className={s.done ? "done" : ""}>
            <span className="tick">{s.done && <Check size={12} />}</span>{s.text}
            {s.action && <button className="ghost" onClick={s.action.run}>{s.action.label}</button>}
          </li>
        ))}
      </ol>
    </section>
  );
}
