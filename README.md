# OSB Manager

A self-hosted control plane for OpenCode V2. It keeps settings in sync across
your OpenCode clients, lets you view and drive their sessions from a browser,
and runs persistent sandbox workspaces in Docker.

OpenCode clients connect through
[osbplugin](https://github.com/dtvnpoc/osbplugin), which always connects out
to the manager over an authenticated WebSocket. Managed machines need no open
ports, and the manager never connects back.

| Path      | Contents                                                          |
| --------- | ----------------------------------------------------------------- |
| `src/`    | Rust server (Axum, DuckDB, Docker Engine API)                     |
| `ui/`     | Web UI (Vite, React) with the GUI plugin host                     |
| `deploy/` | Single-container image with a private Docker engine for sandboxes |
| `docs/`   | [Protocol and trust model](docs/protocol.md)                      |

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
nano .env                                   # set OSB_PUBLIC_URL
docker compose up -d
docker compose logs -f osbmanager           # setup code, first-start progress
```

The container is privileged because it runs its own Docker engine for
sandboxes. On first start the manager builds the sandbox image (OpenCode 2.6.7
with osbplugin) through that engine's API, which takes a few minutes.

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

| Variable                    | Default                               | Purpose                                     |
| --------------------------- | ------------------------------------- | ------------------------------------------- |
| `OSB_BIND`                  | `127.0.0.1:8080`                      | Listen address                              |
| `OSB_PUBLIC_URL`            | `http://127.0.0.1:8080`               | Origin used in device links                 |
| `OSB_DATA_DIR`              | `data`                                | DuckDB database directory                   |
| `OSB_UI_DIR`                | `ui/dist`                             | Built web UI                                |
| `OSB_ADMIN_EMAIL`           |                                       | Create this admin on first start            |
| `OSB_ADMIN_PASSWORD`        |                                       | Password for that admin                     |
| `OSB_DOCKER_ENABLED`        | off                                   | `1` enables sandboxes                       |
| `OSB_SANDBOX_ROOT`          | `/sandbox`                            | Root of `<uuid>/{workspace,config,data}`    |
| `OSB_SANDBOX_IMAGE`         | `osb-opencode-sandbox:2.6.7-osb0.2.0` | Sandbox image                               |
| `OSB_SANDBOX_MANAGER_URL`   | `OSB_PUBLIC_URL`                      | Manager URL as seen from sandboxes          |
| `OSB_SANDBOX_NETWORK`       | engine default                        | Docker network for sandboxes (created)      |
| `OSB_SANDBOX_ADD_HOST`      | `osb-manager:<gateway>`               | `name:ip` host entry for sandboxes          |
| `OSB_SANDBOX_IMAGE_CONTEXT` |                                       | Build context used if the image is missing  |
| `DOCKER_HOST`               | `/var/run/docker.sock`                | Engine API socket (`unix://` or `npipe://`) |

## Connect an OpenCode client

```sh
npx github:dtvnpoc/osbplugin install --host https://manager.example.com
```

Add `--sync` for managed files and skills. On trusted machines, add
`--sync-auth` as well for provider and remote MCP login transfer. Restart OpenCode. When the plugin is not yet
authorized, the TUI shows an **Authorize** dialog with a link and code; run
`/osb-auth` to open it again. Approve the device in the manager. The **Connect**
page in the UI shows the same steps with your manager's URL filled in.

See the [osbplugin README](https://github.com/dtvnpoc/osbplugin) for plugin
details.

## Settings

Under **Settings → Skills**, paste `npx skills add https://github.com/mattpocock/skills --skill improve-codebase-architecture`,
choose **Find skills**, review the selection and install. The manager pins a GitHub
commit. Clients install its files on the next push or connection, without running
the pasted command. Use `@improve-codebase-architecture` to invoke this skill.

**Overview** lets you pull default files and custom paths such as
`oh-my-opencode-slim.jsonc`, review conflicts and commit changes. **Plugins**
and **MCP servers** edit the global configuration. **Logins** imports credentials
from one machine. **History** restores files, skills and profiles, not credentials.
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
  in the Files editor and revision history. Prefer environment references.
- The privileged manager container is not a multi-tenant boundary. Run it on
  a dedicated host.
- Use HTTPS for anything beyond localhost. The plugin refuses plain HTTP to
  remote hosts.

## Development checks

```sh
cargo fmt --check && cargo clippy --all-targets && cargo test
cd ui && npm run build
```
