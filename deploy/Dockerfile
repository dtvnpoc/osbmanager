# syntax=docker/dockerfile:1
#
# OSB Manager: Rust server, web UI and the sandbox image build context.
# The host Docker Engine runs sandboxes. Build context: repository root.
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
ARG OSBPLUGIN_REF=v0.2.125

FROM node:24-bookworm-slim AS ui
WORKDIR /src/ui
COPY ui/package.json ui/package-lock.json ./
RUN npm ci
COPY ui/ ./
# The second build is the sandbox VS Code extension's Plugins view.
RUN npm run build && npm run build:vscode

# Built on the same Alpine release as the runtime so the dynamically linked
# binary finds a matching musl and libstdc++ (used by the bundled DuckDB).
FROM rust:1-alpine3.25 AS server
RUN apk add --no-cache build-base
ARG CARGO_BUILD_JOBS=2
# The commit shown in the UI footer (docker.yml passes the git revision).
ARG OSB_BUILD_COMMIT=
ENV CARGO_BUILD_JOBS=${CARGO_BUILD_JOBS} \
    OSB_BUILD_COMMIT=${OSB_BUILD_COMMIT} \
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
COPY --from=osbplugin gui ./gui
RUN rm -f src/*.test.ts

FROM alpine:3.25
LABEL org.opencontainers.image.title="OSB Manager" \
      org.opencontainers.image.description="Control plane for OpenCode V2 with host Docker sandboxes" \
      org.opencontainers.image.source="https://github.com/dtvnpoc/osbmanager"
RUN apk add --no-cache ca-certificates tini libstdc++ libgcc

COPY --from=server /usr/local/bin/osbmanager /usr/local/bin/osbmanager
COPY --from=ui /src/ui/dist /app/ui

# Optional local sandbox build context (set OSB_SANDBOX_IMAGE_CONTEXT explicitly).
COPY deploy/sandbox /app/sandbox-image
COPY --from=ui /src/deploy/sandbox/vscode-opencode/media/plugins /app/sandbox-image/vscode-opencode/media/plugins
COPY --from=plugin /opt/osbplugin /app/sandbox-image/osbplugin

ENV OSB_BIND=0.0.0.0:8080 \
    OSB_DATA_DIR=/data \
    OSB_UI_DIR=/app/ui \
    OSB_SANDBOX_IMAGE=ghcr.io/dtvnpoc/osbmanager-sandbox:latest

VOLUME ["/data"]
EXPOSE 8080

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/osbmanager"]
