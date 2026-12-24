#!/bin/zsh
set -euo pipefail

project=${0:A:h:h}
if [[ ! -f "$project/scripts/deploy.env" ]]; then
  echo "Copy scripts/deploy.env.example to scripts/deploy.env and fill it in first." >&2
  exit 1
fi
source "$project/scripts/deploy.env"

if [[ -n "${SYNC_MONITOR_URL:-}" && ! "$SYNC_MONITOR_URL" =~ '^https://[A-Za-z0-9._~/-]+$' ]]; then
  echo "SYNC_MONITOR_URL must be an https:// address made of letters, digits and . _ ~ / - only." >&2
  exit 1
fi

for tool in node cloudflared; do
  command -v "$tool" >/dev/null || { echo "$tool is not installed; see the README requirements." >&2; exit 1; }
done
node_bin=$(command -v node)
node_bin=${node_bin:A}
cloudflared_bin=$(command -v cloudflared)
cloudflared_bin=${cloudflared_bin:A}
agents="$HOME/Library/LaunchAgents"
domain="gui/$(id -u)"

cd "$project"
npm ci
npm run build
mkdir -p logs data "$agents"

install_agent() {
  local name=$1 label="$LABEL_PREFIX.$1"
  sed -e "s|__NODE__|$node_bin|g" -e "s|__CLOUDFLARED__|$cloudflared_bin|g" \
    -e "s|__PROJECT__|$project|g" -e "s|__HOME__|$HOME|g" -e "s|__PORT__|$PORT|g" -e "s|__TUNNEL_NAME__|$TUNNEL_NAME|g" \
    -e "s|__PUBLIC_URL__|https://$PUBLIC_HOSTNAME|g" -e "s|__GITHUB_USER_ID__|$GITHUB_USER_ID|g" \
    -e "s|__LABEL__|$label|g" -e "s|__TIME_ZONE__|$TIME_ZONE|g" -e "s|__SYNC_MONITOR_URL__|${SYNC_MONITOR_URL:-}|g" \
    -e "s|__PRIVATE_API_PORT__|${PRIVATE_API_PORT:-}|g" \
    "launchd/$name.plist" > "$agents/$label.plist"
  plutil -lint "$agents/$label.plist" >/dev/null
  launchctl bootout "$domain/$label" 2>/dev/null || true
  while launchctl print "$domain/$label" >/dev/null 2>&1; do sleep 0.2; done
  launchctl bootstrap "$domain" "$agents/$label.plist"
  echo "Loaded $label"
}

install_agent server
install_agent sync
if [[ -f "$HOME/.cloudflared/$TUNNEL_NAME.yml" ]]; then
  install_agent cloudflared
else
  echo "Skipped cloudflared: run scripts/setup-tunnel.sh first." >&2
fi
