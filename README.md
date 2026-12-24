# OSB Manager

A self-hosted control plane for OpenCode V2. It keeps settings in sync across
your OpenCode clients, lets you view and drive their sessions from a browser,
and runs persistent sandbox workspaces in Docker.

OpenCode clients connect through
[osbplugin](https://github.com/dtvnpoc/osbplugin), which always connects out
to the manager over an authenticated WebSocket. Managed machines need no open
ports, and the manager never connects back.

| Path      | Contents                                         |
| --------- | ------------------------------------------------ |
| `src/`    | Rust server (Axum, DuckDB, Docker Engine API)    |
| `ui/`     | Web UI (Vite, React) with the GUI plugin host    |
| `deploy/` | Manager image and host Docker sandbox deployment |
| `docs/`   | [Protocol and trust model](docs/protocol.md)     |

## Deploy

The image is published to GitHub Container Registry as
`ghcr.io/dtvnpoc/osbmanager` (`latest`, release versions and `sha-<commit>`,
for amd64 and arm64). See [docs/deploy.md](docs/deploy.md) for the full guide:
requirements, HTTPS with Cloudflare Tunnel or Caddy, updates, backups and
troubleshooting.

Quick start on a Linux host with Docker:

```sh
mkdir osbmanager && cd osbmanager
curl -fsSLO https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/.env.example -o .env
nano .env                                   # set OSB_PUBLIC_URL and OSB_SANDBOX_HOST_DIR
sudo install -d -m 0700 /sandbox            # use your OSB_SANDBOX_HOST_DIR here
docker compose pull
docker compose up -d
docker compose logs -f osbmanager           # setup code, first-start progress
```

Compose mounts only the manager data volume and the host Docker socket. It
does not require `privileged: true` or mount Docker's data directory. **Socket
access still gives the manager host-level control.** Use a dedicated host.

`OSB_SANDBOX_HOST_DIR` is an absolute directory on that host, not a manager mount.
Workers share its `config/` read-only and have separate workspaces and OpenCode
data. The manager detects its own container, whatever it is named, and each
worker connects to it at `http://osb-manager:8080` on its own Docker bridge,
not through the public URL. See [deployment and migration](docs/deploy.md).

To build the image yourself (osbplugin is fetched from GitHub, or pass a local
checkout):

```sh
docker build -f deploy/Dockerfile -t osbmanager .
docker build -f deploy/Dockerfile --build-context osbplugin=../osbplugin -t osbmanager .
```

The web UI also hosts OpenCode GUI plugins from connected clients (for
example WakaCode's title bar item and dialog) in sandboxed workers; see
[docs/protocol.md](docs/protocol.md#gui-plugins).

## Run from source

```sh
cd ui && npm ci && npm run build && cd ..
OSB_UI_DIR=ui/dist OSB_DATA_DIR=./data cargo run
```

The server listens on `127.0.0.1:8080` by default.

| Variable                    | Default                               | Purpose                                        |
| --------------------------- | ------------------------------------- | ---------------------------------------------- |
| `OSB_BIND`                  | `127.0.0.1:8080`                      | Listen address                                 |
| `OSB_PUBLIC_URL`            | `http://127.0.0.1:8080`               | Origin used in device links                    |
| `OSB_DATA_DIR`              | `data`                                | DuckDB database directory                      |
| `OSB_UI_DIR`                | `ui/dist`                             | Built web UI                                   |
| `OSB_ADMIN_EMAIL`           |                                       | Create this admin on first start               |
| `OSB_ADMIN_PASSWORD`        |                                       | Password for that admin                        |
| `OSB_SANDBOX_HOST_DIR`           | `/sandbox`                            | Dedicated sandbox directory on the Docker host |
| `OSB_SANDBOX_IMAGE`         | `ghcr.io/dtvnpoc/osbmanager-sandbox:latest` | Sandbox image                                  |
| `OSB_SANDBOX_NETWORK`       | `osb-sandboxes`                       | Per-worker bridge name prefix                  |
| `OSB_SANDBOX_ADD_HOST`      | unset                                 | Optional `name:ip` entry for workers           |
| `OSB_SANDBOX_IMAGE_CONTEXT` |                                       | Build context used if the image is missing     |
| `DOCKER_HOST`               | `/var/run/docker.sock`                | Engine API socket (`unix://` or `npipe://`)    |

Sandboxes are enabled whenever the Docker socket is reachable. A manager run
from source on the host gives workers `OSB_PUBLIC_URL` as the manager address.

## Connect an OpenCode client

```sh
npx --yes --package=https://github.com/dtvnpoc/osbplugin/releases/download/v0.2.101/thedtvn-osb-setup-0.2.101.tgz -- osb-setup --host https://manager.example.com --sync
```

`--sync` enables files, skills and login transfer; add `--no-sync-auth` to
keep logins local. In OpenCode Desktop enable the OSB Manager extension and
run **Connect to OSB Manager** (or `/osb-auth` in TUI). Approve the displayed
code under Devices. The Connect page offers a small standalone installer
that avoids the npm dependency download. Admin web sign-in lasts seven days.

See the [osbplugin README](https://github.com/dtvnpoc/osbplugin) for plugin
details.

## Projects

In the selected computer's sidebar, click **+** beside Projects. Choose **Open existing** or **Create new** and enter an absolute path on that computer. Create new requires osbplugin 0.2.4 or later and creates missing parent directories. The selected project is used for new chats.

## Settings

Under **Settings → Skills**, paste `npx skills add https://github.com/mattpocock/skills --skill improve-codebase-architecture`,
choose **Find skills**, review the selection and install. The manager pins a GitHub
commit. Clients install its files on the next push or connection, without running
the pasted command. Use `@improve-codebase-architecture` to invoke this skill.

**Overview** lets you pull default files and custom paths such as
`oh-my-opencode-slim.jsonc`, review conflicts and save changes. The manager keeps only current settings.
**Providers** configures gateway URLs and automatic model discovery. **Plugins**
and **MCP servers** edit `opencode.json`; **Logins** imports credentials from a machine.

**Access** on an MCP server sets it on, off (listed, not started) or hidden for
every computer, with exceptions by computer name. New computers get the
setting for every computer. Rules match by server name, so a server that only
one laptop has in its own config, such as `cammcp`, can be hidden everywhere
else and off by default there. Skills get the same per source, with an
optional override per skill. See [access per computer](docs/sync.md#access-per-computer).
See [the sync guide](docs/sync.md) for limits, backup and upgrade details.

## Security model

This is built for one trusted administrator and machines they trust.

- Enrolled clients receive the shared configuration, including provider keys
  you choose to distribute. A compromised client can read them.
- The administrator can distribute plugin and MCP configuration, which runs
  code on clients.
- Login sync includes OAuth refresh tokens. Sharing can invalidate other sessions.
  File blobs and login values are encrypted at rest; protect `/data/secret.key`
  or supply `OSB_SECRET_KEY` externally. Inline config secrets are still visible
  in the Files editor. Prefer environment references.
- The manager has full access to the Docker API. Workers have no Docker
  socket. The shared configuration is visible to every worker; never put
  per-worker secrets in global config files.
- Use HTTPS for anything beyond localhost. The plugin refuses plain HTTP to
  remote hosts.

## Development checks

```sh
cargo fmt --check && cargo clippy --all-targets && cargo test
cd ui && npm run build
```
