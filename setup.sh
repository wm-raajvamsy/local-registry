#!/usr/bin/env bash
set -e

REGISTRY_DIR="$(cd "$(dirname "$0")" && pwd)"

echo "==> Installing dependencies..."
cd "$REGISTRY_DIR"
npm install

echo "==> Making lnpm executable..."
chmod +x "$REGISTRY_DIR/lnpm.js"

echo "==> Linking lnpm globally..."
npm link

echo "==> Setting up launchd service (auto-start on login)..."
PLIST_SRC="$REGISTRY_DIR/com.local-registry.verdaccio.plist"
PLIST_DEST="$HOME/Library/LaunchAgents/com.local-registry.verdaccio.plist"

# Detect node binary location
NODE_BIN="$(which node)"

# Substitute placeholders
sed \
  -e "s|REGISTRY_DIR|$REGISTRY_DIR|g" \
  -e "s|/usr/local/bin/node|$NODE_BIN|g" \
  "$PLIST_SRC" > "$PLIST_DEST"

# Unload first if already loaded (ignore errors)
launchctl unload "$PLIST_DEST" 2>/dev/null || true
launchctl load "$PLIST_DEST"

echo ""
echo "Done! Verdaccio is running at http://localhost:4873"
echo ""
echo "Usage from any project:"
echo "  lnpm install          # first time: fetches + caches + saves lockfile"
echo "  lnpm install          # subsequent: restores lockfile from registry, installs from cache"
echo "  lnpm install <pkg>    # add a package, lockfile auto-updated in registry"
echo ""
echo "To configure a project to use the local registry by default:"
echo "  echo 'registry=http://localhost:4873' >> /path/to/project/.npmrc"
