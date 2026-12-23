# Sandbox worker image. Built by the host Docker Engine
# from /app/sandbox-image, which contains this file, entrypoint.sh, and a
# production copy of osbplugin.

FROM ghcr.io/astral-sh/uv:0.9.26 AS uv
FROM node:lts-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/dtvnpoc/osbmanager"
COPY --from=uv /uv /uvx /usr/local/bin/

ARG OPENCODE_VERSION=2.6.7

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@opencode/cli@${OPENCODE_VERSION}" \
    && opencode --version

COPY osbplugin /opt/osbplugin

RUN mkdir -p /root/.config/opencode /root/.local/share/opencode

COPY entrypoint.sh /usr/local/bin/osb-sandbox-entrypoint
RUN chmod 0755 /usr/local/bin/osb-sandbox-entrypoint

USER root
ENV HOME=/root
WORKDIR /root

ENTRYPOINT ["osb-sandbox-entrypoint"]
