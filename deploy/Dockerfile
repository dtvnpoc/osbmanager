# syntax=docker/dockerfile:1
#
# OSB Manager in one container: Rust server, web UI, and its own Docker engine
# for sandbox workspaces. Build context: repository root.
#
#   docker build -f deploy/Dockerfile -t osbmanager .
#
# The sandbox image bundles osbplugin. By default it is fetched from GitHub
# (OSBPLUGIN_REF); to use a local checkout instead:
#
#   docker build -f deploy/Dockerfile --build-context osbplugin=../osbplugin -t osbmanager .
#
# CARGO_BUILD_JOBS limits parallel compile jobs. The bundled DuckDB build is
# memory hungry; raise it on machines with more than 8 GB of RAM.

ARG OSBPLUGIN_REPO=https://github.com/dtvnpoc/osbplugin.git
ARG OSBPLUGIN_REF=v0.2.0

FROM node:24-bookworm-slim AS ui
WORKDIR /src/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci
COPY ui/ ./
RUN npm run build

# Built on the same Alpine release as docker:29-dind so the dynamically linked
# binary finds a matching musl and libstdc++ (used by the bundled DuckDB).
FROM rust:1-alpine3.25 AS server
RUN apk add --no-cache build-base
ARG CARGO_BUILD_JOBS=2
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS} \
    RUSTFLAGS="-C target-feature=-crt-static"
WORKDIR /src/server
COPY Cargo.toml Cargo.lock build.rs ./
COPY src ./src
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/src/server/target \
    cargo build --release --locked \
    && cp target/release/osbmanager /usr/local/bin/osbmanager

# Default osbplugin source: a clone whose files sit at the root of this stage,
# like a `--build-context osbplugin=<dir>` checkout, which replaces it.
FROM alpine/git:latest AS osbplugin-clone
ARG OSBPLUGIN_REPO
ARG OSBPLUGIN_REF
RUN git clone --depth 1 --branch "${OSBPLUGIN_REF}" "${OSBPLUGIN_REPO}" /osbplugin

FROM scratch AS osbplugin
COPY --from=osbplugin-clone /osbplugin/ /

FROM node:24-bookworm-slim AS plugin
WORKDIR /opt/osbplugin
COPY --from=osbplugin package.json package-lock.json ./
RUN npm ci --omit=dev
COPY --from=osbplugin src ./src
COPY --from=osbplugin bin ./bin
RUN rm -f src/*.test.ts

FROM docker:29-dind
LABEL org.opencontainers.image.title="OSB Manager" \
      org.opencontainers.image.description="Control plane for OpenCode V2 with a private Docker engine for sandboxes" \
      org.opencontainers.image.source="https://github.com/dtvnpoc/osbmanager"
RUN apk add --no-cache ca-certificates tini libstdc++ libgcc \
    # The manager uses the Engine API over the socket; no docker CLI needed.
    && rm -rf /usr/local/bin/docker /usr/local/bin/docker-compose \
        /usr/local/libexec/docker/cli-plugins

COPY --from=server /usr/local/bin/osbmanager /usr/local/bin/osbmanager
COPY --from=ui /src/ui/dist /app/ui

# Build context for the sandbox image. The manager streams it to its engine
# on first start.
COPY deploy/sandbox /app/sandbox-image
COPY --from=plugin /opt/osbplugin /app/sandbox-image/osbplugin

COPY deploy/start.sh /usr/local/bin/osb-start
RUN chmod 0755 /usr/local/bin/osb-start

ENV OSB_BIND=0.0.0.0:8080 \
    OSB_DATA_DIR=/data \
    OSB_UI_DIR=/app/ui \
    OSB_SANDBOX_ROOT=/sandbox \
    OSB_DOCKER_ENABLED=1 \
    OSB_SANDBOX_IMAGE=osb-opencode-sandbox:2.6.7-osb0.2.0 \
    OSB_SANDBOX_IMAGE_CONTEXT=/app/sandbox-image \
    OSB_SANDBOX_NETWORK=osb-sandboxes \
    OSB_SANDBOX_MANAGER_URL=http://osb-manager:8080 \
    DOCKER_HOST=unix:///run/osb/docker.sock

VOLUME ["/data", "/sandbox", "/var/lib/docker"]
EXPOSE 8080

ENTRYPOINT ["/sbin/tini", "--", "osb-start"]
