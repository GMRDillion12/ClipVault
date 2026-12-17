/**
 * A tiny HTTPS front for the ClipVault server, for your home network.
 * Browsers only allow encryption and clipboard features on https:// pages, so phones can't use plain http://192.168...
 *
 *   1. npm run cert                      (makes certs/clipvault.pem and clipvault-key.pem)
 *   2. npm start                         (the normal server, port 8787)
 *   3. npm run https                     (this: https://YOUR-IP:8443  ->  http://localhost:8787)
 *
 * A self-signed certificate shows a warning until you trust it on each device (see DEPLOY.md). For a real domain
 * or no warnings at all, use Caddy (docker-compose.yml) or Tailscale instead.
 */
import { createServer } from "node:https";
import { request } from "node:http";
import { readFileSync } from "node:fs";

const CERT = process.env.TLS_CERT ?? "./certs/clipvault.pem";
const KEY = process.env.TLS_KEY ?? "./certs/clipvault-key.pem";
const PORT = Number(process.env.HTTPS_PORT ?? 8443);
const TARGET_PORT = Number(process.env.PORT ?? 8787);

let tls: { cert: Buffer; key: Buffer };
try {
  tls = { cert: readFileSync(CERT), key: readFileSync(KEY) };
} catch {
  console.error(`Can't read ${CERT} / ${KEY}. Run "npm run cert" first.`);
  process.exit(1);
}

createServer(tls, (req, res) => {
  const upstream = request(
    {
      host: "127.0.0.1", port: TARGET_PORT, method: req.method, path: req.url,
      headers: { ...req.headers, "x-forwarded-proto": "https", "x-forwarded-for": req.socket.remoteAddress ?? "" },
    },
    (up) => {
      res.writeHead(up.statusCode ?? 502, up.headers);
      up.pipe(res); // streams, so the live event feed works too
    },
  );
  upstream.on("error", (e) => { console.error("upstream error:", e.message); if (!res.headersSent) res.writeHead(502); res.end("ClipVault server isn't running on port " + TARGET_PORT); });
  res.on("close", () => upstream.destroy()); // the browser went away (also stops event streams)
  req.pipe(upstream);
}).listen(PORT, "0.0.0.0", () => console.log(`HTTPS on https://0.0.0.0:${PORT}  ->  http://127.0.0.1:${TARGET_PORT}  (start the server with TRUST_PROXY=true)`));
