#!/bin/sh
# Starts the private Docker engine, then runs the manager in the foreground.
#
# The manager talks to the engine through its unix socket with the Docker
# Engine API: it creates the sandbox network and builds the sandbox image on
# first start. No docker CLI calls happen here or in the manager.
set -eu

SOCKET_DIR=/run/osb
SOCKET="${SOCKET_DIR}/docker.sock"
mkdir -p "${SOCKET_DIR}" "${OSB_DATA_DIR}" "${OSB_SANDBOX_ROOT}"
chmod 0700 "${SOCKET_DIR}" "${OSB_DATA_DIR}"

# The engine listens only on a private unix socket inside this container.
# `dind` prepares nested cgroups (v1 and v2) before starting dockerd.
dind dockerd \
  --host="unix://${SOCKET}" \
  --data-root=/var/lib/docker \
  --userland-proxy=false \
  >/var/log/dockerd.log 2>&1 &
DOCKERD_PID=$!

shutdown() {
  kill -TERM "${MANAGER_PID:-}" 2>/dev/null || true
  kill -TERM "${DOCKERD_PID}" 2>/dev/null || true
  wait
}
trap shutdown TERM INT

echo "Waiting for the sandbox engine socket..."
for _ in $(seq 1 60); do
  if [ -S "${SOCKET}" ]; then
    break
  fi
  if ! kill -0 "${DOCKERD_PID}" 2>/dev/null; then
    echo "dockerd exited; see /var/log/dockerd.log" >&2
    tail -n 50 /var/log/dockerd.log >&2 || true
    exit 1
  fi
  sleep 1
done

osbmanager &
MANAGER_PID=$!
STATUS=0
wait "${MANAGER_PID}" || STATUS=$?
kill -TERM "${DOCKERD_PID}" 2>/dev/null || true
wait "${DOCKERD_PID}" 2>/dev/null || true
exit "${STATUS}"
