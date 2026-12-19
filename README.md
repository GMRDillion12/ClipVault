# ClipVault

Copy on one device, paste on any other. A clipboard history that syncs across 2, 3 or more devices through **your own server**.

```
web/        React + TypeScript + Vite app (works offline, installable as a PWA, Android "Share to ClipVault")
server/     Fastify + SQLite sync server (Node 22.12+, no native modules to build)
companion/  Desktop helper that captures your clipboard in the background (Windows, macOS, Linux)
```

## Run it (development)

Terminal 1 — the server:
```bash
cd server
npm install
npm run dev          # http://localhost:8787
```

Terminal 2 — the web app:
```bash
cd web
npm install
npm run dev          # http://localhost:5173  (/api is proxied to the server)
```

Open the app → **Devices** → **New vault**, then write down the 24-word recovery phrase it shows.
(Adding a second device: on the first one tap **Add a device**. It shows a **QR code** and an 8-character **code**.
On the new device, scan the QR with its camera app, which opens ClipVault with everything filled in, or type the code under **Join**.
Chrome and Android browsers also get a **Scan QR code** button inside the app.) Leave "Server address" as the page address
(or type `http://localhost:8787`). Then on a second browser/profile/phone open the app → **Devices** →
**Join**, and get the code from the first device's **Add a device** button.

Phone on the same Wi-Fi: open `http://YOUR_COMPUTER_IP:5173`. Browsers only allow clipboard access on
HTTPS or localhost, so the copy/import buttons may be blocked on plain-HTTP LAN addresses. Use HTTPS (below) for real use.

## Deploy (one server, one address)

**Full guide: [DEPLOY.md](DEPLOY.md)** (Docker + Caddy with automatic HTTPS, Tailscale, Cloudflare Tunnel, home-network HTTPS).

Quick version:
```bash
echo "DOMAIN=clips.example.com
SETUP_KEY=choose-a-long-random-string" > .env
docker compose up -d --build            # app + API + automatic HTTPS
```
Or without Docker: `cd web && npm run build`, then in `server/`: `cp .env.example .env`, set `SETUP_KEY`, `STATIC_DIR=../web/dist`,
`TRUST_PROXY=true`, and `npm start` behind any HTTPS proxy. The server then serves both the app and the API from one origin.
Back up with `npm run backup` (see Housekeeping).
(Docker and the production server were not run in the environment this was built in; the HTTPS front, security headers and
the store were.)

## Encryption (end to end)

Clips are encrypted in the browser (AES-256-GCM) before they leave the device. Your server and its database only ever hold
scrambled data. The key is made on your first device and is never sent to the server in readable form.

**Adding a device:** the new device joins with the pair code, then shows a **12-digit safety code**. Your already-connected
device pops up an approval box with its own code. If they match, tap approve; the key travels from device to device,
wrapped so only the new device can open it. If the codes differ, tap Reject (a dishonest server would cause that).

**Recovery phrase:** when you create a vault, ClipVault asks you to write down **24 words**. They *are* your key, in words.
If every device is lost, **Devices → Recover** + the 24 words gets you back in. Use **Devices → Security → Test my phrase**
to check your paper copy. The phrase is deliberately never copyable (ClipVault would sync it as a clip). The word list is
ClipVault's own, not BIP-39: don't type these words into a crypto wallet or vice versa.

**Changing the key (rotation):** removing a device offers **Remove and change key**. ClipVault makes a new key, gives it to
every remaining device, re-encrypts your clips, and locks the removed device out of everything new. **Devices → Security →
Change encryption key** does the same without removing anyone. After a change the recovery phrase is **new**; the old words
stop working, so write the new ones down (a banner reminds you until you confirm).
To stop a dishonest server from slipping in a fake device at that moment, every device carries a signature made with the
vault key, and a device refuses to rotate if any signature is missing or wrong.

What the server can still see: when you sync, how many clips, their sizes and timestamps, and your device names.
It cannot see clip text, kind, favorites, or whether two clips have the same content.

Things to know:
- **HTTPS (or localhost) is required.** Browsers only provide encryption on secure pages, so sync is blocked on plain `http://`.
- **If every device is gone AND you lost the phrase, the synced clips are unrecoverable.** That's the price of the server being unable to read them.
- Anyone with the 24 words can read your clips and join your vault. Treat them like a master password.
- A removed device keeps the old key and whatever it had already downloaded; only a key change protects what comes next.
- Local copies on each device are stored unencrypted in the browser, like any web app's data. Exported JSON files are unencrypted too.
- **Upgrading from v0.4 or earlier:** the database format changed (version 4). Delete `server/data/clipvault.db*` once (the server tells you if it finds an old one), disconnect each device, and create the vault again. Your clips stay on each device and re-upload.

## Images and files

Attach, drop or paste an image or file (up to 10 MB each) in **New clip**, or use **Import clipboard** to grab a copied image or screenshot.
Files are encrypted on your device (AES-256-GCM, with the same vault key) before upload; the server stores scrambled bytes and
can't tell what they are. It can see sizes and when they were uploaded. Images up to 5 MB download in the background so
previews appear; other files download when you tap **Save**. A vault holds up to 1 GB of files.
- Deleting a clip deletes its file from the server. Uploads that never got attached to a clip are removed after a day.
- After a key change, new files use the new key; files uploaded earlier stay sealed with the old key (still readable by your devices, not by the removed one).
- **Export JSON is text only**; files aren't included.
- The upgrade from v0.5 is automatic (no need to delete the database). Browsers store a local copy of each file unencrypted, like the text clips.
- Copying an image back to the clipboard works in Chrome, Edge and Safari; Firefox may refuse, so use **Save** there.

## Installable web app (PWA) with Supabase

- **DEPLOY-PWA.md**: start here. Supabase + one host + install on your phone and laptop, step by step.
- **SUPABASE.md**: the database part in detail (`DATABASE_URL`). **PRIVACY.md**: what is and isn't stored.

## First-run tour

New users get a short, skippable five-step tour the first time they reach the home page (what a clip is, how to save and reuse one, what each tab does, how to add a device, why the recovery phrase matters). It can be replayed from the **?** button in the header or from Settings > Quick tour. To change the wording, edit `web/src/components/Tour.tsx`. To show it again on a browser, clear the `clipvault:tourSeen` entry in local storage.

## Naming devices

On the Devices page, tap the pencil next to any device to rename it (e.g. "Don's Pixel", "School PC"). Any approved device can rename any device. Other devices see the new name when they open the Devices page, or within 5 minutes.

## Housekeeping

- **History limit** (Settings): old non-favorite clips are deleted automatically past 100 / 500 / 1,000 / unlimited.
- **Clear clips**, **Export / Import JSON** (Settings).
- **Delete vault** (Devices → Danger zone) erases everything from the server and signs out every device.
- **Backup the server:** `cd server && npm run backup` writes a consistent copy to `server/backups/`. Safe while the server runs. Backups are encrypted data, so they're useless without your devices or phrase.

## How sync works

- Each clip has a random id made on the device, so devices can create clips while offline.
- Edits are saved locally first and marked "dirty", then pushed. Newest edit wins per clip.
- Deleting leaves an empty tombstone so the delete reaches devices that were offline.
- The server numbers every change; each device remembers the last number it saw and only fetches newer ones.
- A live event stream tells other devices to sync right away; polling every 60 s is the fallback.
- New devices join with a single-use 8-character code that expires after 5 minutes. Any device can be removed from the Devices page.

## Background capture
`companion/` is a small program for Windows, macOS and Linux that watches the clipboard and syncs every copy, using the same
encryption and pairing as the app. See [companion/README.md](companion/README.md). On Android, install the web app and use
**Share → ClipVault**.

## Tests
```bash
cd server && npm test     # pairing, key handoff, 3-device sync, conflicts, deletes, key rotation, recovery, and a full end-to-end lifecycle check
TEST_DATABASE_URL=postgresql://… npm run test:pg   # same suite against a real Postgres (needs the `psql` client installed)
cd web && npm test        # encryption (clips and files), merge rules and helpers
```

## Known limits (next steps)
- Browsers can't watch the clipboard in the background. The web app captures when you return to it (Settings → toggle) or when you press Ctrl+V on the page; for truly automatic capture on a computer use the **companion** (see `companion/README.md`).
- QR generator is built in (no library). It handles links up to 213 characters, which is plenty for pair links.
- The QR code holds a pair link, so the phone has to be able to open your app's address (not `localhost`). The code and link expire after 5 minutes and work once; adding the device still needs your approval.
- Not yet: renaming a device, capturing copied images in the background, a native phone app (iOS can't read the clipboard in the background at all).
