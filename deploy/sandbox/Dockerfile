# Sandbox worker image. Built by the manager container's own Docker engine
# from /app/sandbox-image, which contains this file, entrypoint.sh, and a
# production copy of osbplugin.

FROM node:24-bookworm-slim

ARG OPENCODE_VERSION=2.6.7

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@opencode/cli@${OPENCODE_VERSION}" \
    && opencode --version

COPY osbplugin /opt/osbplugin

RUN mkdir -p /workspace /home/node/.config/opencode /home/node/.local/share/opencode \
    && chown -R 1000:1000 /workspace /home/node

COPY entrypoint.sh /usr/local/bin/osb-sandbox-entrypoint
RUN chmod 0755 /usr/local/bin/osb-sandbox-entrypoint

USER 1000:1000
ENV HOME=/home/node
WORKDIR /workspace

ENTRYPOINT ["osb-sandbox-entrypoint"]
