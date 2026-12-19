import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { addClip, addFileClip, addImageBlob, copyToClipboard, deleteClip, pruneHistory, setFavorite } from "./clips.ts";
import { engine } from "./sync.ts";
import { useClips } from "./hooks/useClips.ts";
import { useSync } from "./hooks/useSync.ts";
import { usePref } from "./hooks/usePref.ts";
import { useToast } from "./hooks/useToast.ts";
import { useClipboardCapture } from "./hooks/useClipboardCapture.ts";
import { Header, MobileBar, Sidebar, type Tab } from "./components/Chrome.tsx";
import { ClipsPage } from "./components/ClipsPage.tsx";
import { DevicesPage, type Mode } from "./components/DevicesPage.tsx";
import { SettingsPage } from "./components/SettingsPage.tsx";
import { ApprovalDialog } from "./components/ApprovalDialog.tsx";
import { Tour } from "./components/Tour.tsx";
import { Onboarding, type StartChoice } from "./components/Onboarding.tsx";
import { Checklist } from "./components/Checklist.tsx";
import { PhraseDialog } from "./components/SecurityPanel.tsx";
import { KeyRound, RefreshCw, X } from "lucide-react";
import { onUpdateReady, protectStorage } from "./lib/pwa.ts";
import { canReadClipboard, readClipboardText } from "./lib/clipboard.ts";

interface InstallPrompt extends Event { prompt: () => Promise<void> }

const UNDO_MS = 6000;
const TITLES: Record<Tab, string> = { home: "Your clipboard", history: "All clips", devices: "Your devices", settings: "Settings" };
type Theme = "system" | "light" | "dark";

export default function App() {
  const { clips, ready, error } = useClips();
  const sync = useSync();
  const toast = useToast();

  // Delete with Undo: the clip disappears right away but is only really deleted after a few seconds.
  // (Nothing is removed from synced devices until then.) Leaving the page commits any pending delete.
  const [hidden, setHidden] = useState<Set<string>>(new Set());
  const shownClips = useMemo(() => (hidden.size ? clips.filter((c) => !hidden.has(c.id)) : clips), [clips, hidden]);
  const pendingDeletes = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const commitDelete = useCallback((id: string) => {
    const t = pendingDeletes.current.get(id);
    if (t === undefined) return;
    clearTimeout(t);
    pendingDeletes.current.delete(id);
    void deleteClip(id).finally(() => setHidden((h) => { const n = new Set(h); n.delete(id); return n; }));
  }, []);
  const onDelete = useCallback((c: { id: string }) => {
    const id = c.id;
    setHidden((h) => new Set(h).add(id));
    pendingDeletes.current.set(id, setTimeout(() => commitDelete(id), UNDO_MS));
    toast.show("Clip deleted.", {
      holdMs: UNDO_MS,
      action: {
        label: "Undo",
        run: () => {
          const t = pendingDeletes.current.get(id);
          if (t !== undefined) { clearTimeout(t); pendingDeletes.current.delete(id); }
          setHidden((h) => { const n = new Set(h); n.delete(id); return n; });
        },
      },
    });
  }, [commitDelete, toast.show]);
  useEffect(() => {
    const flush = () => { for (const id of [...pendingDeletes.current.keys()]) commitDelete(id); };
    window.addEventListener("pagehide", flush);
    return () => { window.removeEventListener("pagehide", flush); flush(); };
  }, [commitDelete]);
  const [tab, setTab] = useState<Tab>(new URLSearchParams(location.search).has("pair") ? "devices" : "home");
  const [favoritesOnly, setFavoritesOnly] = useState(false);
  const [install, setInstall] = useState<InstallPrompt | null>(null);
  const [autoCapture, setAutoCapture] = usePref("autoCapture", false);
  const [historyLimit, setHistoryLimit] = usePref("historyLimit", 1000);
  const [theme, setTheme] = usePref<Theme>("theme", "system");
  const [onboarded, setOnboarded] = usePref("onboarded", false);
  const [tourSeen, setTourSeen] = usePref("tourSeen", false);
  const [tourOpen, setTourOpen] = useState(false);
  const [checklistHidden, setChecklistHidden] = usePref("checklistHidden", false);
  const [connectMode, setConnectMode] = useState<Mode | undefined>(new URLSearchParams(location.search).has("pair") ? "join" : undefined);
  const [phraseOpen, setPhraseOpen] = useState(false);
  const [applyUpdate, setApplyUpdate] = useState<(() => void) | null>(null);

  // A newer version of the app was downloaded in the background: offer it instead of swapping it in mid-use.
  useEffect(() => onUpdateReady((apply) => setApplyUpdate(() => apply)), []);

  // Once the person has started using ClipVault, ask the browser to keep its storage (keys, unsent clips).
  useEffect(() => { if (onboarded) void protectStorage(); }, [onboarded]);

  // Start syncing if this device was paired in an earlier visit.
  useEffect(() => { void engine.resume(); }, []);

  // "Share to ClipVault" from the phone's share sheet (installed app): the page opens with ?text=…&url=… and we save it.
  useEffect(() => {
    const q = new URLSearchParams(location.search);
    const title = q.get("title")?.trim() ?? "", body = q.get("text")?.trim() ?? "", url = q.get("url")?.trim() ?? "";
    // Many apps repeat the title or the link inside the text; only add what isn't already there.
    const text = [title && !body.includes(title) ? title : "", body, url && !body.includes(url) ? url : ""].filter(Boolean).join("\n");
    if (!text.trim() && q.get("tab") !== "devices") return;
    if (q.get("tab") === "devices") setTab("devices");
    history.replaceState(null, "", location.pathname);
    if (text.trim()) void addClip(text).then(() => toast.show("Saved from share."), (e: Error) => toast.show(e.message));
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Apply the theme (the CSS also follows the device when set to "system").
  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") root.removeAttribute("data-theme"); else root.dataset.theme = theme;
  }, [theme]);

  // Keep history within the chosen limit (runs when the limit or the number of clips changes).
  useEffect(() => { void pruneHistory(historyLimit); }, [historyLimit, clips.length]);

  useEffect(() => { if (error) toast.show(error); }, [error]); // eslint-disable-line react-hooks/exhaustive-deps

  // "PWA install" button
  useEffect(() => {
    const onPrompt = (e: Event) => { e.preventDefault(); setInstall(e as InstallPrompt); };
    window.addEventListener("beforeinstallprompt", onPrompt);
    return () => window.removeEventListener("beforeinstallprompt", onPrompt);
  }, []);

  // Tell the user when clips arrive from another device.
  const seenReceived = useRef(0);
  useEffect(() => {
    const n = sync.received - seenReceived.current;
    seenReceived.current = sync.received;
    if (n > 0) toast.show(n === 1 ? "1 new clip from another device." : `${n} new clips from other devices.`);
  }, [sync.received]); // eslint-disable-line react-hooks/exhaustive-deps

  const onCaptured = useCallback(() => toast.show("Saved what you copied."), [toast.show]);
  useClipboardCapture(autoCapture, onCaptured);

  const go = (next: Tab, favorites = false) => { setTab(next); setFavoritesOnly(favorites); window.scrollTo({ top: 0, behavior: "smooth" }); };

  async function add(text: string): Promise<boolean> {
    try {
      const result = await addClip(text);
      toast.show(result === "added" ? (sync.config ? "Saved and syncing." : "Saved on this device.") : result === "bumped" ? "Already saved. Moved to the top." : "That clip is already at the top.");
      return true;
    } catch (e) {
      toast.show((e as Error).message);
      return false;
    }
  }

  async function addFiles(files: File[]) {
    let added = 0;
    for (const f of files) {
      try { await addFileClip(f); added++; } catch (e) { toast.show((e as Error).message); }
    }
    if (added) toast.show(added === 1 ? (sync.config ? "File saved and syncing." : "File saved on this device.") : `${added} files saved.`);
  }

  // Ctrl+V anywhere on the page (outside a text box) saves what was pasted.
  const pasteRef = useRef<(e: ClipboardEvent) => void>(() => undefined);
  pasteRef.current = (e) => {
    const t = e.target as HTMLElement;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable || tab === "settings") return;
    const files = [...(e.clipboardData?.files ?? [])];
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (files.length) { e.preventDefault(); void addFiles(files); }
    else if (text.trim()) { e.preventDefault(); void add(text); }
  };
  useEffect(() => {
    const h = (e: ClipboardEvent) => pasteRef.current(e);
    document.addEventListener("paste", h);
    return () => document.removeEventListener("paste", h);
  }, []);

  async function importFromClipboard() {
    try {
      // An image on the clipboard (a screenshot, a copied picture) becomes an image clip.
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const type = item.types.find((t) => t.startsWith("image/"));
          if (type) { await addImageBlob(await item.getType(type)); return toast.show(sync.config ? "Image saved and syncing." : "Image saved on this device."); }
        }
      }
    } catch { /* fall through to plain text */ }
    try {
      if (!canReadClipboard()) throw new Error();
      const text = await readClipboardText();
      if (!text.trim()) return toast.show("Clipboard is empty.");
      await add(text);
    } catch {
      toast.show("Clipboard permission blocked. Click the box above and press Ctrl+V instead.");
    }
  }

  async function copy(text: string): Promise<boolean> {
    try { await copyToClipboard(text); return true; }
    catch { toast.show("Clipboard access unavailable in this context."); return false; }
  }

  function choose(c: StartChoice) {
    setOnboarded(true);
    if (c === "local") return;
    setConnectMode(c);
    go("devices");
  }

  const crumb = tab === "history" && favoritesOnly ? "Favorites" : TITLES[tab];
  const showOnboarding = ready && !onboarded && !sync.config && clips.length === 0 && !new URLSearchParams(location.search).has("pair");
  // The first-run tour opens on the home page once setup is out of the way (and never on top of another dialog).
  const autoTour = ready && onboarded && !tourSeen && !showOnboarding && tab === "home" && !sync.pending[0] && !phraseOpen && !sync.needsPhraseSave && sync.status !== "waiting";
  const checklist = sync.config && sync.status !== "waiting" && !checklistHidden && (
    <Checklist
      hasVault
      phraseSaved={!sync.needsPhraseSave}
      deviceCount={sync.devices.length}
      onPhrase={() => setPhraseOpen(true)}
      onAddDevice={() => go("devices")}
      onDismiss={() => setChecklistHidden(true)}
    />
  );

  return (
    <div className="shell">
      <Sidebar tab={tab} favorites={favoritesOnly} go={go} sync={sync} />
      <main>
        <Header crumb={crumb} canInstall={!!install} onInstall={async () => { await install?.prompt(); setInstall(null); }} sync={sync} onSync={() => go("devices")} onHelp={() => setTourOpen(true)} />
        <div className="content">
          {applyUpdate && (
            <div className="banner info" role="status">
              <RefreshCw size={16} />
              <span><b>A new version of ClipVault is ready.</b> Reload to use it. Your clips and settings stay as they are.</span>
              <button className="primary" onClick={applyUpdate}>Reload</button>
            </div>
          )}
          {sync.needsPhraseSave && (
            <div className="banner">
              <KeyRound size={16} />
              <span><b>Write down your recovery phrase.</b> It's the only way back in if you lose all your devices.</span>
              <button className="primary" onClick={() => setPhraseOpen(true)}>Show it</button>
            </div>
          )}
          <div className="page" key={tab + String(favoritesOnly)}>
            {tab === "home" || tab === "history" ? (
              <ClipsPage
                title={TITLES[tab]}
                favoritesOnly={favoritesOnly}
                ready={ready}
                clips={shownClips}
                devices={sync.devices}
                myDeviceId={sync.config?.deviceId ?? "local"}
                onAdd={add}
                onFiles={addFiles}
                onImport={importFromClipboard}
                onCopy={copy}
                onFavorite={(c) => setFavorite(c.id, !c.favorite)}
                onDelete={onDelete}
                notify={toast.show}
                syncing={!!sync.config}
                above={tab === "home" ? checklist : undefined}
              />
            ) : tab === "devices" ? (
              <DevicesPage sync={sync} notify={toast.show} initialMode={connectMode} />
            ) : (
              <SettingsPage onTour={() => setTourOpen(true)} install={install ? async () => { await install.prompt(); setInstall(null); } : null} sync={sync} autoCapture={autoCapture} setAutoCapture={setAutoCapture} historyLimit={historyLimit} setHistoryLimit={setHistoryLimit} notify={toast.show} theme={theme} setTheme={setTheme} />
            )}
          </div>
          <footer>CLIPVAULT　·　YOUR CLIPBOARD, ORGANIZED.</footer>
        </div>
      </main>
      <MobileBar tab={tab} favorites={favoritesOnly} go={go} />
      {sync.pending[0] && <ApprovalDialog key={sync.pending[0].id} device={sync.pending[0]} notify={toast.show} />}
      {phraseOpen && <PhraseDialog mustConfirm={sync.needsPhraseSave} onClose={() => setPhraseOpen(false)} notify={toast.show} />}
      {showOnboarding && <Onboarding onChoose={choose} />}
      {(tourOpen || autoTour) && <Tour synced={!!sync.config} onClose={() => { setTourSeen(true); setTourOpen(false); }} />}
      {toast.message && (
        <div className="toast" role="status" key={toast.message}>
          <span className="toasttext">{toast.message}</span>
          {toast.action && <button className="toastaction" onClick={() => { toast.action?.run(); toast.clear(); }}>{toast.action.label}</button>}
          <button onClick={toast.clear} aria-label="Dismiss"><X /></button>
        </div>
      )}
    </div>
  );
}
