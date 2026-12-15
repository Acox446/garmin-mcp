#!/bin/zsh
set -euo pipefail

project=${0:A:h:h}
expiry=${1:-}
file="$project/data/garmin-key-expiry"

if [[ ! "$expiry" =~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' ]] || [[ "$(date -j -f %Y-%m-%d "$expiry" +%Y-%m-%d 2>/dev/null)" != "$expiry" ]]; then
  echo "Give the expiry date shown on Garmin's key page as a calendar date, YYYY-MM-DD: scripts/set-garmin-key-expiry.sh 2027-06-30" >&2
  exit 1
fi

mkdir -p "$project/data"
print -r -- "$expiry" > "$file"
echo "Garmin key expiry date $expiry recorded in $file."
