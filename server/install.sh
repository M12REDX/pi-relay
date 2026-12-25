#!/usr/bin/env bash
# Install or update pi-relay on a Linux server with systemd (idempotent).
#
# Usage (as root, from a checkout of this repository):
#   server/install.sh --host relay.example.com
#   server/install.sh --host relay.example.com --node /usr/local/bin/node --dir /opt/pi-relay
#
# What it does:
#   - copies server.mjs into the install dir (/opt/pi-relay) and installs the ws dependency when missing
#   - creates .env on first install with a random TOKEN and ALLOWED_HOSTS from --host (an existing .env is kept)
#   - creates the pi-relay system user, installs the systemd unit pointing at this node binary, enables and starts it
#
# After it: set up TLS (server/setup-tls.sh) and open TCP 80 and 443 in the cloud firewall.
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
DIR=/opt/pi-relay
HOST=""
NODE="$(command -v node || true)"
NO_START=0

usage() {
  sed -n '2,14p' "$0" | sed 's/^# \{0,1\}//'
  exit "${1:-0}"
}

while [ $# -gt 0 ]; do
  case "$1" in
    --host) HOST="$2"; shift 2 ;;
    --dir) DIR="$2"; shift 2 ;;
    --node) NODE="$2"; shift 2 ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage 0 ;;
    *) echo "unknown option: $1 (try --help)" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo $0 …)" >&2; exit 1; }
if [ -z "$NODE" ] || [ ! -x "$NODE" ]; then
  echo "node not found; install Node.js 18+ or pass --node /path/to/node" >&2
  exit 1
fi
echo "using node: $NODE ($("$NODE" --version))"

mkdir -p "$DIR" "$DIR/acme" "$DIR/certs"
install -m 0644 "$REPO/server/server.mjs" "$DIR/server.mjs"
install -m 0644 "$REPO/README.md" "$DIR/README.md"

# ws dependency (the server's only one)
if [ ! -d "$DIR/node_modules/ws" ]; then
  if command -v npm >/dev/null 2>&1; then
    echo "installing ws…"
    (cd "$DIR" && npm install --omit=dev --no-audit --no-fund --silent ws@^8.23.4)
  else
    echo "npm not found and $DIR/node_modules/ws is missing." >&2
    echo "Copy node_modules/ws from a machine with npm (npm install ws@^8.23.4) to $DIR/node_modules/ws, or install npm and rerun." >&2
    exit 1
  fi
fi

# .env: created on first install only
if [ ! -f "$DIR/.env" ]; then
  if [ -z "$HOST" ]; then
    echo "no $DIR/.env yet: pass --host <the host name users open, e.g. relay.example.com or the public IP>" >&2
    exit 1
  fi
  TOKEN="$("$NODE" -e "console.log(require('crypto').randomBytes(32).toString('hex'))")"
  umask 077
  cat > "$DIR/.env" <<EOF
PORT=80
TOKEN=$TOKEN
ALLOWED_HOSTS=$HOST
EOF
  echo "wrote $DIR/.env (a random TOKEN was generated; copy it into the client's config.json)"
else
  echo "kept existing $DIR/.env"
fi

# system user and permissions
id pi-relay >/dev/null 2>&1 || useradd --system --no-create-home --shell /usr/sbin/nologin pi-relay
chown -R pi-relay:pi-relay "$DIR"
chmod 600 "$DIR/.env"
[ -f "$DIR/certs/key.pem" ] && chmod 640 "$DIR/certs/key.pem" || true

# systemd unit, pointing at this node binary and install dir
UNIT=/etc/systemd/system/pi-relay.service
sed -e "s#^ExecStart=.*#ExecStart=$NODE $DIR/server.mjs#" -e "s#^WorkingDirectory=.*#WorkingDirectory=$DIR#" "$REPO/server/pi-relay.service" > "$UNIT"
systemctl daemon-reload
systemctl enable pi-relay >/dev/null

if [ "$NO_START" = "1" ]; then
  echo "installed; start it with: systemctl start pi-relay"
else
  systemctl restart pi-relay
  sleep 1
  systemctl --no-pager --lines=3 status pi-relay || true
fi
echo
echo "next:"
echo "  - TLS:  $REPO/server/setup-tls.sh <domain-or-public-ip>   (or follow README 'HTTPS 证书')"
echo "  - open TCP 80 and 443 in the server firewall / cloud security group"
echo "  - client: client/install.ps1 -ServerUrl wss://<host>/__pi_relay/connect -Token <TOKEN>"
