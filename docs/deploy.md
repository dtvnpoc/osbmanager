# Deploying OSB Manager

OSB Manager runs the Rust server and web UI in one container. It uses the
host Docker Engine for workers. External OpenCode clients use the public HTTPS
origin. Sandboxes use Docker DNS and never need the public route to connect.

## Requirements

- A Linux host (VM or bare metal) with Docker Engine 24+ and the Compose
  plugin. amd64 and arm64 images are published.
- Use a dedicated Linux Docker host with `/var/run/docker.sock`. No privileged
  flag, nested daemon, socket proxy or `/var/lib/docker` mount is needed. The
  socket is still equivalent to root access on a typical Docker host.
- 2 GB RAM for the manager, plus about 2 GB per running sandbox (each sandbox
  is limited to 2 GB, 2 CPUs and 512 processes). 20 GB disk or more; the
  sandbox image alone is about 1 GB.
- A public HTTPS origin, for example `https://osb.example.com`, through
  Cloudflare Tunnel or a reverse proxy. No inbound ports are needed on client
  machines.

Use a standard Linux Docker Engine with Linux bind mounts and UID ownership.
The default setup assumes rootful Docker without user namespace remapping.

## 1. Get the compose file

```sh
mkdir -p /opt/osbmanager && cd /opt/osbmanager
curl -fsSLO https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/.env.example -o .env
chmod 600 .env
```

## 2. Configure `.env`

| Variable               | Example                   | Notes                                                                |
| ---------------------- | ------------------------- | -------------------------------------------------------------------- |
| `OSB_PUBLIC_URL`       | `https://osb.example.com` | Required. Origin users and clients open                              |
| `OSB_SANDBOX_HOST_DIR` | `/sandbox`                | Dedicated absolute directory on the Docker host, not a manager mount |
| `OSB_ADMIN_EMAIL`      | `you@example.com`         | Optional. Creates the admin on first start                           |
| `OSB_ADMIN_PASSWORD`   | a long random password    | Optional. Remove it from `.env` after setup                          |
| `OSB_LISTEN`           | `127.0.0.1:8080`          | Host address of the UI; keep it on loopback                          |
| `OSB_SECRET_KEY`       | 64 hex digits             | Optional external key; see Backups                                   |
| `OSB_GITHUB_TOKEN`     | read-only GitHub token    | Optional for private skill repos and higher API limits               |

Without `OSB_ADMIN_EMAIL`/`OSB_ADMIN_PASSWORD`, the manager prints a one-time
setup code in its log and the browser asks for it.

Create the matching directory on the Docker host first. Use a new, empty,
root-owned directory, not a symlink or a directory shared with other services:

```sh
sudo install -d -m 0700 /sandbox  # or the exact OSB_SANDBOX_HOST_DIR you chose
```

The manager does not mount this directory. A networkless helper container
creates and cleans the UUID folders and publishes the global config. Each
worker gets just four bind mounts:

| Host path under `OSB_SANDBOX_HOST_DIR` | Worker path                                | Access              |
| -------------------------------------- | ------------------------------------------ | ------------------- |
| `config/`                              | `/root/.config/opencode`                   | Shared, read-only   |
| `<uuid>/service.json`                  | `/root/.config/opencode/service.json`      | Private, read-only  |
| `<uuid>/workspace/`                    | `/root`                                    | Private, read/write |
| `<uuid>/data/`                         | `/root/.local/share/opencode`              | Private, read/write |

`<uuid>/service.json` (mode 0600) fixes the sandbox's OpenCode server at
`127.0.0.1:4096` with its own random password. The worker runs
`opencode serve --service`, so OpenCode never has to write into the read-only
config, and `opencode session export|import|list` in a sandbox terminal finds
the running server without extra flags. The shared `config/` always holds an
empty `service.json` placeholder; a synced `service.json` is never published.
Sandboxes created by an older manager get the file the next time they are
recreated.

Edit the shared configuration through **Settings**, not on disk. The next
publish removes files that are not in the revision.

**Deleting a sandbox** in the dashboard cleans up after it: it removes the
container, its network and client token, and the whole `<uuid>/` folder
(workspace and OpenCode data). Deleting the last sandbox also removes
`config/`, leaving the host directory empty; the next sandbox publishes it
again. Nothing outside `OSB_SANDBOX_HOST_DIR` is touched. Stopping a sandbox
keeps everything.

To remove all sandbox data by hand (for example after uninstalling), delete
the sandboxes in the dashboard first, or stop and remove their containers
(`docker ps -a --filter label=osb.managed=true`), then:

````sh
sudo rm -rf /sandbox  # the exact OSB_SANDBOX_HOST_DIR you chose
``` Secrets written inline
are readable by all workers. Each worker has its own credential database,
but receives the logins you share through OSB. Treat backups as sensitive.

The manager detects its own container and gives each worker a private bridge
that both join. Workers reach the manager at `http://osb-manager:8080`, an
alias the manager sets on that bridge. The service name, `container_name` and
`hostname` can be anything. Workers retain outbound internet access for model
APIs. The public URL and Cloudflare Tunnel are only for browsers and external
clients.

## 3. Start it

The image is set directly in `docker-compose.yml` as `ghcr.io/dtvnpoc/osbmanager:latest`.
To pin a release or commit, change the tag on the `image:` line.

If GHCR returns `denied` or `unauthorized`, log in with an account that can
read the package: `docker login ghcr.io -u YOUR_GITHUB_USERNAME`. Supply a
classic PAT with `read:packages` at the password prompt. Alternatively use
`git clone https://github.com/dtvnpoc/osbmanager.git`, configure `.env` in
its `deploy` directory and run `docker compose up -d --build` there.

```sh
docker compose pull
docker compose up -d
docker compose logs -f osbmanager
````

The first start takes a few minutes. Wait for these lines:

```
First-start setup code: ...        (only without OSB_ADMIN_*)
Pulling sandbox image ghcr.io/dtvnpoc/osbmanager-sandbox:latest...
Manager listening on http://0.0.0.0:8080
```

Check it locally with `curl http://127.0.0.1:8080/health`, which prints `ok`.

## 4. Put HTTPS in front

The manager publishes plain HTTP on loopback. Clients refuse plain HTTP to
remote hosts, so expose it through one of these.

### Cloudflare Tunnel (no open ports)

```sh
cloudflared tunnel login
cloudflared tunnel create osb
cloudflared tunnel route dns osb osb.example.com
cat > ~/.cloudflared/config.yml <<'EOF'
tunnel: osb
credentials-file: /root/.cloudflared/<tunnel-id>.json
ingress:
  - hostname: osb.example.com
    service: http://127.0.0.1:8080
  - service: http_status:404
EOF
cloudflared service install
```

WebSockets work through Cloudflare Tunnel without extra settings. For a quick
test, `cloudflared tunnel --url http://127.0.0.1:8080` gives a temporary
`trycloudflare.com` origin; set `OSB_PUBLIC_URL` to it and restart.

Sandbox VS Code (`/sandbox/<id>/code/`) goes through the same hostname; the
manager forwards it to the container itself, so no extra tunnel route or
published port is needed. If browsers often see 502 errors while the manager
is healthy, the tunnel is losing its QUIC connections; run cloudflared with
`--protocol http2`.

### Caddy (automatic Let's Encrypt)

```
osb.example.com {
    reverse_proxy 127.0.0.1:8080
}
```

Caddy proxies WebSockets automatically. With nginx, forward the `Upgrade` and
`Connection` headers for `/ws/client` and raise `proxy_read_timeout` (for
example to `1h`).

## 5. First login and clients

1. Open `OSB_PUBLIC_URL` and sign in (or enter the setup code and create the
   admin account).
2. On each OpenCode machine, run the command shown on the **Connect a client**
   page:

   ```sh
   npx --yes @thedtvn/osb-setup@latest --host https://osb.example.com --sync
   ```

   Keep `--sync` for settings, skills and logins on trusted
   machines that should share provider and remote MCP credentials. Under
   **Settings → Logins**, preview and commit accounts from one machine.
   New sandboxes receive these accounts automatically. Shared OAuth refresh
   tokens can cause sign-outs. See [Settings sync](sync.md).

3. Restart OpenCode, choose **Authorize**, and approve the code under
   **Devices** in the manager.
4. Under **Sandboxes**, create a workspace. Its OpenCode connects back by
   itself within a minute and appears as a client.
5. Optional: connect the official OpenCode apps (Desktop, iOS, Android).
   Under **Settings → OpenCode apps**, scan the pairing QR code in the app,
   or create a password login and add `OSB_PUBLIC_URL` as a server with user
   `opencode`. The app then sees every computer with osbplugin 0.2.112 or
   later as folders under `/<computer>/…` and projects as
   `<computer>-<project>`. Terminals and client MCP in the apps need
   osbplugin 0.2.113 on that computer. Revoke a device there to sign it out. Behind
   Cloudflare, set `OSB_TRUST_CF_IP=1` so failed sign-ins are limited per
   visitor instead of only globally. See [Unified API](unified-api.md).

## Updating

**Migrating from Docker-in-Docker:** Back up the old Compose file, `.env`,
and all three old volumes before changing the deployment. Export workspaces
and settings you need while the old engine is still running. Its containers
and named sandbox volume do not automatically migrate to the host engine.
Create fresh host sandboxes and restore the needed workspace files into the
new UUID directories while those workers are stopped. Legacy records are not
targets for host directory deletion. Never point the host daemon at the old
engine volume. Keep `osbmanager_osb-data` and the original encryption key.
Do not run `docker compose down -v`.

`OSB_SANDBOX_DIR` was renamed to `OSB_SANDBOX_HOST_DIR` in 0.2.2. The old
name still works (with a warning in the log); rename it in `.env` when
convenient and keep the same path.

For subsequent updates with the host deployment:

```sh
docker compose pull
docker compose up -d
```

Keep `OSB_SANDBOX_HOST_DIR` and the network prefix stable. Workers survive manager
updates and keep their original image. The manager reattaches to their bridges
on startup. Stopping or removing the manager alone does not stop workers.

## Backups

The data volume includes encrypted file blobs and login values. Protect the
backup as a secret: it also contains the generated `secret.key` unless you
set `OSB_SECRET_KEY` (64 hex digits) separately. In that case, back up the
external key separately and restore it before starting the manager. Do not
change the key on an existing installation without migrating its data.

| Storage                     | Contents                                                      |
| --------------------------- | ------------------------------------------------------------- |
| `osbmanager_osb-data`       | DuckDB database: admin, clients, settings                     |
| Host `OSB_SANDBOX_HOST_DIR` | Shared configuration, individual workspaces and OpenCode data |

Stop all sandbox workers in the dashboard first, then stop the manager for a
consistent copy. Replace `/sandbox` below if you chose another host path.

```sh
docker compose stop
docker run --rm -v osbmanager_osb-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/osb-data-$(date +%F).tgz -C /data .
sudo tar czf "$PWD/osb-sandboxes-$(date +%F).tgz" -C /sandbox .
docker compose start
```

Start the workers again in the dashboard. File backups do not include Docker
container metadata or replace the host engine's disaster recovery plan.

## Troubleshooting

| Symptom                                      | Check                                                                                                                                   |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Docker socket unavailable                    | Check `docker info` and that `/var/run/docker.sock` exists and is accessible.                                                           |
| Sandbox storage check failed                 | The message names the problem. The host directory must be owned by root and not group/world writable; an empty one is fixed automatically. Otherwise run the `chown`/`chmod` it shows. Do not reuse an unmanaged `config/`. |
| Sandboxes show `unavailable`                 | `docker compose logs osbmanager \| grep -i docker` for engine setup errors.                                                             |
| Sandbox stays offline                        | Run `docker logs osb-sandbox-<uuid>` and `docker network inspect osb-sandboxes-<uuid>`. Both the worker and manager should be attached. |
| Device link opens the wrong host             | `OSB_PUBLIC_URL` must be the exact public origin, without a path.                                                                       |
| Client says `Use HTTPS for a remote manager` | Serve the manager over HTTPS (step 4).                                                                                                  |
| WebSocket drops every minute                 | Raise the reverse proxy's read timeout.                                                                                                 |

## Building the image yourself

```sh
git clone https://github.com/dtvnpoc/osbmanager && cd osbmanager
docker build -f deploy/Dockerfile -t osbmanager .
```

osbplugin is fetched from GitHub at `v0.2.116` (`--build-arg OSBPLUGIN_REF=<branch or tag>`).
To bundle a local checkout instead:

```sh
docker build -f deploy/Dockerfile --build-context osbplugin=../osbplugin -t osbmanager .
```

The bundled DuckDB compile needs about 2 GB of memory per job. On small
machines keep `--build-arg CARGO_BUILD_JOBS=2` (the default) or lower.

## Image publishing

`.github/workflows/docker.yml` builds the image on native amd64 and arm64
runners and pushes multi-arch manifests to `ghcr.io/dtvnpoc/osbmanager` and `ghcr.io/dtvnpoc/osbmanager-sandbox`. Set the sandbox GHCR package visibility to Public on its first publication.

| Trigger        | Tags                                |
| -------------- | ----------------------------------- |
| Push to `main` | `latest`, `sha-<commit>`            |
| Tag `v1.2.3`   | `1.2.3`, `1.2`, `sha-<commit>`      |
| Pull request   | amd64 build only, nothing is pushed |
| Manual run     | Choose the osbplugin ref to bundle  |

After the new image is published, the workflow deletes every older image
from the registry. It keeps only the new image and the one tagged `latest`
(a release tag does not move `latest`), with their per-platform manifests.
Pin `sha-<commit>` or a version only until the next push replaces it. A
deleted version can be restored for 30 days from the package settings.

To release: `git tag v0.2.0 && git push origin v0.2.0`.

New workers run as root with Docker default capabilities and Node LTS, npm, uv and uvx. Their workspace is mounted at `/root`, with separate shared config and private OpenCode data mounts. Existing containers retain their old image, user and mount layout. To adopt the new layout, back up and recreate them. Set `OSB_SANDBOX_IMAGE` to override the image; for an explicit local build, set `OSB_SANDBOX_IMAGE_CONTEXT=/app/sandbox-image` and a local image tag.
