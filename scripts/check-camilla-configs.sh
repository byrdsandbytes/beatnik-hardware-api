#!/bin/sh
# Validates every bundled CamillaDSP config with `camilladsp --check`.
# Usage: scripts/check-camilla-configs.sh <path-to-camilladsp-binary>
# Configs reference coefficient files under /var/lib/beatnik-hardware-api/camilladsp,
# so they are checked as copies that point at the bundled coeffs instead.
set -eu

BIN=${1:?Usage: $0 <path-to-camilladsp-binary>}
REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
RUNTIME_HOME=/var/lib/beatnik-hardware-api/camilladsp
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

"$BIN" --version
failed=0
for file in "$REPO_DIR"/camilladsp/configs/*.y*ml "$REPO_DIR"/camilladsp/preamp/*.y*ml; do
  copy="$TMP/$(basename "$(dirname "$file")")-$(basename "$file")"
  sed "s|$RUNTIME_HOME|$REPO_DIR/camilladsp|g" "$file" > "$copy"
  if output=$("$BIN" --check "$copy" 2>&1); then
    echo "ok      ${file#$REPO_DIR/}"
  else
    echo "FAILED  ${file#$REPO_DIR/}"
    echo "$output" | sed 's/^/        /'
    failed=1
  fi
done
exit $failed
