#!/usr/bin/env bash
# One-time container setup, baked into prebuilds. Content-dependent work
# (dependency install, Chromium) lives in update-content.sh.
set -euo pipefail

# Docker creates ~/.cache root-owned as the parent of the pnpm volume mount.
sudo install -d -o "$(id -un)" -g "$(id -gn)" "$HOME/.cache" "$HOME/.cache/pnpm"

sudo npm install --global --no-audit --no-fund "$(node -p 'require("./package.json").packageManager')"

# First-run terminal notice, rendered by the devcontainers base image.
sudo mkdir -p /usr/local/etc/vscode-dev-containers
sudo tee /usr/local/etc/vscode-dev-containers/first-run-notice.txt >/dev/null <<'EOF'
T3 Code devcontainer

  pnpm run dev            start server + web, then open the pairing URL it
                        prints (the bare forwarded port will not authenticate)
  cp .env.example .env  optional: enable T3 Connect cloud features
                        (public identifiers, not secrets)

Details: docs/operations/01_devcontainer.md
EOF
