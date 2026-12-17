# ClipVault desktop companion

A browser tab can't watch your clipboard while it's in the background. This small program can. It runs on your Windows,
macOS or Linux computer, notices whenever you copy text, encrypts it and syncs it to your vault. The copy then appears in
ClipVault on all your other devices, just like a clip saved in the app. Same encryption, same server, same pairing.

Needs Node 22.12 or newer.

## Set up (once)
```bash
cd companion
npm install
npm run join -- --server https://clips.example.com --code ABCD2345 --name "Desk PC"
```
1. In ClipVault on a connected device: **Devices → Add a device**, and use the code it shows.
2. The companion prints a **12-digit safety code**. Your connected device shows an approval box with a code.
   **Approve only if they match.**
3. Then start it:
```bash
npm start                      # watches the clipboard and syncs
npm start -- --mirror          # also puts clips copied on your other devices onto this computer's clipboard
```
Lost every device? `npm run join` can be replaced by
`npx tsx src/companion.ts recover --server https://… --phrase "your 24 words"`.

Other commands: `npx tsx src/companion.ts status` and `... unlink`.

## What it does and doesn't do
- Captures **text** up to 256 KB. Images and files are not captured (use the web app).
- Skips whatever was already on the clipboard when it started, and never sends back text that it put there itself (`--mirror`).
- Needs a clipboard tool: macOS `pbpaste`/`pbcopy` (built in), Windows PowerShell (built in), Linux `wl-clipboard` (Wayland) or `xclip`/`xsel` (X11).
- Keeps its keys in `~/.clipvault/companion.json` (owner-only permissions). Anyone who can read that file can read your clips,
  so protect your user account like you'd protect a password manager. Remove the device in the web app (**Remove and change key**) if the computer is lost.
- Passwords copied from a password manager will be captured too. Most password managers clear the clipboard after ~30 seconds,
  but the companion will already have synced it. Stop it (`Ctrl+C`) before copying secrets, or keep it off on shared computers.
- After the key changes it picks up the new key by itself. If it was removed from the vault it stops and tells you.

## Start it automatically
**Windows:** press `Win+R`, type `shell:startup`, and add a shortcut to a `.bat` file containing
`cd /d C:\path\to\clipvault\companion && npm start -- --mirror` (set the shortcut to run minimized).

**macOS:** create `~/Library/LaunchAgents/app.clipvault.companion.plist` (adjust the paths), then
`launchctl load ~/Library/LaunchAgents/app.clipvault.companion.plist`:
```xml
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>Label</key><string>app.clipvault.companion</string>
  <key>WorkingDirectory</key><string>/Users/YOU/clipvault/companion</string>
  <key>ProgramArguments</key><array><string>/usr/local/bin/npm</string><string>start</string></array>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
</dict></plist>
```

**Linux (systemd, per user):** `~/.config/systemd/user/clipvault.service`, then `systemctl --user enable --now clipvault`:
```ini
[Unit]
Description=ClipVault companion
[Service]
WorkingDirectory=%h/clipvault/companion
ExecStart=/usr/bin/npm start
Restart=always
[Install]
WantedBy=default.target
```
(It needs your desktop session's clipboard, so a *user* service started after login is the right kind.)

## Phones
- **Android:** install ClipVault from Chrome (**⋮ → Install app**). It then appears in the **Share** menu: share any text or
  link to ClipVault and it's saved and synced. You can also turn on *Capture clipboard when I return to ClipVault* in Settings.
- **iPhone/iPad:** Safari doesn't allow background clipboard access. Add ClipVault to the Home Screen and paste with **Ctrl/⌘+V**
  on the page, or tap *Import clipboard*. A native app would be needed for more.

## Honest status
Tested end to end against a browser device with a file standing in for the clipboard (capture, mirror, no echo, key change).
The real clipboard tools (`pbpaste`, PowerShell, `xclip`, `wl-paste`) and the autostart recipes above have **not** been run.
