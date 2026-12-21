# dsh-web-platform: self-contained control-plane image.
#
# Built from the OFFICIAL npm package (@deepseek-ai/dsh), not a third-party
# image. Follows the reference community Dockerfile's install pattern
# (npm global + --allow-scripts for node-pty/koffi prebuilds) but keeps only
# the headless web runtime — no Chromium/desktop.
#
# Layers:
#   1. ZERO compiled-artifact patches: every @deepseek-ai package ships exactly
#      as npm published it (no compiled-artifact patch script, no webserver
#      fork). Native 0.3.0 authentication and the remote-browser transport hook
#      come from @visecy/dsh-identity-bridge via official extension points
#      (`ctx.connection.authentication.register` + `webserver/index-inject`).
#   2. @visecy platform plugins pre-installed into the web + headless profiles
#   3. the oauth2-proxy sidecar (deploy chart) is the deployment's entry point;
#      this image only ever serves that proxy
#
# The baked-in Harness home lives at /opt/dsh-home; the deployment copies it
# into the runtime DSH_HOME (writable volume) on start.

ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE} AS installer

ARG DSH_VERSION=0.3.0-rc.4
ARG PNPM_VERSION=10.15.1

# DSH 0.3.0 requires Node ^24.22.3 || >=26.13.1 (native zstd, SQLite, security fixes).
RUN node -e "const [maj, min, pat] = process.versions.node.split('.').map(Number); if (!((maj === 24 && (min > 22 || (min === 22 && pat >= 3))) || maj > 26 || (maj === 26 && (min > 13 || (min === 13 && pat >= 1))))) { console.error('Node >=24.22.3 required, got', process.versions.node); process.exit(1) }" \
    && apt-get update \
    && apt-get install --yes --no-install-recommends \
      build-essential \
      ca-certificates \
      python3 \
    && rm -rf /var/lib/apt/lists/* \
    && npm install --global --omit=dev --no-audit --no-fund \
      --allow-scripts=@deepseek-ai/dsh-subprocess-local,koffi,node-pty,@google/genai,protobufjs \
      "@deepseek-ai/dsh@${DSH_VERSION}" \
      "pnpm@${PNPM_VERSION}" \
    && test "$(dsh --version)" = "${DSH_VERSION}" \
    && test "$(pnpm --version)" = "${PNPM_VERSION}" \
    && npm cache clean --force

FROM ${NODE_IMAGE}

ARG DSH_VERSION=0.3.0-rc.4
ARG PNPM_VERSION=10.15.1
ARG PLUGIN_VERSION

RUN apt-get update \
    && apt-get install --yes --no-install-recommends \
      ca-certificates \
      git \
      procps \
      tini \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /usr/local/lib/node_modules/@deepseek-ai

COPY --from=installer /usr/local/lib/node_modules/@deepseek-ai/dsh /usr/local/lib/node_modules/@deepseek-ai/dsh
COPY --from=installer /usr/local/lib/node_modules/pnpm /usr/local/lib/node_modules/pnpm
RUN ln -s ../lib/node_modules/@deepseek-ai/dsh/lib/bin.js /usr/local/bin/dsh \
    && ln -s ../lib/node_modules/pnpm/bin/pnpm.cjs /usr/local/bin/pnpm

USER root

COPY scripts/check-plugin-imports.mjs /usr/local/lib/node_modules/check-plugin-imports.mjs

ENV HOME=/home/node DSH_HOME=/opt/dsh-home \
    COREPACK_HOME=/tmp/corepack PNPM_HOME=/tmp/pnpm XDG_DATA_HOME=/tmp/xdg

RUN mkdir -p /opt/dsh-home /home/node && chown -R node:node /opt/dsh-home /home/node \
  && mkdir -p /opt/dsh-home/plugins

# Every platform plugin is installed FROM THIS CHECKOUT, never from the npm
# registry, so the image is a pure function of the commit.
COPY packages/logging-stdout /opt/dsh-home/plugins/logging-stdout
COPY packages/fs-k8s /opt/dsh-home/plugins/fs-k8s
COPY packages/subprocess-k8s /opt/dsh-home/plugins/subprocess-k8s
COPY packages/workspace-k8s /opt/dsh-home/plugins/workspace-k8s
COPY packages/workspace-picker /opt/dsh-home/plugins/workspace-picker
COPY packages/identity-bridge /opt/dsh-home/plugins/identity-bridge
COPY packages/session-persistence-rdb /opt/dsh-home/plugins/session-persistence-rdb
COPY packages/storage-db /opt/dsh-home/plugins/storage-db
COPY packages/platform-domain /opt/dsh-home/plugins/platform-domain

RUN chown -R node:node /opt/dsh-home/plugins

USER node
# The profile installs with `autoInstallPeers: false`, so every DSH package
# imported at runtime by the platform plugins (or inserted rows like
# `session-auto-resume`) must be listed explicitly here.
RUN dsh --profile web --dump-config > /dev/null 2>&1 || true \
  && dsh --profile headless --dump-config > /dev/null 2>&1 || true \
  && pnpm --dir /opt/dsh-home/profiles/web --store-dir /tmp/pnpm-store add -w \
       file:/opt/dsh-home/plugins/logging-stdout \
       file:/opt/dsh-home/plugins/fs-k8s \
       file:/opt/dsh-home/plugins/subprocess-k8s \
       file:/opt/dsh-home/plugins/workspace-k8s \
       file:/opt/dsh-home/plugins/workspace-picker \
       file:/opt/dsh-home/plugins/identity-bridge \
       file:/opt/dsh-home/plugins/session-persistence-rdb \
       file:/opt/dsh-home/plugins/storage-db \
       file:/opt/dsh-home/plugins/platform-domain \
       @deepseek-ai/dsh-storage@${DSH_VERSION} \
       @deepseek-ai/dsh-storage-domain@${DSH_VERSION} \
       @deepseek-ai/dsh-session-persistence@${DSH_VERSION} \
       @deepseek-ai/dsh-session@${DSH_VERSION} \
       @deepseek-ai/dsh-session-data@${DSH_VERSION} \
       @deepseek-ai/dsh-session-store@${DSH_VERSION} \
       @deepseek-ai/dsh-session-auto-resume@${DSH_VERSION} \
       @deepseek-ai/dsh-fs-patch@${DSH_VERSION} \
       @deepseek-ai/dsh-home-paths@${DSH_VERSION} \
       @deepseek-ai/dsh-error@${DSH_VERSION} \
       @deepseek-ai/dsh-llm@${DSH_VERSION} \
       @deepseek-ai/dsh-scope@${DSH_VERSION} \
       @deepseek-ai/dsh-http-proxy@${DSH_VERSION} \
       @kubernetes/client-node \
  && pnpm --dir /opt/dsh-home/profiles/headless --store-dir /tmp/pnpm-store add -w \
       file:/opt/dsh-home/plugins/logging-stdout \
       file:/opt/dsh-home/plugins/fs-k8s \
       file:/opt/dsh-home/plugins/subprocess-k8s \
       file:/opt/dsh-home/plugins/workspace-k8s \
       file:/opt/dsh-home/plugins/session-persistence-rdb \
       file:/opt/dsh-home/plugins/storage-db \
       file:/opt/dsh-home/plugins/platform-domain \
       @deepseek-ai/dsh-storage@${DSH_VERSION} \
       @deepseek-ai/dsh-storage-domain@${DSH_VERSION} \
       @deepseek-ai/dsh-session-persistence@${DSH_VERSION} \
       @deepseek-ai/dsh-session@${DSH_VERSION} \
       @deepseek-ai/dsh-session-data@${DSH_VERSION} \
       @deepseek-ai/dsh-session-store@${DSH_VERSION} \
       @deepseek-ai/dsh-fs-patch@${DSH_VERSION} \
       @deepseek-ai/dsh-home-paths@${DSH_VERSION} \
       @deepseek-ai/dsh-error@${DSH_VERSION} \
       @deepseek-ai/dsh-llm@${DSH_VERSION} \
       @deepseek-ai/dsh-scope@${DSH_VERSION} \
       @deepseek-ai/dsh-http-proxy@${DSH_VERSION} \
       @kubernetes/client-node \
  && node /usr/local/lib/node_modules/check-plugin-imports.mjs /opt/dsh-home/profiles/web \
  && node /usr/local/lib/node_modules/check-plugin-imports.mjs /opt/dsh-home/profiles/headless

RUN node -e "\
  const fs = require('node:fs');\
  for (const p of ['web', 'headless']) {\
    const f = '/opt/dsh-home/profiles/' + p + '/package.json';\
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));\
    m.dsh.profile.patchReload = 'startup';\
    fs.writeFileSync(f, JSON.stringify(m, null, 2) + '\\n');\
    console.log('patchReload=startup for', p);\
  }"
COPY docker/profiles/web.cordis.patch.yml /opt/dsh-home/profiles/web/cordis.patch.yml
COPY docker/profiles/headless.cordis.patch.yml /opt/dsh-home/profiles/headless/cordis.patch.yml

USER 1000
EXPOSE 3080
ENV DSH_TELEMETRY_DISABLED=1
