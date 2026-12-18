# ClipVault as an installable web app (PWA) with Supabase

Result: you open **https://your-clipvault-address** on any phone or computer, tap *Install*, and ClipVault is an app on your
home screen/desktop. It syncs through Supabase. No app store, no APK.

```
 phone / laptop (installed web app)  ──HTTPS──▶  ClipVault server (serves the app + API)  ──▶  Supabase Postgres
        encrypts everything                          sees only ciphertext                       stores only ciphertext
```

You need three things, all possible for free or a few dollars: a **Supabase project**, a **GitHub repo**, and a **host for the
server**. About 20 minutes.

## 1. Supabase (the database)
Follow [SUPABASE.md](SUPABASE.md) steps 1 to 2: create the project, copy the **Session pooler** connection string,
fill in your password. Keep it for step 3. (No tables to create: the server does it.)

## 2. Put the code on GitHub
Create a **private** repo (it can be private for this route) and push this whole folder.
Check that `.env` and database files are not included (`.gitignore` already blocks them).

## 3. Host the server (pick one)

### A. Render (simplest, free plan available)
1. render.com > **New > Blueprint** > connect the repo. It reads `render.yaml`.
2. Paste your `DATABASE_URL` when asked. Deploy. The first build takes a few minutes.
3. Open the service's **Environment** tab and copy `SETUP_KEY`. Your address is `https://<name>.onrender.com`.
4. Free plan note: Render may put an idle free service to sleep; the first visit afterwards is slow, and live updates only work
   while it's awake. For always-on, use a paid plan or option B.

   **Waking up the server.** After about 15 minutes with no visitors, the free plan puts the server to sleep. The next sync can take
   up to a minute, and the app will say "Waking server…" while it waits. Nothing is lost; your clips stay on the device and sync once
   it's up. To avoid the wait, either:
   - upgrade the Render service to a paid plan (always on), or
   - point a free uptime pinger (UptimeRobot, cron-job.org) at `https://<name>.onrender.com/api/health` every 10 minutes. This
     usually keeps a free service awake, but Render can change its free-plan rules, so don't rely on it forever.

### B. Fly.io (always on, small monthly cost)
```
fly launch --no-deploy --copy-config
fly secrets set DATABASE_URL="postgresql://…" SETUP_KEY="$(openssl rand -hex 24)"
fly deploy
```
Your address is `https://<app-name>.fly.dev`. Keep `SETUP_KEY` somewhere safe.

### C. A VPS or your own PC
Use the Docker + Caddy route in [DEPLOY.md](DEPLOY.md) (section A) and add `DATABASE_URL` to its `.env`.

**Run one server instance only** (see SUPABASE.md, "Things to know").

## 4. Create your vault and install the app
1. On your **phone**, open your address in Chrome (Android) or Safari (iPhone).
2. Pick *Set up my first device*. The server address is filled in; enter your **setup key**, create the vault.
3. **Write down the 24-word recovery phrase** when asked. It's the only way back in if all your devices are lost.
4. Install: Android Chrome shows an **Install** button (or ⋮ menu > *Install app*). On iPhone: Share > **Add to Home Screen**.
   *Settings > Install as an app* shows exactly what to tap on your device.
5. On your **laptop**, open the same address, choose *Join a vault*, and pair with the code or QR from the phone's Devices
   page. Install it there too (Chrome/Edge address-bar install icon).

## What "installed" gives you, and what it can't
- Opens full-screen like an app, works offline (clips are saved on the device and sync when you're back online), gets updates
  automatically (you're offered a *Reload* when a new version is ready).
- Browsers can't watch the clipboard in the background. ClipVault captures when you open it, tap Import, or press Ctrl+V.
  For automatic capture on a computer, use the desktop companion (`companion/README.md`).
- On Android, installed ClipVault appears in the share sheet ("Share to ClipVault"). iPhone doesn't support that for web apps.
- **iPhone note:** Safari may delete a web page's stored data after about 7 days without a visit (when it isn't installed to the
  home screen). Install it to the home screen and keep your recovery phrase.

## Updating later
Push changes to GitHub; Render/Fly redeploy. Installed apps notice the new version, download it in the background and show
**"A new version of ClipVault is ready. Reload."** Your clips and keys stay put.
