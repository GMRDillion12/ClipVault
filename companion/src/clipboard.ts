/** Reading and writing the system clipboard with the tools each OS already has. Text only. */
import { execFile, spawn } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";

export interface ClipboardBackend {
  name: string;
  read(): Promise<string | null>;
  write(text: string): Promise<void>;
}

const run = (cmd: string, args: string[], timeout = 4000) =>
  new Promise<string | null>((resolve) => {
    execFile(cmd, args, { timeout, maxBuffer: 2 * 1024 * 1024, encoding: "utf8", windowsHide: true }, (err, stdout) => resolve(err ? null : stdout));
  });

const feed = (cmd: string, args: string[], text: string) =>
  new Promise<void>((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${cmd} exited with ${code}`))));
    child.stdin.end(text);
  });

const has = async (cmd: string) => (await run(process.platform === "win32" ? "where" : "which", [cmd])) !== null;

/** Used by tests (and handy for trying things out): the "clipboard" is a plain file. */
export function fileBackend(path: string): ClipboardBackend {
  return {
    name: `file:${path}`,
    read: async () => (existsSync(path) ? readFileSync(path, "utf8") : null),
    write: async (text) => writeFileSync(path, text),
  };
}

export async function detectBackend(): Promise<ClipboardBackend> {
  if (process.env.CLIPVAULT_CLIPBOARD_FILE) return fileBackend(process.env.CLIPVAULT_CLIPBOARD_FILE);

  if (process.platform === "darwin") {
    return { name: "pbpaste/pbcopy", read: () => run("pbpaste", []), write: (t) => feed("pbcopy", [], t) };
  }
  if (process.platform === "win32") {
    const utf8 = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;[Console]::InputEncoding=[Text.Encoding]::UTF8;";
    return {
      name: "PowerShell Get-Clipboard",
      read: async () => {
        const out = await run("powershell", ["-NoProfile", "-NonInteractive", "-Command", utf8 + "Get-Clipboard -Raw"]);
        return out === null ? null : out.replace(/\r?\n$/, "");
      },
      write: (t) => feed("powershell", ["-NoProfile", "-NonInteractive", "-Command", utf8 + "Set-Clipboard -Value ([Console]::In.ReadToEnd())"], t),
    };
  }
  // Linux and the BSDs: Wayland first, then X11.
  if (process.env.WAYLAND_DISPLAY && (await has("wl-paste"))) {
    return { name: "wl-paste/wl-copy", read: () => run("wl-paste", ["--no-newline"]), write: (t) => feed("wl-copy", [], t) };
  }
  if (await has("xclip")) {
    return { name: "xclip", read: () => run("xclip", ["-selection", "clipboard", "-o"]), write: (t) => feed("xclip", ["-selection", "clipboard", "-i"], t) };
  }
  if (await has("xsel")) {
    return { name: "xsel", read: () => run("xsel", ["-ob"]), write: (t) => feed("xsel", ["-ib"], t) };
  }
  throw new Error("No clipboard tool found. On Linux install one of: wl-clipboard (Wayland) or xclip / xsel (X11).");
}
