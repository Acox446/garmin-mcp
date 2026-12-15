#!/bin/zsh
set -euo pipefail

service=garmin-mcp
account=garmin-api-key
token_url=https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token

keychain="$HOME/Library/Keychains/login.keychain-db"
security show-keychain-info "$keychain" 2>/dev/null || security unlock-keychain "$keychain"

read -rs "key?Paste the Garmin Personal API key (input hidden): "
echo
key="${key//[[:space:]]/}"

http_status=$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$token_url" -H @- <<<"Authorization: ApiKey $key")
if [[ "$http_status" != 200 ]]; then
  echo "Garmin rejected the key (HTTP $http_status). Keychain left unchanged." >&2
  exit 1
fi

security delete-generic-password -s "$service" -a "$account" >/dev/null 2>&1 || true
security -i <<<"add-generic-password -s $service -a $account -w \"$key\""
if [[ "$(security find-generic-password -s "$service" -a "$account" -w)" != "$key" ]]; then
  echo "Writing the key to the Keychain failed." >&2
  exit 1
fi
echo "Key accepted by Garmin and stored in Keychain ($service / $account)."

while true; do
  read -r "expiry?Expiry date shown on Garmin's key page, YYYY-MM-DD (Enter to skip): " || true
  if [[ -z "$expiry" ]]; then
    rm -f "${0:A:h:h}/data/garmin-key-expiry"
    echo "No expiry date is recorded for this key; record it with scripts/set-garmin-key-expiry.sh YYYY-MM-DD."
    break
  fi
  "${0:A:h}/set-garmin-key-expiry.sh" "$expiry" && break
done
