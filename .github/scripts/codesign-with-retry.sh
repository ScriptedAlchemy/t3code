#!/bin/bash
set -euo pipefail

# The CLI and Electron both use --force --timestamp. Retry just the affected
# file when Apple's timestamp service times out, with every signing option intact.
if [[ " $* " != *" --timestamp "* || " $* " != *" --force "* ]]; then
  exec /usr/bin/codesign "$@"
fi

log=$(mktemp "$RUNNER_TEMP/codesign.XXXXXXXX")
trap 'rm -f "$log"' EXIT
for attempt in 1 2 3; do
  status=0
  /usr/bin/codesign "$@" 2>"$log" || status=$?
  cat "$log" >&2
  if (( status == 0 || attempt == 3 )) || ! grep -Fq 'A timestamp was expected but was not found' "$log"; then
    exit "$status"
  fi
  echo "Retrying codesign after a missing Apple timestamp (attempt $((attempt + 1)) of 3)." >&2
  sleep "$((attempt * 2))"
done
