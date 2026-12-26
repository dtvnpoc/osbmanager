# Sandbox worker image. Built by the host Docker Engine
# from /app/sandbox-image, which contains this file, entrypoint.sh, and a
# production copy of osbplugin.

FROM ghcr.io/astral-sh/uv:0.9.26 AS uv
FROM node:lts-bookworm-slim
LABEL org.opencontainers.image.source="https://github.com/dtvnpoc/osbmanager"
COPY --from=uv /uv /uvx /usr/local/bin/

ARG OPENCODE_VERSION=2.6.7
# VS Code in the browser (https://github.com/gitpod-io/openvscode-server).
ARG OPENVSCODE_VERSION=1.109.5
ARG TARGETARCH

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl git \
    && rm -rf /var/lib/apt/lists/*

RUN npm install -g "@opencode/cli@${OPENCODE_VERSION}" \
    && opencode --version

ARG OPENVSCODE_SHA256_X64=b433bf4f0227321a7014d8460d10a8f958adc0f45aa79bd889e84e65e8f88363
ARG OPENVSCODE_SHA256_ARM64=36d9c14036489b63de84ebace837fcacf7e60e669a0dc715802c5443684ea4dc

RUN case "${TARGETARCH:-amd64}" in \
        amd64) arch=x64; sum="${OPENVSCODE_SHA256_X64}" ;; \
        arm64) arch=arm64; sum="${OPENVSCODE_SHA256_ARM64}" ;; \
        *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac \
    && name="openvscode-server-v${OPENVSCODE_VERSION}-linux-${arch}" \
    && curl -fsSL -o /tmp/openvscode.tar.gz \
        "https://github.com/gitpod-io/openvscode-server/releases/download/openvscode-server-v${OPENVSCODE_VERSION}/${name}.tar.gz" \
    && echo "${sum}  /tmp/openvscode.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/openvscode.tar.gz -C /opt \
    && rm /tmp/openvscode.tar.gz \
    && mv "/opt/${name}" /opt/openvscode-server \
    && /opt/openvscode-server/bin/openvscode-server --version

# The manager only offers VS Code for containers made from an image with this label.
LABEL osb.code="openvscode-server"

COPY osbplugin /opt/osbplugin
COPY vscode-opencode /opt/openvscode-server/extensions/osb-opencode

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
