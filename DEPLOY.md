# Putting ClipVault on real HTTPS

Browsers only allow encryption and clipboard features on **https://** pages (or `localhost`). So every device other than
the one running the server needs an HTTPS address. Pick one:

| You have | Use | Warnings on phones? |
|---|---|---|
| A domain + a small VPS | **A. Docker + Caddy** | none |
| No domain, devices you own | **B. Tailscale** | none |
| No domain, want a public link | **C. Cloudflare Tunnel** | none |
| Just trying it at home | **D. Home-network HTTPS** | yes, until you trust the certificate |

Using Supabase for the database? See [SUPABASE.md](SUPABASE.md); it combines with any option below.

In every case: set a `SETUP_KEY` (so only you can create a vault) and run `npm run backup` on a schedule.

## A. Docker + Caddy (a domain on a VPS)
1. Point `clips.example.com` at the server's IP. Open ports 80 and 443.
2. Next to `docker-compose.yml`, create `.env`:
   ```
   DOMAIN=clips.example.com
   SETUP_KEY=a-long-random-string
   ```
3. `docker compose up -d --build`. Caddy fetches and renews the certificate by itself.
4. Open `https://clips.example.com` on any device → **Devices**.

Update later: `git pull` (or copy the new files), then `docker compose up -d --build`. Your data lives in the `clipvault-data` volume.
Backup: `docker compose exec clipvault npx tsx scripts/backup.ts` writes into the container, so copy the file out with
`docker compose cp clipvault:/app/backups ./backups`. (Or back up the volume.)

## B. Tailscale (no domain, no open ports)
Install [Tailscale](https://tailscale.com) on the server and on every device (free for personal use), then on the server:
```
cd server && npm start                # port 8787
tailscale serve --bg 8787             # gives you https://YOUR-MACHINE.YOUR-TAILNET.ts.net with a real certificate
```
Open that address on your devices (they must be signed into your Tailscale network). Start the server with `TRUST_PROXY=true`.
Nothing is exposed to the public internet. You must enable HTTPS in the Tailscale admin console once (DNS → HTTPS Certificates).

## C. Cloudflare Tunnel
Install `cloudflared`, then for a permanent address on a domain you own in Cloudflare:
`cloudflared tunnel --url http://localhost:8787` (quick, temporary `*.trycloudflare.com` link) or set up a named tunnel
(see Cloudflare's docs) pointing at `http://localhost:8787`. Use `TRUST_PROXY=true`.

## D. Home-network HTTPS (testing on your own Wi-Fi)
```
cd server
npm run cert -- IP:192.168.1.50      # your computer's LAN address
TRUST_PROXY=true npm start           # terminal 1
npm run https                        # terminal 2:  https://192.168.1.50:8443
```
This uses a self-signed certificate, so each browser shows a warning the first time. For a smooth experience install
[mkcert](https://github.com/FiloSottile/mkcert), run `mkcert -install`, and make the certificate with
`mkcert -cert-file certs/clipvault.pem -key-file certs/clipvault-key.pem localhost 127.0.0.1 192.168.1.50`; then trust mkcert's
root certificate on your phone. Not verified: whether every phone browser treats a click-through warning as a secure page.
If a phone still says "Encryption needs a secure page", use option B instead.

**USB shortcut for an Android phone** (no certificates at all): enable USB debugging, run `adb reverse tcp:5173 tcp:5173`
(dev server) or `adb reverse tcp:8787 tcp:8787` (production server), and open `http://localhost:…` on the phone.

## What the server sends
Every response carries `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY` and a Permissions-Policy.
Over HTTPS it adds `Strict-Transport-Security`. The app itself gets a strict Content-Security-Policy (own scripts only, API on
the same origin, Google Fonts allowed). Because of that policy the web app must talk to the server it was loaded from; to use a
different server address, serve the app from that server.
