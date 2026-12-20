#!/usr/bin/env bash
# Build a throwaway DSH home whose web profile mirrors the platform image:
# the profile bundles + the platform's inserted plugin rows, installed from the
# local workspace with the same pnpm layout the Dockerfile uses.
#
# Usage: bash scripts/harness-profile.sh <harness-dir> [dsh-version]
set -euo pipefail

HARNESS="${1:?usage: harness-profile.sh <harness-dir> [dsh-version]}"
DSH_VERSION="${2:-0.3.0-rc.4}"
REPO="$(cd "$(dirname "$0")/.." && pwd)"
STORE="${DSH_STORE_DIR:-$(pnpm store path 2>/dev/null || echo "$HOME/.pnpm-store")}"

rm -rf "$HARNESS"
mkdir -p "$HARNESS/home"
export DSH_HOME="$HARNESS/home"

# 1. let dsh create the profile skeletons
dsh --profile web --dump-default-config > "$HARNESS/web-default.yml" 2> "$HARNESS/web-init.err"
dsh --profile headless --dump-default-config > "$HARNESS/headless-default.yml" 2> "$HARNESS/headless-init.err"

PROFILE="$DSH_HOME/profiles/web"
HEADLESS="$DSH_HOME/profiles/headless"

# 2. install the runtime packages exactly like docker/dsh-web-platform.Dockerfile
DSH_RUNTIME_DEPS=(
  "@deepseek-ai/dsh-storage@${DSH_VERSION}"
  "@deepseek-ai/dsh-storage-domain@${DSH_VERSION}"
  "@deepseek-ai/dsh-session-persistence@${DSH_VERSION}"
  "@deepseek-ai/dsh-session@${DSH_VERSION}"
  "@deepseek-ai/dsh-session-data@${DSH_VERSION}"
  "@deepseek-ai/dsh-session-store@${DSH_VERSION}"
  "@deepseek-ai/dsh-fs-patch@${DSH_VERSION}"
  "@deepseek-ai/dsh-error@${DSH_VERSION}"
  "@deepseek-ai/dsh-llm@${DSH_VERSION}"
  "@deepseek-ai/dsh-scope@${DSH_VERSION}"
  "@deepseek-ai/dsh-http-proxy@${DSH_VERSION}"
  "@kubernetes/client-node"
)

pnpm --dir "$PROFILE" --store-dir "$STORE" add -w \
  "${DSH_RUNTIME_DEPS[@]}" \
  "@deepseek-ai/dsh-session-auto-resume@${DSH_VERSION}" \
  "file:$REPO/packages/logging-stdout" \
  "file:$REPO/packages/fs-k8s" \
  "file:$REPO/packages/subprocess-k8s" \
  "file:$REPO/packages/workspace-k8s" \
  "file:$REPO/packages/workspace-picker" \
  "file:$REPO/packages/identity-bridge" \
  "file:$REPO/packages/session-persistence-rdb" \
  "file:$REPO/packages/storage-db" \
  "file:$REPO/packages/platform-domain" \
  > "$HARNESS/web-add.log" 2>&1

pnpm --dir "$HEADLESS" --store-dir "$STORE" add -w \
  "${DSH_RUNTIME_DEPS[@]}" \
  "file:$REPO/packages/logging-stdout" \
  "file:$REPO/packages/fs-k8s" \
  "file:$REPO/packages/subprocess-k8s" \
  "file:$REPO/packages/workspace-k8s" \
  "file:$REPO/packages/session-persistence-rdb" \
  "file:$REPO/packages/storage-db" \
  "file:$REPO/packages/platform-domain" \
  > "$HARNESS/headless-add.log" 2>&1

# 3. install the platform's profile patch layer
cp "$REPO/docker/profiles/web.cordis.patch.yml" "$PROFILE/cordis.patch.yml"
cp "$REPO/docker/profiles/headless.cordis.patch.yml" "$HEADLESS/cordis.patch.yml"

# Mirror the image: patchReload = "startup"
node -e "
  const fs = require('node:fs');
  for (const p of ['$PROFILE', '$HEADLESS']) {
    const f = p + '/package.json';
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    m.dsh.profile.patchReload = 'startup';
    fs.writeFileSync(f, JSON.stringify(m, null, 2) + '\n');
  }
"

# 4. fail loudly when any platform plugin cannot import from the profile
node "$REPO/scripts/check-plugin-imports.mjs" "$PROFILE"
node "$REPO/scripts/check-plugin-imports.mjs" "$HEADLESS"

# 4b. assert that the official CLI still refuses --host 0.0.0.0
node "$REPO/scripts/check-loopback-bind.mjs" "$DSH_HOME"

# 5. dev-only: install unpatched official host packages for smoke scripts
pnpm --dir "$PROFILE" --store-dir "$STORE" add -w \
  "@deepseek-ai/dsh-client-connection@${DSH_VERSION}" \
  "@deepseek-ai/dsh-host-webserver@${DSH_VERSION}" \
  "@deepseek-ai/dsh-host-frontend-static@${DSH_VERSION}" \
  > "$HARNESS/smoke-add.log" 2>&1

echo "harness ready: $HARNESS"
