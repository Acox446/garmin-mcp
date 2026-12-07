#!/bin/zsh
set -euo pipefail

project=${0:A:h:h}
source "$project/scripts/deploy.env"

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
  local name=$1 label="com.example.garmin-mcp.$1"
  sed -e "s|__NODE__|$node_bin|g" -e "s|__CLOUDFLARED__|$cloudflared_bin|g" \
    -e "s|__PROJECT__|$project|g" -e "s|__HOME__|$HOME|g" -e "s|__PORT__|$PORT|g" -e "s|__TUNNEL_NAME__|$TUNNEL_NAME|g" \
    -e "s|__PUBLIC_URL__|https://$PUBLIC_HOSTNAME|g" -e "s|__GITHUB_USER_ID__|$GITHUB_USER_ID|g" \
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
