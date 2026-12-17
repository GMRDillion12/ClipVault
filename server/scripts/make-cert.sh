#!/usr/bin/env sh
# Makes a self-signed certificate for localhost and your computer's LAN address(es).
# Better (no warnings): install "mkcert" (https://github.com/FiloSottile/mkcert), then:  mkcert -install && mkcert -cert-file certs/clipvault.pem -key-file certs/clipvault-key.pem localhost 127.0.0.1 YOUR-LAN-IP
set -e
mkdir -p certs
SAN="DNS:localhost,IP:127.0.0.1"
for ip in $(hostname -I 2>/dev/null); do SAN="$SAN,IP:$ip"; done
for extra in "$@"; do SAN="$SAN,$extra"; done   # e.g.  npm run cert -- IP:192.168.1.50 DNS:mypc.local
openssl req -x509 -newkey rsa:2048 -nodes -days 825 -subj "/CN=ClipVault" -addext "subjectAltName=$SAN" \
  -keyout certs/clipvault-key.pem -out certs/clipvault.pem 2>/dev/null
echo "Made certs/clipvault.pem for: $SAN"
