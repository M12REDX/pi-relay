#!/usr/bin/env bash
# Issue and install a Let's Encrypt certificate for the relay with acme.sh (webroot mode), then point pi-relay at it.
# Renewals are handled by acme.sh's own cron job (acme.sh --install does that); the webroot is served by pi-relay on :80.
#
# Usage (as root):  server/setup-tls.sh <domain-or-public-ip> [--dir /opt/pi-relay] [--email you@example.com]
#
# A domain gets the normal 90-day certificate; an IPv4 address gets Let's Encrypt's short-lived (6-day) IP certificate,
# renewed automatically by acme.sh (its cron runs several times a day).
set -euo pipefail

DIR=/opt/pi-relay
NAME=""
while [ $# -gt 0 ]; do
  case "$1" in
    --dir) DIR="$2"; shift 2 ;;
    --email) shift 2 ;; # acme.sh already registered its account; kept for symmetry
    -h|--help) sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) NAME="$1"; shift ;;
  esac
done
[ "$(id -u)" -eq 0 ] || { echo "run as root" >&2; exit 1; }
[ -n "$NAME" ] || { echo "usage: $0 <domain-or-public-ip>" >&2; exit 2; }

ACME="${ACME:-/root/.acme.sh/acme.sh}"
if [ ! -x "$ACME" ]; then
  echo "acme.sh not found at $ACME" >&2
  echo "install it first, e.g.: git clone --depth 1 https://github.com/acmesh-official/acme.sh.git /opt/acme.sh && cd /opt/acme.sh && ./acme.sh --install" >&2
  exit 1
fi

mkdir -p "$DIR/acme" "$DIR/certs"
chown -R pi-relay:pi-relay "$DIR/acme" "$DIR/certs" 2>/dev/null || true

PROFILE=()
if echo "$NAME" | grep -Eq '^[0-9]+(\.[0-9]+){3}\$'; then
  PROFILE=(--cert-profile shortlived)
fi

echo "issuing certificate for $NAME…"
"$ACME" --issue --server letsencrypt -d "$NAME" --webroot "$DIR/acme" --keylength ec-256 "${PROFILE[@]}" --force

"$ACME" --install-cert -d "$NAME" --ecc \
  --fullchain-file "$DIR/certs/fullchain.pem" \
  --key-file "$DIR/certs/key.pem" \
  --reloadcmd "chown pi-relay:pi-relay $DIR/certs/* && chmod 640 $DIR/certs/key.pem && systemctl restart pi-relay"

echo "TLS installed for $NAME. :443 is now served and :80 redirects to https; GET /__pi_relay/healthz on loopback reports state."
