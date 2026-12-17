# ClipVault privacy

- Clips, files and images are **encrypted on your device** (AES-256-GCM) before they leave it. The server and its database
  (SQLite or Supabase) only ever store ciphertext, timestamps, device names and hashed device logins.
- The encryption keys live only on your devices (and in your 24-word recovery phrase). We can't read your data and can't
  recover it for you if you lose all devices and the phrase.
- The app has no analytics, ads or trackers. It talks only to the ClipVault server address you enter.
- The app reads the clipboard only when you open it or tap Import, and uses the network only to sync with your server.
- You can delete your vault at any time from Settings; this removes everything from the server.
