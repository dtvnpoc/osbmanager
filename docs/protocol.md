# OSB Manager protocol (OpenCode 2.6.7)

OSB Manager is a control plane for one trusted administrator and the
OpenCode clients they enroll. Clients run
[osbplugin](https://github.com/dtvnpoc/osbplugin) and always connect out to
the manager; the manager never opens a connection to a client.

```
browser ──HTTPS──▶ manager ◀──WSS── osbplugin (inside OpenCode)
                      │
                      └── host Docker socket ──▶ sandbox containers
                                                     (OpenCode + osbplugin)
```

## Authentication

### Administrator

- The browser authenticates with email and password. Passwords are hashed with
  Argon2. Sessions are opaque 32-byte bearer tokens stored as SHA-256 digests
  and expire after 12 hours.
- First start: if `OSB_ADMIN_EMAIL` and `OSB_ADMIN_PASSWORD` are set, that
  account is created. Otherwise the manager prints a one-time setup code to
  stderr (`First-start setup code: ...`) and the web UI asks for it together
  with the new email and password. The code is consumed on success.
- Every `/api` route except setup and login requires an admin session. Client
  tokens never grant admin access.

### Clients (OAuth 2.0 device authorization, RFC 8628)

The device flow needs only outbound HTTPS from the OpenCode machine and the
administrator's browser, so it works behind Cloudflare Tunnel or any HTTPS
reverse proxy.

1. The plugin calls `POST /oauth/device/code` with `client_id=osbplugin`,
   `name` and `location`.
2. OpenCode shows `verification_uri_complete` and `user_code`
   (TUI dialog or `/osb-auth`).
3. The administrator opens the link, compares the code, and approves or denies
   the device in the manager UI.
4. The plugin polls `POST /oauth/token` until it receives a client token. The
   token is issued exactly once and stored only as a digest on the manager.

Device codes expire after 10 minutes. Polling faster than `interval` returns
`slow_down`.

osbplugin 0.2.111 and later enroll once per computer: every OpenCode location
and every OpenCode process sharing one data folder (`~/.local/share/opencode`)
uses the same client, and only one of those processes holds the control
socket at a time. The reported `location` is the home folder (or
`OSB_WORKSPACE` in a sandbox). Older plugins enrolled each folder separately;
on upgrade the plugin keeps one of those clients and retires the others with
`POST /api/client/retire`.

## HTTP API

JSON bodies. Errors are `{ "error": "description" }`. Identifiers are UUIDs.
Authenticated routes take `Authorization: Bearer <token>`.

### Setup and session

| Method | Path          | Body                             | Response           |
| ------ | ------------- | -------------------------------- | ------------------ |
| GET    | `/api/setup`  |                                  | `{ required }`     |
| POST   | `/api/setup`  | `{ email, password, bootstrap }` | `{ token, email }` |
| POST   | `/api/login`  | `{ email, password }`            | `{ token, email }` |
| POST   | `/api/logout` |                                  | 204                |
| GET    | `/api/me`     |                                  | `{ email }`        |

### Device enrollment

| Method | Path                   | Body                                                                              | Response                                                                                        |
| ------ | ---------------------- | --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| POST   | `/oauth/device/code`   | `client_id, name, location` (form or JSON)                                        | `{ device_code, user_code, verification_uri, verification_uri_complete, expires_in, interval }` |
| POST   | `/oauth/token`         | `grant_type=urn:ietf:params:oauth:grant-type:device_code, device_code, client_id` | `{ access_token, token_type, client_id }` or `{ error }`                                        |
| GET    | `/api/devices/pending` |                                                                                   | `[{ user_code, name, location }]`                                                               |
| POST   | `/api/devices/approve` | `{ user_code }`                                                                   | 204                                                                                             |
| POST   | `/api/devices/deny`    | `{ user_code }`                                                                   | 204                                                                                             |

Token errors: `authorization_pending`, `slow_down`, `access_denied`,
`expired_token`, `invalid_request`, `invalid_client`,
`unsupported_grant_type`. Unknown and already used device codes return
`expired_token`.

### Clients

| Method | Path                     | Body                 | Response                                                         |
| ------ | ------------------------ | -------------------- | ---------------------------------------------------------------- |
| GET    | `/api/clients`           |                      | `[{ id, name, location, online, applied_revision, sync_error }]` |
| DELETE | `/api/clients/{id}`      |                      | 204, revokes the token and closes the socket                     |
| POST   | `/api/clients/{id}/sync` |                      | 204, resends the current settings                                |
| POST   | `/api/clients/{id}/rpc`  | `{ method, params }` | `{ result }`                                                     |
| POST   | `/api/client/retire`     |                      | 204; client token, not admin. Removes that client (not sandboxes) |

### Remote control RPC

RPC is a fixed allowlist. There is no shell, file, PTY, or raw HTTP proxy.
The manager checks every method and the exact set of parameter keys before
forwarding. Calls time out after 30 seconds (120 seconds for `sessions.btw`
and `sessions.rename`, which run a model request on the client) and are never
retried automatically. Calls to offline clients fail immediately.

| Method              | Params                                         | Result                           | Web UI           |
| ------------------- | ---------------------------------------------- | -------------------------------- | ---------------- |
| `projects.list`     | `{}`                                           | `[{ id, name, directory }]`      |                  |
| `projects.add` | `{ directory, create?: boolean }` | `{ id, name, directory }` |
| `fs.dirs` | `{ path?: absolute }` | `{ path, parent, home, separator, roots, entries: [{ name, path, hidden }], truncated? }` |
| `fs.mkdir` | `{ path: absolute }` | `{ path }` |
| `sessions.search` | `{ query?, directory?, cursor? }` | `{ sessions: SessionSummary[], next: string or null }` |
| `sessions.list`     | `{}`                                           | `[SessionSummary]`               |                  |
| `sessions.get`      | `{ sessionID }`                                | `SessionInfo`                    | `/usage`         |
| `sessions.create`   | `{ title?, directory? }`                                   | `SessionSummary`                 | `/new`           |
| `sessions.delete`   | `{ sessionID }`                                | `{}`                             |                  |
| `sessions.messages` | `{ sessionID }`                                | `[Message]` (last 200)           |                  |
| `sessions.attachment` | `{ sessionID, messageID, index }`            | `{ mime, base64 }`               | Image thumbnails |
| `goal.get`          | `{ sessionID }`                                | `{ goal: Goal or null }`         | Goal pill        |
| `goal.set`          | `{ sessionID, action, objective? }`            | `{ goal: Goal or null }`         | Goal pill        |
| `sessions.prompt`   | `{ sessionID, text, delivery? }`               | `{ id }`                         |                  |
| `sessions.command`  | `{ sessionID, name, text? }`                   | `{}`                             | `/init` etc.     |
| `sessions.btw`      | `{ sessionID, text }`                          | `{ text, cost }`                 | `/btw`           |
| `sessions.compact`  | `{ sessionID }`                                | `{}`                             | `/compact`       |
| `sessions.rename`   | `{ sessionID, title? }`                        | `{ title }`                      | `/rename`        |
| `sessions.agent`    | `{ sessionID, agent }`                         | `{}`                             | `/agent`         |
| `sessions.model`    | `{ sessionID, providerID, modelID, variant? }` | `{}`                             | `/model`         |
| `sessions.move`     | `{ sessionID, directory }`                     | `{}`                             | `/cd`            |
| `sessions.export`   | `{ sessionID }`                                | `{ session, messages }`          | `/export`        |
| `sessions.abort`    | `{ sessionID }`                                | `{}`                             | Stop             |
| `permissions.list`  | `{ sessionID }`                                | `[{ id, action, resources }]`    |                  |
| `permissions.reply` | `{ sessionID, requestID, decision }`           | `{}`                             |                  |
| `forms.list`        | `{ sessionID }`                                | `[{ id, title, fields }]`        |                  |
| `forms.reply`       | `{ sessionID, formID, answer }`                | `{}`                             |                  |
| `forms.cancel`      | `{ sessionID, formID }`                        | `{}`                             |                  |
| `catalog.get`       | `{}`                                           | `Catalog`                        | `/model`, `/mcp` |
| `config.reload`     | `{}`                                           | `{}`                             | `/reload`        |
| `plugins.list`      | `{}`                                           | `[PluginSummary]`                | Plugins page     |
| `plugins.gui`       | `{ id }`                                       | `GuiBundle`                      | GUI plugin host  |
| `plugins.rpc`       | `{ rpcID, method, input? }`                    | `{ ok, output }`/`{ ok, error }` | GUI plugin host  |

- `decision` is `once`, `always` or `reject`. `delivery` is `steer` or
  `queue` and only matters while the session is busy.
- `/btw` uses `session.generate`: a one-shot answer from the session context
  that is not added to the transcript. `/rename` without a title generates one
  the same way.
- `SessionSummary` is `{ id, title, directory, updated, busy }`. `SessionInfo`
  adds `agent`, `model`, `cost` and `tokens`.
- `Message` is a compact projection: `{ id, role, time, text, reasoning?,
tools?, agent?, model?, error?, pending?, files? }`. Roles are `user`, `assistant`,
  `synthetic`, `system`, `shell`, `skill` and `compaction`. Long text and tool
  output are truncated. User messages list their attachments in `files`
  (`{ name, mime }`, plugin 0.2.108+), and their text still ends with one
  `[file: name]` line per file for older managers.
- `sessions.attachment` returns one inline PNG, JPEG, GIF or WebP a user
  attached (index into `files`), up to 1 MiB. Anything else fails.
- `goal.get` and `goal.set` use OpenCode's own `/goal` (plugin 0.2.108+), the
  same goal the TUI and Desktop show. `Goal` is `{ objective, status, reason?,
rounds, maxRounds, updatedAt }` with `status` `active`, `paused` or
  `complete`. `goal.set` takes `action` `set` (with `objective`), `pause`,
  `resume` or `clear`, and runs `/goal` so OpenCode posts its usual notes.
- `Catalog` lists primary agents, enabled chat models, the default model,
  server commands, skills and MCP server status.
- Responses larger than about 2 MB fail with `response_too_large` instead of
  breaking the socket.
- `PluginSummary` is `{ id, source, target?, version?, features, status,
error? }` for every non-builtin plugin except osbplugin. `features` has
  `server`, `tui`, `rpc` and `gui` flags.
- `GuiBundle` is `{ id, revision, directory, manifest, files }`: the
  `./gui-experimental` folder of an active GUI plugin, read from where OpenCode
  installed it. Symlinks are skipped; at most 200 files and 2 MB.
- `plugins.rpc` calls another plugin's RPC method (`ctx.rpc`). Plugin errors
  come back as `{ ok: false, error }`. Plugin ids match
  `^[a-z0-9][a-z0-9._-]{0,63}$`; `osbplugin` itself is refused.

OpenCode remains the source of truth for sessions; the UI polls these
methods. `/terminal` is not available remotely.

### GUI plugins

The web UI hosts OpenCode GUI plugins (Psychoscript, contract 1.23 and
earlier), such as WakaCode's title bar item, without plugin-specific code:

- Each plugin runs in its own module Web Worker. Its TypeScript/JSX is
  compiled there with sucrase. Network globals (`fetch`, `WebSocket`,
  `importScripts`, ...) are removed before plugin code runs, and the worker
  never sees the admin token.
- The worker posts UI trees to the page, which validates them (node and depth
  limits, no raw HTML, `data:` images only, http(s) links only) and renders
  them as React components.
- `Server.RpcAsync` maps to `plugins.rpc` on the same client and requires the
  `server-rpc` capability. Raw HTTP (`Server.RequestAsync`) is not available.
- Supported places: `titlebar.end`, `sidebar.header`, `sidebar.section`,
  `sidebar.footer`, `session.header`, `composer.before`, `composer.toolbar`
  and `home.main`. Dialogs open as modals (bottom sheets on mobile). Plugin
  commands with a `slash` name join the `/` menu and the Ctrl+K palette.
- Plugins belong to the selected client, so their slots, dialogs and commands
  show only on that client's pages (sessions, archives, import, Plugins,
  Workspace, OpenCode API). Devices, Settings sync, Sandboxes and Connect a
  client hide them, and leaving a client page closes an open plugin dialog.
  The workers keep running in the background.
- Unsupported services and `Add*` APIs log one warning and do nothing.
- TUI plugins render in the terminal UI only. Their commands cannot be
  triggered remotely. Server plugin commands appear through `catalog.get`.

### Settings

See [Settings sync](sync.md) for `/api/sync`, profiles, current snapshot,
GitHub skills, conflicts and login import. The old `/api/settings` snapshot
endpoint was removed in 0.2. The three internal `sync.*` methods are not
available through the generic client RPC route.

### Sandboxes

| Method | Path                           | Body       | Response                                          |
| ------ | ------------------------------ | ---------- | ------------------------------------------------- |
| GET    | `/api/sandboxes`               |            | `[{ id, name, status, client_id, code, error? }]` |
| POST   | `/api/sandboxes`               | `{ name }` | 202, sandbox with `status: "creating"`            |
| POST   | `/api/sandboxes/{id}/start`    |            | sandbox                                           |
| POST   | `/api/sandboxes/{id}/stop`     |            | sandbox                                           |
| POST   | `/api/sandboxes/{id}/recreate` |            | 202, sandbox with `status: "creating"`            |
| POST   | `/api/sandboxes/{id}/code`     |            | `{ url }` and an access cookie for VS Code        |
| DELETE | `/api/sandboxes/{id}`          |            | 204                                               |

Shared git identity and HTTPS tokens for every sandbox: `GET`/`PUT
/api/sandboxes/git` (admin) and `GET /api/client/git` (sandbox clients only);
see [git.md](git.md).

Creating a sandbox can take minutes: the first one downloads the worker image.
`POST` returns at once and the manager finishes in the background. The list
shows `creating`, then the container state (`running`) or `failed` with an
`error`. `DELETE` on a failed entry dismisses it.

`recreate` replaces the container with one from the newest worker image and
keeps the workspace, OpenCode data and client; a sandbox made before VS Code
existed gets it this way. A failed update shows as `failed` with an `error`
until dismissed with `DELETE`, which then only clears the error.

#### VS Code

`code: true` means the container runs Microsoft's VS Code Server (web build). It listens on the
sandbox's own bridge, behind a connection token only the manager knows. The
manager serves it at `/sandbox/{id}/code/`, HTTP and WebSocket, to browsers
holding the access cookie from `POST /api/sandboxes/{id}/code` (admin auth,
HttpOnly, `SameSite=Strict`, limited to that path, 8 hours, invalid after a
manager restart). The manager strips its own cookies and credentials before
forwarding, rejects cross-site WebSocket and state-changing requests, and
answers `409` when the sandbox is stopped or has no VS Code.

VS Code runs on the manager's origin. A page served from inside the sandbox
there could act as the signed-in admin, so only open VS Code for sandboxes you
trust. Files that VS Code shows as web pages get `Content-Security-Policy: sandbox`.

## Client WebSocket

`GET /ws/client` with `Authorization: Bearer <client token>`. The manager
derives the client identity from the token. A new socket for the same client
replaces the old one.

| Direction        | Message                                                                                         |
| ---------------- | ----------------------------------------------------------------------------------------------- |
| manager → client | `{ type: "settings", revision, patterns, files, credentials, force }` on connect, save and sync |
| client → manager | `{ type: "settings_applied", revision, error, conflicts }` after applying a snapshot            |
| manager → client | `{ type: "request", id, method, params }`                                                       |
| client → manager | `{ type: "response", id, result }` or `{ type: "response", id, error }`                         |

The plugin reconnects with exponential backoff (1 s up to 15 s, plus jitter).
A socket that stays silent for 50 s (no message and no pong) is treated as
dead and replaced, so a half-open connection behind a proxy recovers on its
own.

The manager works on up to 64 requests per client at once. Further requests
wait their turn for up to 30 s instead of failing; only then do they return
`503 Client is busy`. A request the client fails returns `502` with the
client's reason, for example
`The client could not complete the request: Session not found: ses_…`.

Messages are JSON, at most 2 MB before compression. The plugin offers
`x-osb-compression: zstd-stream, zlib-stream` (zlib only on older Node). The
manager picks the best codec both support (zstd, then zlib), returns it in
the same response header and shows it on the client. Each direction then
keeps one compression stream per connection. A binary frame is the next
flushed chunk of that stream, so later messages reuse earlier history.
Messages under 512 bytes stay text frames, as does everything without a
codec. A chunk that fails to decompress or expands past 2 MB closes the
socket. See the plugin's
[protocol notes](https://github.com/dtvnpoc/osbplugin/blob/main/docs/protocol.md#compression).

## Settings sync on the client

`--sync` enables files, skills and provider and remote MCP login transfer for this manager. Use `--no-sync-auth` to opt out of login transfer. Both are enabled
for newly created sandboxes. Trust the administrator and every enrolled
machine: configuration can execute code, and a machine that controls its
client token can claim sync capabilities. Revoke untrusted devices.

See [sync.md](sync.md) for enrollment headers, transfer limits, backups and
conflict resolution.

## Sandboxes

Sandboxes are sibling containers on the host Docker Engine. They are enabled
whenever the manager can reach the engine socket.

- The manager talks to the engine through the Docker Engine API on its unix
  socket (`DOCKER_HOST=unix://...`, default `/var/run/docker.sock`). It never
  runs the `docker` CLI. It negotiates the API version and pulls the prebuilt worker image if missing, or builds from an explicitly configured `OSB_SANDBOX_IMAGE_CONTEXT`.
- When the manager runs in a container, it finds its own container ID from
  the `/etc/hostname` bind mount in `/proc/self/mountinfo`, so the container
  name and hostname do not matter. Each worker joins a separate
  `<OSB_SANDBOX_NETWORK>-<uuid>` bridge (default prefix `osb-sandboxes`)
  alongside the manager, which joins under the alias `osb-manager`. Workers
  get `http://osb-manager:<OSB_BIND port>`. The manager reattaches after
  recreation and checks ownership labels before managing existing containers
  and networks. A manager on the host (or with host networking) uses the
  engine's default bridge and gives workers `OSB_PUBLIC_URL`.
- The host path `$OSB_SANDBOX_HOST_DIR/<uuid>/` contains `workspace/`, `data/`
  and a root-owned `.osb-sandbox` marker. A short-lived, networkless helper
  manages those paths. Neither the manager nor workers mount the entire tree.
- `$OSB_SANDBOX_HOST_DIR/config` is a shared read-only worker mount. The manager
  publishes the current revision's files and skills through the helper, strips
  machine-specific bridge entries and installs the bundled bridge once.
  The shared tree only holds skills every computer gets. Sandbox settings
  frames carry credentials, MCP rules and the files of skills limited to that
  sandbox (written to `~/.agents/skills`), but no other files. The manager requests
  `config.reload` over the existing client socket. Other clients still use
  manifest downloads and conflict resolution.
- Each sandbox gets its own client token and runs the sandbox image with
  `OSB_MANAGER_URL`, `OSB_CLIENT_TOKEN`, `OSB_WORKSPACE` and, for the internal
  HTTP address, `OSB_TRUST_INTERNAL_HTTP=1`. The plugin enrolls from these
  variables without the device flow.
- New workers run as root with Docker default capabilities and
  `no-new-privileges`, publish no ports, and never see a Docker socket.
- Docker-in-Docker is off by default. `PUT /api/sandboxes/{id}/docker
  {enabled}` (the **Docker (privileged)** switch on a sandbox card) recreates
  the container like Update and answers like `recreate`. With it on, the
  container is privileged (and so not `no-new-privileges`) and gets its own
  Docker volume `osb-sandbox-docker-<id>` at `/var/lib/docker`. The image
  ships no Docker: an agent installs it (for example `apt-get install
  docker.io`, then `dockerd &`) and runs its own daemon. The host's Docker
  socket is never mounted, so the sandbox can't see or drive the host's
  containers through Docker, but a privileged container can reach the host
  kernel and devices, so only enable it for trusted work. Turning it off keeps
  the volume; deleting the sandbox removes it.
- Revoking a sandbox's client (`DELETE /api/clients/{id}`) also stops its
  container, so its OpenCode and VS Code don't keep running. The workspace and
  sandbox stay; Start answers 409 until **Update** (`recreate`) gives the
  sandbox a client again under the same id, with a new token. The revoked
  token never works again.
- Delete removes the container, revokes the client token, and removes the
  sandbox directory only if it is a canonical UUID directory with a matching
  marker. Deleting the last sandbox also removes the shared `config/`
  (checked against its `.osb-config` marker); the next sandbox publishes it
  again.

## Transport security

The plugin refuses plain `http://` hosts except `localhost`, `127.0.0.1`,
`[::1]`, or when `OSB_TRUST_INTERNAL_HTTP=1` (sandboxes only). Terminate TLS at a
reverse proxy or Cloudflare Tunnel and set `OSB_PUBLIC_URL` to that origin.

`projects.add` opens an absolute path on the connected computer through OpenCode `/api/location`. Set `create: true` (osbplugin 0.2.4+) to create the directory and missing parents first. Existing directories are reused without overwriting files. No Git repository is initialized.

`fs.dirs` and `fs.mkdir` (osbplugin 0.2.110+) back the "Open project" folder browser. `fs.dirs` lists the directories directly inside an absolute path (the user's home when `path` is omitted): hidden folders last, at most 1000 with `truncated: true` beyond that, files never included. `parent` is `null` at a filesystem root, and `roots` lists the drive roots on Windows or `/` elsewhere. `fs.mkdir` creates a folder and its missing parents without registering a project; `projects.add` does that once the user selects the folder.

### osbplugin 0.2.8

| Method | Params | Result |
| --- | --- | --- |
| `sessions.prompt` | adds optional `files: [{path,start,end}]`, `agents: [{name,start,end}]`, `skills: [{id,start,end}]` (max 20 each) | `{ id }` |
| `sessions.inbox` | `{ sessionID }` | `[{ id, type, delivery, created, text? }]` pending items, oldest first |
| `sessions.inbox.update` | `{ sessionID, inboxID, delivery: "steer" or "queue" }` | `{}` |
| `sessions.inbox.cancel` | `{ sessionID, inboxID }` | `{}` |
| `files.find` | `{ sessionID, query? }` | `[{ path, type }]` relative to the session folder (max 30) |
| `mcp.list` | `{ sessionID }` | `[{ name, title?, status, error? }]` for the session's folder |
| `mcp.connect` / `mcp.disconnect` | `{ sessionID, name }` | `{}`; lasts until OpenCode restarts |
| `plugins.rpc` | adds optional `directory` | runs the RPC in that folder, so GUI plugins follow the viewed session |

`@` mentions: `start`/`end` are UTF-16 offsets of the `@token` in `text`; the token must start with `@`. File paths are relative to the session folder and may not contain `..`. `catalog.get` also returns `subagents: [{ name, description? }]` for `@agent` suggestions.
