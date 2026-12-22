#!/bin/sh
# The manager supplies the global config and bridge via a read-only mount.
set -eu

: "${OSB_MANAGER_URL:?OSB_MANAGER_URL is required}"
: "${OSB_CLIENT_TOKEN:?OSB_CLIENT_TOKEN is required}"

WORKSPACE="${OSB_WORKSPACE:-/workspace}"
PORT=4096
OPENCODE_PASSWORD="$(node -e 'process.stdout.write(require("node:crypto").randomBytes(32).toString("hex"))')"
export OPENCODE_PASSWORD

opencode serve --hostname 127.0.0.1 --port "${PORT}" &
OPENCODE_PID=$!

shutdown() {
  kill -TERM "${KEEPALIVE_PID:-}" 2>/dev/null || true
  kill -TERM "${OPENCODE_PID}" 2>/dev/null || true
}
trap shutdown TERM INT

# OpenCode loads plugins per location on first use. Touch the workspace
# location now and every minute so osbplugin connects and stays connected.
node --input-type=module - "${PORT}" "${WORKSPACE}" <<'EOF' &
const [port, workspace] = process.argv.slice(2)
const authorization =
  'Basic ' + Buffer.from(`opencode:${process.env.OPENCODE_PASSWORD}`).toString('base64')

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
  await new Promise((resolve) => setTimeout(resolve, ok ? 60_000 : 2_000))
}
EOF
KEEPALIVE_PID=$!

STATUS=0
wait "${OPENCODE_PID}" || STATUS=$?
kill -TERM "${KEEPALIVE_PID}" 2>/dev/null || true
exit "${STATUS}"
