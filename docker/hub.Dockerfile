# ── Build stage ───────────────────────────────────────────────
# Node 24, the active LTS: Node 20 reached end of life in April 2026 (and node:20-slim stopped
# receiving Debian updates), and the image scan (docs/security-supply-chain.md) gates on fixable
# OS findings.
# --platform=$BUILDPLATFORM: the build output is JavaScript, the same for every architecture, so a
# multi-arch build compiles it once, natively, and emulates only the runtime stage's installs.
# BUILDPLATFORM is BuildKit's (buildx); Docker's legacy builder leaves it empty and stops here.
FROM --platform=$BUILDPLATFORM node:24-slim AS builder

RUN npm install -g pnpm@10.34.10

WORKDIR /app

# Copy workspace manifests first (layer caching)
COPY pnpm-workspace.yaml turbo.json package.json pnpm-lock.yaml ./
COPY packages/core/package.json  ./packages/core/
COPY packages/hub/package.json   ./packages/hub/

# Install deps without postinstall scripts — schema isn't in layer yet.
RUN pnpm install --frozen-lockfile --ignore-scripts

# Copy source
COPY tsconfig.base.json ./
COPY packages/core/  ./packages/core/
COPY packages/hub/   ./packages/hub/

# Generate Prisma client now that schema is available
RUN pnpm --filter @xenon-device-management/core exec prisma generate --schema=./prisma/schema.prisma

# Build core first, then hub
RUN pnpm --filter @xenon-device-management/core run build
RUN pnpm --filter @xenon-device-management/hub  run build

# ── Runtime stage ─────────────────────────────────────────────
FROM node:24-slim AS runtime

# ffmpeg (overlay, concat, png, libx264) and a font burn recording marks into a copy (ADR-0048);
# without them that route answers 501. The upgrade takes Debian security fixes published since
# the base image was built. CI passes the day as APT_REFRESH so a cached copy of this layer is
# rebuilt at least daily; otherwise a cache keeps a fixed advisory in the image indefinitely.
ARG APT_REFRESH=
RUN echo "apt refresh: ${APT_REFRESH:-none}" && apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends \
    openssl \
    curl \
    ffmpeg \
    fonts-dejavu-core \
  && rm -rf /var/lib/apt/lists/*

# Non-root user. A home directory gives fontconfig a cache when the Hub draws mark labels
# (ADR-0048); without one every label render rescans the fonts and logs an error.
# Created before /app is filled, so each step below writes files this user already owns: a
# `chown -R /app` in a layer of its own stores the whole app in the image a second time.
RUN groupadd -r xenon && useradd -r -m -d /home/xenon -g xenon xenon

WORKDIR /app

COPY pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY packages/core/package.json ./packages/core/
COPY packages/hub/package.json  ./packages/hub/

# pnpm only installs; it is removed in the same layer, so the image does not ship it.
RUN npm install -g pnpm@10.34.10 \
  && pnpm install --frozen-lockfile --prod --ignore-scripts \
  && npm uninstall -g pnpm \
  && chown -R xenon:xenon /app

COPY --chown=xenon:xenon --from=builder /app/packages/core/dist    ./packages/core/dist
COPY --chown=xenon:xenon --from=builder /app/packages/hub/dist     ./packages/hub/dist
COPY --chown=xenon:xenon --from=builder /app/packages/hub/web/dist ./packages/hub/web/dist
COPY --chown=xenon:xenon packages/core/prisma   ./packages/core/prisma
# OCR language data for the vision commands (ADR-0041); never downloaded at run time.
COPY --chown=xenon:xenon packages/hub/vendor    ./packages/hub/vendor
COPY docker/hub-entrypoint.sh /usr/local/bin/hub-entrypoint.sh
RUN chmod +x /usr/local/bin/hub-entrypoint.sh

# Generate Prisma client in runtime image (requires DATABASE_URL at build time for validation)
ENV DATABASE_URL="postgresql://placeholder:placeholder@localhost/placeholder"
# Prisma keeps a second copy of the engines it downloads in ~/.cache; the ones used are in node_modules.
USER xenon
RUN cd packages/core && ./node_modules/.bin/prisma generate --schema=./prisma/schema.prisma \
  && rm -rf ~/.cache/prisma

# The release this image is: docker.yml passes the tag, and the Hub reports the version in its
# package.json (src/version.ts), which releases do not bump. Late, so it never busts the install
# layer above; while npm is still here.
ARG XENON_VERSION=
RUN case "$XENON_VERSION" in \
      '') ;; \
      v[0-9]*) cd packages/hub && npm pkg set "version=${XENON_VERSION#v}" ;; \
      *) echo "XENON_VERSION must be a release tag such as v0.4.1" >&2; exit 1 ;; \
    esac

# The Hub never runs npm: the entrypoint calls Prisma's own binary. The base image's npm carries
# its own dependency tree (a vulnerable cross-spawn among them) that no lockfile here can patch,
# so it is not shipped.
USER root
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx

USER xenon

# Production mode: without XENON_API_KEY the Hub refuses to start unless an admin key or admin
# user exists, instead of treating anonymous requests as the default organisation's admin. Set
# after install and build so dev dependencies were available to them.
ENV NODE_ENV=production
ENV XENON_PORT=4723
EXPOSE 4723

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS http://localhost:4723/xenon/health || exit 1

ENTRYPOINT ["/usr/local/bin/hub-entrypoint.sh"]
