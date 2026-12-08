#!/bin/zsh
set -euo pipefail

project=${0:A:h:h}
if [[ ! -f "$project/scripts/deploy.env" ]]; then
  echo "Copy scripts/deploy.env.example to scripts/deploy.env and fill it in first." >&2
  exit 1
fi
source "$project/scripts/deploy.env"

if [[ ! -f "$HOME/.cloudflared/cert.pem" ]]; then
  echo "Run 'cloudflared tunnel login' first and pick the zone for $PUBLIC_HOSTNAME." >&2
  exit 1
fi

if ! cloudflared tunnel info "$TUNNEL_NAME" >/dev/null 2>&1; then
  cloudflared tunnel create "$TUNNEL_NAME"
fi
tunnel_id=$(cloudflared tunnel info -o json "$TUNNEL_NAME" | /usr/bin/python3 -c 'import json, sys; print(json.load(sys.stdin)["id"])')

cloudflared tunnel route dns "$TUNNEL_NAME" "$PUBLIC_HOSTNAME"

sed -e "s|__TUNNEL_ID__|$tunnel_id|g" -e "s|__HOME__|$HOME|g" \
  -e "s|__HOSTNAME__|$PUBLIC_HOSTNAME|g" -e "s|__PORT__|$PORT|g" \
  "$project/launchd/cloudflared.yml" > "$HOME/.cloudflared/$TUNNEL_NAME.yml"
cloudflared tunnel --config "$HOME/.cloudflared/$TUNNEL_NAME.yml" ingress validate
echo "Tunnel $TUNNEL_NAME ($tunnel_id) routes https://$PUBLIC_HOSTNAME to http://127.0.0.1:$PORT"
