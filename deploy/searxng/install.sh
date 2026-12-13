#!/usr/bin/env bash
set -Eeuo pipefail

if [[ "$(id -u)" -ne 0 ]]; then
  echo "Run once with: sudo bash deploy/searxng/install.sh"
  exit 1
fi

if ! command -v tailscale >/dev/null 2>&1; then
  echo "Tailscale is not installed or not on PATH. Connect this VM to the tailnet first."
  exit 1
fi

TAILSCALE_IP="$(tailscale ip -4 | head -n 1)"
if [[ -z "$TAILSCALE_IP" ]]; then
  echo "Could not determine this VM's Tailscale IPv4 address."
  exit 1
fi

IFS='.' read -r A B C D <<< "$TAILSCALE_IP"
if [[ "$A" != "100" || ! "$B" =~ ^[0-9]+$ ]] || (( B < 64 || B > 127 )); then
  echo "Unexpected Tailscale IPv4 address: $TAILSCALE_IP"
  exit 1
fi

if [[ ! -f /etc/os-release ]] || ! grep -Eq '^(ID=ubuntu|ID=debian)' /etc/os-release; then
  echo "This installer supports Ubuntu and Debian."
  exit 1
fi

NEED_APT_UPDATE=false
if ! command -v docker >/dev/null 2>&1; then
  NEED_APT_UPDATE=true
  apt-get update
  apt-get install -y docker.io
fi
if ! docker compose version >/dev/null 2>&1; then
  if [[ "$NEED_APT_UPDATE" != "true" ]]; then apt-get update; fi
  apt-get install -y docker-compose-v2
fi

systemctl enable --now docker

for dependency in curl openssl python3; do
  if ! command -v "$dependency" >/dev/null 2>&1; then
    if [[ "$NEED_APT_UPDATE" != "true" ]]; then
      apt-get update
      NEED_APT_UPDATE=true
    fi
    case "$dependency" in
      curl) apt-get install -y curl ;;
      openssl) apt-get install -y openssl ;;
      python3) apt-get install -y python3 ;;
    esac
  fi
done

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="/opt/unified-searxng"
install -d -m 0755 "$INSTALL_DIR"
install -m 0644 "$SOURCE_DIR/docker-compose.yml" "$INSTALL_DIR/docker-compose.yml"
install -m 0644 "$SOURCE_DIR/settings.yml" "$INSTALL_DIR/settings.yml"

ENV_FILE="$INSTALL_DIR/.env"
if [[ ! -f "$ENV_FILE" ]]; then
  printf 'SEARXNG_BIND_IP=%s\nSEARXNG_SECRET=%s\n' \
    "$TAILSCALE_IP" "$(openssl rand -hex 32)" > "$ENV_FILE"
  chmod 0600 "$ENV_FILE"
else
  if grep -q '^SEARXNG_BIND_IP=' "$ENV_FILE"; then
    sed -i "s/^SEARXNG_BIND_IP=.*/SEARXNG_BIND_IP=$TAILSCALE_IP/" "$ENV_FILE"
  else
    printf '\nSEARXNG_BIND_IP=%s\n' "$TAILSCALE_IP" >> "$ENV_FILE"
  fi
  if ! grep -q '^SEARXNG_SECRET=.' "$ENV_FILE"; then
    printf 'SEARXNG_SECRET=%s\n' "$(openssl rand -hex 32)" >> "$ENV_FILE"
  fi
  chmod 0600 "$ENV_FILE"
fi

cd "$INSTALL_DIR"
docker compose pull
docker compose up -d

SEARCH_URL="http://${TAILSCALE_IP}:8888/search?q=searxng&format=json"
TMP_RESPONSE="$(mktemp)"
trap 'rm -f "$TMP_RESPONSE"' EXIT
READY=false
for attempt in $(seq 1 20); do
  if curl -fsS --max-time 10 "$SEARCH_URL" -o "$TMP_RESPONSE" &&
    python3 -c 'import json,sys; d=json.load(open(sys.argv[1], encoding="utf-8")); assert isinstance(d.get("results"), list)' "$TMP_RESPONSE"; then
    READY=true
    break
  fi
  sleep 2
done

if [[ "$READY" != "true" ]]; then
  echo "SearXNG did not pass its JSON API check. Recent container logs:"
  docker compose logs --tail=80 searxng || true
  exit 1
fi

echo
echo "SearXNG is running and its JSON API responded successfully."
echo "It is bound only to this VM's Tailscale address; no public port was opened."
echo
echo "Add this line to the PC's UNIFIED_MCP .env file:"
echo "UNIFIED_MCP_SEARXNG_URL=http://${TAILSCALE_IP}:8888"
echo
echo "Service location: $INSTALL_DIR"
