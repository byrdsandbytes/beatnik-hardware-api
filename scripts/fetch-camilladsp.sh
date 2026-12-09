#!/bin/sh
# Downloads the CamillaDSP release pinned in CAMILLADSP_VERSION.
# Usage: scripts/fetch-camilladsp.sh [asset-arch] [target-dir]
#   asset-arch  upstream asset name: linux-aarch64 (default), linux-amd64, macos-aarch64, ...
#   target-dir  where the camilladsp binary goes (default: <repo>/bin)
set -eu

REPO_DIR=$(cd "$(dirname "$0")/.." && pwd)
VERSION=$(tr -d '[:space:]' < "$REPO_DIR/CAMILLADSP_VERSION")
ASSET_ARCH=${1:-linux-aarch64}
TARGET_DIR=${2:-$REPO_DIR/bin}
URL="https://github.com/HEnquist/camilladsp/releases/download/v${VERSION}/camilladsp-${ASSET_ARCH}.tar.gz"

mkdir -p "$TARGET_DIR"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT

echo "Downloading CamillaDSP v${VERSION} (${ASSET_ARCH})"
curl -fsSL "$URL" -o "$TMP/camilladsp.tar.gz"
tar -xzf "$TMP/camilladsp.tar.gz" -C "$TMP"
install -m 755 "$TMP/camilladsp" "$TARGET_DIR/camilladsp"
echo "Installed $TARGET_DIR/camilladsp"
