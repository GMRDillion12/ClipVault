import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Clipboard, Search, X } from "lucide-react";
import { ClipCard } from "./ClipCard.tsx";
import { QuickAdd } from "./QuickAdd.tsx";
import type { Clip, ClipKind, DeviceInfo } from "../types.ts";

type Filter = "ALL" | ClipKind;
const FILTERS: { id: Filter; label: string }[] = [
  { id: "ALL", label: "All" }, { id: "TEXT", label: "Text" }, { id: "LINK", label: "Links" },
  { id: "CODE", label: "Code" }, { id: "IMAGE", label: "Images" }, { id: "FILE", label: "Files" },
];

interface Props {
  title: string;
  favoritesOnly: boolean;
  ready: boolean;
  clips: Clip[];
  devices: DeviceInfo[];
  myDeviceId: string | undefined;
  onAdd: (text: string) => Promise<boolean>;
  onFiles: (files: File[]) => Promise<void>;
  onImport: () => void;
  onCopy: (text: string) => Promise<boolean>;
  onFavorite: (clip: Clip) => void;
  onDelete: (clip: Clip) => void;
  notify: (message: string) => void;
  syncing: boolean;
  /** Shown above the list (setup checklist, banners). */
  above?: ReactNode;
}

export function ClipsPage(p: Props) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("ALL");
  const searchRef = useRef<HTMLInputElement>(null);
  const names = useMemo(() => new Map(p.devices.map((d) => [d.id, d.name])), [p.devices]);

  // "/" jumps to search, like most web apps.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key === "/" && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !t.isContentEditable) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  const base = useMemo(() => p.clips.filter((c) => !p.favoritesOnly || c.favorite), [p.clips, p.favoritesOnly]);
  const counts = useMemo(() => {
    const n: Record<string, number> = { ALL: base.length };
    for (const c of base) n[c.kind] = (n[c.kind] ?? 0) + 1;
    return n;
  }, [base]);
  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return base.filter((c) => (filter === "ALL" || c.kind === filter) && (!q || c.content.toLowerCase().includes(q)));
  }, [base, query, filter]);

  const empty = p.clips.length === 0;
  const heading = p.favoritesOnly ? "Your favorites" : p.title;

  return (
    <>
      <section className="welcome">
        <div>
          <label>YOUR PERSONAL CLIPBOARD</label>
          <h1>{heading}<i>.</i></h1>
          <p>Everything you copy, on every device, in one place.</p>
        </div>
      </section>

      {p.above}

      <QuickAdd onSave={p.onAdd} onFiles={p.onFiles} onImport={p.onImport} />

      {!empty && (
        <div className="toolbar">
          <div className="chips" role="tablist" aria-label="Filter clips">
            {FILTERS.filter((f) => f.id === "ALL" || counts[f.id]).map((f) => (
              <button key={f.id} role="tab" aria-selected={filter === f.id} className={"chip" + (filter === f.id ? " on" : "")} onClick={() => setFilter(f.id)}>
                {f.label}<em>{counts[f.id] ?? 0}</em>
              </button>
            ))}
          </div>
          <div className="search">
            <Search />
            <input ref={searchRef} placeholder="Search clips" aria-label="Search clips" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={(e) => { if (e.key === "Escape") { setQuery(""); e.currentTarget.blur(); } }} />
            {query ? <button onClick={() => setQuery("")} aria-label="Clear search"><X /></button> : <kbd>/</kbd>}
          </div>
        </div>
      )}

      {!p.ready ? (
        <div className="grid" style={{ marginTop: 18 }}>{[0, 1, 2].map((i) => <div key={i} className="skel" />)}</div>
      ) : visible.length === 0 ? (
        <div className="empty" style={{ marginTop: empty ? 18 : 0 }}>
          <div className="emptyicon"><Clipboard /></div>
          <h3>{empty ? (p.favoritesOnly ? "No favorites yet" : "Your vault is waiting") : "Nothing matches"}</h3>
          <p>{empty ? (p.favoritesOnly ? "Tap the heart on any clip to keep it here." : "Paste something above, press Ctrl+V anywhere on this page, or import what's on your clipboard.") : "Try another search or filter."}</p>
          {!empty && (query || filter !== "ALL") && <button className="ghost" onClick={() => { setQuery(""); setFilter("ALL"); }}>Clear filters</button>}
        </div>
      ) : (
        <>
          <p className="counts">{visible.length} {visible.length === 1 ? "clip" : "clips"}</p>
          <div className="grid">
            {visible.map((c, i) => (
              <ClipCard
                key={c.id}
                clip={c}
                index={i}
                from={c.deviceId !== p.myDeviceId ? names.get(c.deviceId) : undefined}
                onCopy={p.onCopy}
                onFavorite={p.onFavorite}
                onDelete={p.onDelete}
                notify={p.notify}
                syncing={p.syncing}
              />
            ))}
          </div>
        </>
      )}
    </>
  );
}
