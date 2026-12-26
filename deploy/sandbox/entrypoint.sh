#!/bin/sh
# The manager supplies the global config and bridge via a read-only mount.
set -eu

: "${OSB_MANAGER_URL:?OSB_MANAGER_URL is required}"
: "${OSB_CLIENT_TOKEN:?OSB_CLIENT_TOKEN is required}"

WORKSPACE="${OSB_WORKSPACE:-/root}"
PORT=4096
# The manager mounts this sandbox's own OpenCode service config (fixed port,
# private password) read-only. OpenCode then runs as the managed background
# service: it registers itself, and CLI commands in a terminal (`opencode
# run`, `opencode session import`, ...) find it instead of trying to start a
# service of their own, which would write a password into the read-only
# config. Older managers mount no such file; a random password is used then.
SERVICE_CONFIG="${HOME}/.config/opencode/service.json"
OPENCODE_PASSWORD="$(node -e '
  try {
    const c = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"))
    if (typeof c.password === "string" && c.password && c.port === Number(process.argv[2])) {
      process.stdout.write(c.password)
      process.exit(0)
    }
  } catch {}
  process.exit(1)
' "${SERVICE_CONFIG}" "${PORT}")" && SERVICE_MODE=1 || SERVICE_MODE=
if [ -z "${SERVICE_MODE}" ]; then
  OPENCODE_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
fi
export OPENCODE_PASSWORD SERVICE_MODE

# VS Code's connection token goes to a file; OpenCode and its tools do not
# inherit it.
TOKEN_FILE=
if [ -n "${OSB_CODE_TOKEN:-}" ]; then
  TOKEN_FILE="$(mktemp)"
  printf '%s' "${OSB_CODE_TOKEN}" > "${TOKEN_FILE}"
fi
unset OSB_CODE_TOKEN

# Shared git identity and HTTPS tokens (docs/git.md): git's credential helper
# reads the manager's address from here, root only. The identity file starts
# empty so git never sees a missing include.
mkdir -p /run/osb
chmod 0700 /run/osb
node -e '
  const fs = require("node:fs");
  const manager = { url: process.env.OSB_MANAGER_URL, token: process.env.OSB_CLIENT_TOKEN };
  fs.writeFileSync("/run/osb/manager.json", JSON.stringify(manager), { mode: 0o600 });
  fs.chmodSync("/run/osb/manager.json", 0o600);
'
: > /run/osb/git-identity
GIT_SYNC_PID=
if [ -x /usr/local/bin/git-credential-osb ]; then
  /usr/local/bin/git-credential-osb sync &
  GIT_SYNC_PID=$!
fi

if [ -n "${SERVICE_MODE}" ]; then
  # Port, hostname and password come from the service config. The service
  # must not inherit the password from the environment either.
  env -u OPENCODE_PASSWORD -u OPENCODE_SERVER_PASSWORD opencode serve --service &
else
  opencode serve --hostname 127.0.0.1 --port "${PORT}" &
fi
OPENCODE_PID=$!

# VS Code in the browser, reached only through the manager's proxy on the
# sandbox's private bridge.
CODE_PID=
if [ -n "${TOKEN_FILE}" ] && [ -x /opt/openvscode-server/bin/openvscode-server ]; then
  # Connection details for the built-in OpenCode extension (chat and settings
  # sync), readable by root only. VS Code itself starts without the secrets in
  # its environment, so its terminals don't inherit them.
  node -e '
    const fs = require("node:fs");
    const config = {
      opencode: { url: "http://127.0.0.1:" + process.argv[2], password: process.env.OPENCODE_PASSWORD },
      workspace: process.argv[1],
      manager: { url: process.env.OSB_MANAGER_URL, token: process.env.OSB_CLIENT_TOKEN },
    };
    fs.writeFileSync("/run/osb/vscode.json", JSON.stringify(config), { mode: 0o600 });
    fs.chmodSync("/run/osb/vscode.json", 0o600);
  ' "${WORKSPACE}" "${PORT}"

  # First start: skip the Copilot sign-in and the welcome page. Settings the
  # user changes later are kept.
  SETTINGS="${HOME}/.openvscode-server/data/Machine/settings.json"
  if [ ! -e "${SETTINGS}" ]; then
    mkdir -p "$(dirname "${SETTINGS}")"
    printf '%s\n' '{' \
      '  "chat.disableAIFeatures": true,' \
      '  "workbench.startupEditor": "none",' \
      '  "workbench.welcomePage.walkthroughs.openOnInstall": false,' \
      '  "workbench.secondarySideBar.defaultVisibility": "visible",' \
      '  "telemetry.telemetryLevel": "off"' \
      '}' > "${SETTINGS}"
  fi
  (
    cd "${WORKSPACE}"
    export OSB_VSCODE_CONFIG="/run/osb/vscode.json"
    exec env -u OPENCODE_PASSWORD -u OSB_CLIENT_TOKEN /opt/openvscode-server/bin/openvscode-server \
      --host 0.0.0.0 --port "${OSB_CODE_PORT:-3000}" \
      --connection-token-file "${TOKEN_FILE}" \
      --server-base-path "${OSB_CODE_BASE:-/}" \
      --disable-telemetry --accept-server-license-terms \
      --disable-workspace-trust \
      --default-folder "${WORKSPACE}"
  ) &
  CODE_PID=$!
fi

shutdown() {
  kill -TERM "${GIT_SYNC_PID:-}" 2>/dev/null || true
  kill -TERM "${KEEPALIVE_PID:-}" 2>/dev/null || true
  kill -TERM "${CODE_PID:-}" 2>/dev/null || true
  kill -TERM "${OPENCODE_PID}" 2>/dev/null || true
}
trap shutdown TERM INT

# OpenCode loads plugins per location on first use. Touch the workspace
# location now and every minute so osbplugin connects and stays connected.
#
# Without a service config (older managers), the plain server is registered
# here once it answers (XDG_STATE_HOME/opencode/service.json, root only), so
# CLI commands still use it. The managed service registers itself, and a
# second writer would make it shut down.
node --input-type=module - "${PORT}" "${WORKSPACE}" <<'EOF' &
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const [port, workspace] = process.argv.slice(2)
const password = process.env.OPENCODE_PASSWORD
const authorization = 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64')
const url = `http://127.0.0.1:${port}`
const state = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
const file = path.join(state, 'opencode', 'service.json')
const managed = process.env.SERVICE_MODE === '1'
let registered = managed
// The last start's registration has an old password and pid.
if (!managed) fs.rmSync(file, { force: true })

async function register() {
  try {
    const response = await fetch(`${url}/api/info`, { headers: { authorization } })
    if (!response.ok) return false
    const info = await response.json()
    if (!Number.isInteger(info?.pid) || typeof info?.version !== 'string') return false
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    fs.writeFileSync(temp, JSON.stringify({ version: info.version, url, pid: info.pid, password }), { mode: 0o600 })
    fs.chmodSync(temp, 0o600)
    fs.renameSync(temp, file)
    return true
  } catch (error) {
    console.error(`osb: could not register the OpenCode service: ${error?.message ?? error}`)
    return false
  }
}

async function touch() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/api/plugin`, {
      headers: {
        authorization,
        'x-opencode-directory': workspace,
      },
    })
    return response.ok
  } catch {
    return false
  }
}

while (true) {
  const ok = await touch()
  if (ok && !registered) registered = await register()
  await new Promise((resolve) => setTimeout(resolve, ok ? 60_000 : 2_000))
}
EOF
KEEPALIVE_PID=$!

STATUS=0
wait "${OPENCODE_PID}" || STATUS=$?
kill -TERM "${KEEPALIVE_PID}" 2>/dev/null || true
kill -TERM "${CODE_PID:-}" 2>/dev/null || true
kill -TERM "${GIT_SYNC_PID:-}" 2>/dev/null || true
exit "${STATUS}"
