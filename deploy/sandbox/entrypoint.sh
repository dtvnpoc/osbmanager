#!/bin/sh
# Registers the preinstalled osbplugin in the sandbox's persistent OpenCode
# config, runs OpenCode headless, and keeps the /workspace location loaded so
# the plugin stays connected. The manager is reached only through the
# plugin's outbound WebSocket; this container publishes no ports.
set -eu

: "${OSB_MANAGER_URL:?OSB_MANAGER_URL is required}"
: "${OSB_CLIENT_TOKEN:?OSB_CLIENT_TOKEN is required}"

WORKSPACE="${OSB_WORKSPACE:-/workspace}"
PORT=4096
CONFIG_DIR="${HOME}/.config/opencode"
CONFIG_FILE="${CONFIG_DIR}/opencode.jsonc"
mkdir -p "${CONFIG_DIR}"

if [ ! -f "${CONFIG_FILE}" ]; then
  printf '{\n  "$schema": "https://opencode.ai/config.json"\n}\n' > "${CONFIG_FILE}"
fi

# Keep exactly one bridge entry pointing at the pinned local copy.
node --input-type=module - "${CONFIG_FILE}" "${OSB_MANAGER_URL}" <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'

const require = createRequire('/opt/osbplugin/package.json')
const { applyEdits, modify, parse } = require('jsonc-parser')

const [file, host] = process.argv.slice(2)
const original = readFileSync(file, 'utf8')
const config = parse(original, [], { allowTrailingComma: true }) ?? {}
const existing = Array.isArray(config.plugins) ? config.plugins : []

const plugins = existing.filter((entry) => {
  const name = typeof entry === 'string' ? entry : entry?.package
  return !/(?:^|[\\/])osbplugin(?:@|[\\/]|$)/.test(String(name ?? ''))
})
plugins.push({
  package: '/opt/osbplugin',
  options: { host, sync: true },
})

const edits = modify(original, ['plugins'], plugins, {
  formattingOptions: { insertSpaces: true, tabSize: 2, eol: '\n' },
})
writeFileSync(file, applyEdits(original, edits))
EOF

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
