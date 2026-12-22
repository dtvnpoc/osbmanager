# Deploying OSB Manager

OSB Manager runs as a single container: the Rust server, the web UI and a
private Docker engine for sandbox workspaces. OpenCode clients connect to it
over HTTPS, so the only thing it needs from the network is one public HTTPS
origin.

## Requirements

- A Linux host (VM or bare metal) with Docker Engine 24+ and the Compose
  plugin. amd64 and arm64 images are published.
- The container must run **privileged**: it starts its own `dockerd` for
  sandboxes. Use a host you dedicate to this; the container is not a
  multi-tenant boundary.
- 2 GB RAM for the manager, plus about 2 GB per running sandbox (each sandbox
  is limited to 2 GB, 2 CPUs and 512 processes). 20 GB disk or more; the
  sandbox image alone is about 1 GB.
- A public HTTPS origin, for example `https://osb.example.com`, through
  Cloudflare Tunnel or a reverse proxy. No inbound ports are needed on client
  machines.

Docker Desktop on Windows or macOS also works for trying it out (the WSL 2
backend on Windows). Rootless Docker and Podman cannot run the nested engine.

## 1. Get the compose file

```sh
mkdir -p /opt/osbmanager && cd /opt/osbmanager
curl -fsSLO https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/dtvnpoc/osbmanager/main/deploy/.env.example -o .env
chmod 600 .env
```

## 2. Configure `.env`

| Variable             | Example                             | Notes                                         |
| -------------------- | ----------------------------------- | --------------------------------------------- |
| `OSB_PUBLIC_URL`     | `https://osb.example.com`           | Required. Origin users and clients open       |
| `OSB_ADMIN_EMAIL`    | `you@example.com`                   | Optional. Creates the admin on first start    |
| `OSB_ADMIN_PASSWORD` | a long random password              | Optional. Remove it from `.env` after setup   |
| `OSB_IMAGE`          | `ghcr.io/dtvnpoc/osbmanager:latest` | Pin `:0.1.0` or `:sha-abc1234` for production |
| `OSB_LISTEN`         | `127.0.0.1:8080`                    | Host address of the UI; keep it on loopback   |

Without `OSB_ADMIN_EMAIL`/`OSB_ADMIN_PASSWORD`, the manager prints a one-time
setup code in its log and the browser asks for it.

## 3. Start it

```sh
docker compose pull
docker compose up -d
docker compose logs -f osbmanager
```

The first start takes a few minutes. Wait for these lines:

```
Building sandbox image osb-opencode-sandbox:2.6.7 (first start only)...
Manager listening on http://0.0.0.0:8080
First-start setup code: ...        (only without OSB_ADMIN_*)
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
   npx github:dtvnpoc/osbplugin install --host https://osb.example.com
   ```

   Add `--sync` to let the manager push settings and provider keys there.

3. Restart OpenCode, choose **Authorize**, and approve the code under
   **Devices** in the manager.
4. Under **Sandboxes**, create a workspace. Its OpenCode connects back by
   itself within a minute and appears as a client.

## Updating

```sh
docker compose pull
docker compose up -d
```

Data, sandboxes and the engine's image cache live in volumes and survive
updates. A new manager version builds a new sandbox image tag on first start
when the bundled OpenCode version changes. Existing sandboxes keep running on
the image they were created with until you recreate them.

## Backups

| Volume                     | Contents                                         |
| -------------------------- | ------------------------------------------------ |
| `osbmanager_osb-data`      | DuckDB database: admin, clients, settings        |
| `osbmanager_osb-sandboxes` | Sandbox workspaces, OpenCode config and sessions |
| `osbmanager_osb-docker`    | Engine state and images (rebuildable)            |

Stop the container for a consistent copy:

```sh
docker compose stop
docker run --rm -v osbmanager_osb-data:/data -v "$PWD":/backup alpine \
  tar czf /backup/osb-data-$(date +%F).tgz -C /data .
docker run --rm -v osbmanager_osb-sandboxes:/sandbox -v "$PWD":/backup alpine \
  tar czf /backup/osb-sandboxes-$(date +%F).tgz -C /sandbox .
docker compose start
```

## Troubleshooting

| Symptom                                      | Check                                                                                                                                                                           |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dockerd exited` in the log                  | The container is not privileged, or the host kernel lacks overlayfs/iptables. Run with `privileged: true`.                                                                      |
| Sandboxes show `unavailable`                 | `docker compose logs osbmanager \| grep -i docker` for engine setup errors.                                                                                                     |
| Sandbox stays offline                        | The first sandbox waits for the image build to finish. Then look for errors from the sandbox's container in the manager log and in `/var/log/dockerd.log` inside the container. |
| Device link opens the wrong host             | `OSB_PUBLIC_URL` must be the exact public origin, without a path.                                                                                                               |
| Client says `Use HTTPS for a remote manager` | Serve the manager over HTTPS (step 4).                                                                                                                                          |
| WebSocket drops every minute                 | Raise the reverse proxy's read timeout.                                                                                                                                         |

## Building the image yourself

```sh
git clone https://github.com/dtvnpoc/osbmanager && cd osbmanager
docker build -f deploy/Dockerfile -t osbmanager .
```

osbplugin is fetched from GitHub (`--build-arg OSBPLUGIN_REF=<branch or tag>`).
To bundle a local checkout instead:

```sh
docker build -f deploy/Dockerfile --build-context osbplugin=../osbplugin -t osbmanager .
```

The bundled DuckDB compile needs about 2 GB of memory per job. On small
machines keep `--build-arg CARGO_BUILD_JOBS=2` (the default) or lower.

## Image publishing

`.github/workflows/docker.yml` builds the image on native amd64 and arm64
runners and pushes a multi-arch manifest to `ghcr.io/dtvnpoc/osbmanager`:

| Trigger        | Tags                                |
| -------------- | ----------------------------------- |
| Push to `main` | `latest`, `sha-<commit>`            |
| Tag `v1.2.3`   | `1.2.3`, `1.2`, `sha-<commit>`      |
| Pull request   | amd64 build only, nothing is pushed |
| Manual run     | Choose the osbplugin ref to bundle  |

To release: `git tag v0.1.0 && git push origin v0.1.0`.
