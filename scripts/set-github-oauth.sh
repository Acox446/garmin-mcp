#!/bin/zsh
set -euo pipefail

service=garmin-mcp

keychain="$HOME/Library/Keychains/login.keychain-db"
security show-keychain-info "$keychain" 2>/dev/null || security unlock-keychain "$keychain"

read -r "client_id?GitHub OAuth App Client ID: "
read -rs "client_secret?GitHub OAuth App client secret (input hidden): "
echo
client_id="${client_id//[[:space:]]/}"
client_secret="${client_secret//[[:space:]]/}"

http_status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST \
  -H 'Accept: application/vnd.github+json' \
  -d '{"access_token":"credential-check"}' \
  -K - "https://api.github.com/applications/$client_id/token" <<<"user = \"$client_id:$client_secret\"")
if [[ "$http_status" == 401 || "$http_status" == 403 ]]; then
  echo "GitHub rejected the client ID/secret (HTTP $http_status). Keychain left unchanged." >&2
  exit 1
fi

store() {
  security delete-generic-password -s "$service" -a "$1" >/dev/null 2>&1 || true
  security -i <<<"add-generic-password -s $service -a $1 -w \"$2\""
  if [[ "$(security find-generic-password -s "$service" -a "$1" -w)" != "$2" ]]; then
    echo "Writing $1 to the Keychain failed." >&2
    exit 1
  fi
}

store github-client-id "$client_id"
store github-client-secret "$client_secret"
echo "GitHub accepted the credentials; stored in Keychain ($service / github-client-id, github-client-secret)."
