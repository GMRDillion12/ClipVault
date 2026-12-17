# Using Supabase as the ClipVault database

ClipVault's server can keep everything in a hosted Postgres database (Supabase) instead of a local SQLite file.
Your phone and laptop still talk to the **ClipVault server**; the server talks to Supabase. So you need two things:

1. a Supabase project (the database), and
2. the ClipVault server running somewhere that is always on and reachable over HTTPS (see [Where to run the server](#where-to-run-the-server)).

Supabase never sees your clips. Everything is encrypted on your devices first (see README, "Encryption"); the database
only holds ciphertext, device login hashes and timestamps.

## 1. Create the database

1. supabase.com > New project. Pick a region near you and save the **database password** somewhere safe.
2. Click **Connect** (top of the project) and copy the **Session pooler** connection string. It looks like
   `postgresql://postgres.abcdefgh:[YOUR-PASSWORD]@aws-0-xx-xxxx-1.pooler.supabase.com:5432/postgres`.
   - Use the **session pooler** (port 5432). The "direct" connection is IPv6-only on many plans and often fails from home networks and some hosts.
   - Don't use the "transaction pooler" (port 6543): ClipVault uses transactions and explicit locks.
3. Replace `[YOUR-PASSWORD]` with your password (URL-encode special characters such as `@` as `%40`).

You do **not** need to create any tables. The server creates them on first start (and turns on Row Level Security, so
Supabase's public API key cannot read them).

## 2. Point the server at it

In `server/.env` (or your host's environment settings):

```
DATABASE_URL=postgresql://postgres.abcdefgh:YOUR-PASSWORD@aws-0-xx-xxxx-1.pooler.supabase.com:5432/postgres
SETUP_KEY=a-long-random-string
VAULT_FILE_MB=100
```

Then `npm install && npm start` in `server/`. The first start prints no errors and `GET /api/health` returns `{"ok":true}`.
When `DATABASE_URL` is set, `DB_PATH` is ignored. Never commit the connection string or put it in the web app: it is a
server secret.

**Troubleshooting**
- `self-signed certificate in certificate chain`: Supabase's pooler uses its own certificate authority. Quick fix: set
  `PG_SSL_INSECURE=1`. This still encrypts the connection but doesn't verify the server's identity; for strict
  verification download the CA certificate from Supabase (Database settings) and set `NODE_EXTRA_CA_CERTS=/path/to/prod-ca-2021.crt`.
- `password authentication failed`: the password is wrong or not URL-encoded.
- `ENOTFOUND` / `ETIMEDOUT`: you used the direct connection on an IPv4-only network. Use the session pooler string.

## Where to run the server

Supabase hosts the database, not this server. Pick one:

| Option | Notes |
|---|---|
| A small VPS + Docker (see DEPLOY.md, section A) | Simplest, ~$4-6/month, gives you HTTPS with a domain via Caddy. |
| Fly.io / Railway / Render | `Dockerfile` in this repo works. Set the env vars above. Keep **one** instance (see below). |
| Your own PC + Tailscale / Cloudflare Tunnel | Free, but the PC must stay on. |

## Things to know

- **Run one server instance.** Live "something changed" notifications are sent from the server's memory, so with two
  instances a phone connected to one wouldn't hear about changes made through the other (it would still catch up on its
  next sync). One instance is plenty for personal use.
- **Free-tier limits.** Supabase free projects have a small database (500 MB at the time of writing) and may pause after a
  period of inactivity. Files and images are stored inside the database, so keep `VAULT_FILE_MB` small. Check
  Supabase's current limits before relying on it.
- **Backups.** `npm run backup` is for SQLite only. With Supabase use its dashboard backups or `pg_dump`.
- **Moving from SQLite to Supabase** isn't automatic: a new database starts empty and devices pair again. (Your clips
  re-sync from any device that still has them after you set up the vault again.)
- **Security:** the database password gives full access to the (encrypted) data. Rotate it in Supabase if it leaks. Row Level
  Security is enabled with no policies, and the `anon` / `authenticated` roles are denied, so the Supabase REST API
  exposes nothing from these tables.
