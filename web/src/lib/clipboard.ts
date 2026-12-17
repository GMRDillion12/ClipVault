/** Clipboard helpers (browser). Kept in one place so every read/write goes through the same code. */
export const canReadClipboard = (): boolean => !!navigator.clipboard?.readText;

export async function readClipboardText(): Promise<string> {
  return navigator.clipboard.readText();
}

export async function writeClipboardText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}
