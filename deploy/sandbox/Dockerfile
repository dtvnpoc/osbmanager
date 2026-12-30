# Sandbox worker image. Built by the host Docker Engine
# from /app/sandbox-image, which contains this file, entrypoint.sh, and a
# production copy of osbplugin.

FROM ghcr.io/astral-sh/uv:0.9.26 AS uv
FROM node:lts-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/dtvnpoc/osbmanager"
COPY --from=uv /uv /uvx /usr/local/bin/

ARG OPENCODE_VERSION=2.6.7
ARG TARGETARCH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@opencode/cli@${OPENCODE_VERSION}" \
    && opencode --version

# Microsoft's VS Code Server, web build (https://code.visualstudio.com/docs/remote/vscode-server):
# the official Marketplace and Microsoft extensions. Pinned by commit; the
# entrypoint accepts its license (https://aka.ms/vscode-server-license).
ARG VSCODE_VERSION=1.151.1
ARG VSCODE_COMMIT=5333c1dd678257d8b3d71cbd683e0923ad2d3d0d
ARG VSCODE_SHA256_X64=d54029d76fc11a0763ba17dc1c687940ff0dcac6b953f43737269ab76ebca2ca
ARG VSCODE_SHA256_ARM64=41b8b641b643b8b8663748895afba313733134b6fddbeefd38f27b70c943ca9d

RUN case "${TARGETARCH:-amd64}" in \
        amd64) arch=x64; sum="${VSCODE_SHA256_X64}" ;; \
        arm64) arch=arm64; sum="${VSCODE_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && curl -fsSL -o /tmp/vscode-server.tar.gz \
        "https://update.code.visualstudio.com/commit:${VSCODE_COMMIT}/server-linux-${arch}-web/stable" \
    && echo "${sum}  /tmp/vscode-server.tar.gz" | sha256sum -c - \
    && mkdir -p /opt/vscode-server \
    && tar -xzf /tmp/vscode-server.tar.gz -C /opt/vscode-server --strip-components=1 \
    && rm /tmp/vscode-server.tar.gz \
    && /opt/vscode-server/bin/code-server --version

# The manager only offers VS Code for containers made from an image with this label.
LABEL osb.code="vscode-server"

COPY osbplugin /opt/osbplugin
COPY vscode-opencode /opt/vscode-server/extensions/osb-opencode

RUN mkdir -p /root/.config/opencode /root/.local/share/opencode

COPY entrypoint.sh /usr/local/bin/osb-sandbox-entrypoint
RUN chmod 0755 /usr/local/bin/osb-sandbox-entrypoint

# Shared git identity and HTTPS tokens from the manager (docs/git.md). The
# system config, so `git config --global` in a sandbox still wins.
COPY git-credential-osb /usr/local/bin/git-credential-osb
RUN chmod 0755 /usr/local/bin/git-credential-osb \
    && git config --system credential.helper osb \
    && git config --system include.path /run/osb/git-identity

USER root
ENV HOME=/root
WORKDIR /root

ENTRYPOINT ["osb-sandbox-entrypoint"]
