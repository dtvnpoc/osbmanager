# Unified OpenCode API (design, pass 1)

Goal: `https://<manager>/` answers like one OpenCode 2.6.7 server whose
folders and sessions are those of every connected computer. The official apps
(Desktop, iOS, Android) connect to it with a device password or a pairing
code. Status: design under review; nothing below is implemented yet.

## Facts this relies on (OpenCode 2.6.7 source, tag `v2.6.7`)

- Auth: `Authorization: Basic base64(opencode:<password>)`, or the same base64
  in the `auth_token` query. Sessions tokens from pairing are just passwords
  (`packages/server/src/middleware/authorization.ts:56-62`). 401 body:
  `{"_tag":"UnauthorizedError","message":"Authentication required"}`, plus
  `www-authenticate: Basic realm="Secure Area"` when `Sec-Fetch-Mode` is
  absent or `navigate` (same file, 64-79).
- Pairing: `GET /auth/connect/{code}`; `Accept: text/html` redirects to
  `/#pair=<code>` without consuming; otherwise consumes and returns
  `{"token"}`, 401 when expired or used (`handlers/server.ts:38-57`). QR is
  `JSON {code, urls}` (`cli/.../pair.ts:48`). Desktop reduces a pasted link to
  its origin (`opencode-kit/src/pairing.rs:17-33`) and sends
  `Accept: application/json`, no redirects.
- Desktop keeps the base URL including any path (`client.rs:337-349`), sends
  Basic on every request including `/api/event` (`sse/dial.rs:93-109`), sends
  no Origin, and asks `Accept-Encoding: gzip, identity` for SSE.
- `/api/info` must have a string `version`; Desktop also reads `pid`,
  `hostname`, `urls`, `paths.tmp` (uploads write to
  `<paths.tmp>/uploads/<id>/<name>` via `/api/experimental/fs/write`,
  `client/upload.rs:108-120`) and `capabilities.persistentPty`.
- Directory: `location[directory]` query wins over the percent-encoded
  `x-opencode-directory` header (`server/src/location.ts:73-94`).
- Desktop path helpers accept either separator, drive letters and UNC
  (`opencode-kit/src/path.rs`); a POSIX-looking `/TheDT/C:/Users/x` is a
  normal absolute path to them, with basename `x`.
- IDs: session `ses_` + descending time + random, pty `pty_`, message `msg_`,
  permission `per_`, form `frm_` (`schema/src/identifier.ts`): globally
  unique in practice, safe to pass through unchanged. Project IDs are
  `hash(git-remote:<host/path>)`, else the cached id, else the root commit,
  else `hash(directory:<path>)` (`core/src/project.ts:346-407`): the same
  repository on two computers has the same project ID, so project IDs must
  be rewritten.
- `/api/event`: `data: <json>\n\n` frames, first
  `{"type":"server.connected","data":{"stream":<uuid>}}`, `: heartbeat`
  every 15 s, gzip only when asked (`handlers/event.ts`, `process.ts:86-111`).
  Every event may carry `location: {directory, workspaceID?}`; Desktop
  rejects other keys in it (`sse/framing/fields.rs:163-209`).
- Sessions list orders by `time.updated desc, id desc`
  (`core/src/session/search.ts:188`); Desktop loads
  `/api/session?parentID=null&archived=false&order=desc&limit=500`
  (`client/worker.rs:35`), children with `parentID=<id>` paging by `cursor`.

## Virtual namespace

- Each client gets a unique segment from its name (`[A-Za-z0-9._-]`, others
  replaced by `-`; ties broken by client id order with `-2`, `-3`), stored on
  the client row so it stays stable.
- Real → virtual, with forward slashes only: POSIX `/home/u/x` →
  `/<seg>/home/u/x`; Windows `C:\Users\u\x` → `/<seg>/C:/Users/u/x`; UNC
  `\\srv\sh\x` → `/<seg>/UNC/srv/sh/x`. A computer is Windows when its
  enrolled location starts with a drive letter or `\\`. Virtual → real
  reverses it exactly (backslashes back on Windows), because OpenCode keys
  locations by the path string. Desktop treats the virtual path as a POSIX
  path, so `basename`, `parent`, `join` and `file://` URIs keep working
  (`opencode-kit/src/path.rs`).
- `/` and `/<seg>` are virtual folders: `fs/list` of `/` lists computers,
  `/<seg>` lists the home folder's drive roots (Windows) or `/` (POSIX).
- Project IDs: `<seg>~<id>`. Project `name`: `<seg>-<name or basename>`;
  a rename strips the prefix before forwarding.
- Rewritten keys (responses and events): `directory`, `canonical`, `cwd`,
  `worktree`, `root`, `from`, `sandboxes[]`, `location.directory`,
  `paths.tmp`; `projectID`, `project.id`, Project `id`, `previous`,
  `adopted[]`. Only absolute strings are rewritten; relative `path` values
  and message text are left alone. Requests get the inverse on the same
  keys, the directory header and query, and `path` of `fs/write`.

## Routing

A request goes to one client, chosen in order by:
1. a virtual directory (query, header, body `location.directory`);
2. a session ID in the path (`/api/session/{id}/…`, `…/session/{id}/…`),
   or a `sessionID`/`parentID` in query or body;
3. a pty ID; 4. a `<seg>~` project ID;
5. otherwise the primary computer (first online by name; configurable later).
Session and pty owners are learned from lists, creations and events; a miss
asks every online client in parallel (`GET /api/session/{id}`).

Merged (fan-out) routes: `GET /api/session` without a directory or
`parentID`, `GET /api/session/active`, `GET /api/project`, `GET /api/event`,
`GET /api/location` without a directory (primary), `GET /api/info` (local),
`fs/list` of virtual folders. The merged session list sorts by
`time.updated desc, id desc` and returns an opaque cursor holding, per
client, its upstream cursor and how many of that page were already used.

Blocked (manager and, independently, plugin): `/api/pair`, `/auth/*`,
`/api/debug/*`, `/api/rpc/osbplugin*`, `/api/experimental/machine/*`. Other
routes are allowed: a paired device has full control, as with OpenCode's own
pairing. Voice, browser tunnel and PTY sockets come in pass 2.

Cross-site browser requests are rejected like OpenCode does
(`server/src/request-site.ts`): `Sec-Fetch-Site` `cross-site`/`same-site` on
`/api/*` with a navigation, or with an Origin outside OpenCode's CORS list,
gets 403 `{"_tag":"ForbiddenError"}`. Native apps send no Sec-Fetch headers.

## App credentials

- Table `app_devices(id, name, kind 'password'|'paired', token_hash,
  created_at, last_used_at)`. Passwords are `osbapp_` + 32 random bytes
  base64url, shown once; pairing tokens are the same shape. SHA-256 at rest.
- `POST /api/apps/pair` (admin) → `{code, expires_in: 300, link, qr}` where
  `qr` is `{"code","urls":[public_url]}`. Codes: 16 random bytes base64url,
  single use, at most 8 pending, stored hashed in memory.
- `GET /auth/connect/{code}`: same behaviour as OpenCode (HTML redirect to
  `/#pair=` is replaced by a small page telling the user to use the app).
- Basic `opencode:<password>` (or `auth_token`) authenticates `/api/*`
  OpenCode routes; OSB's own routes keep Bearer admin tokens. Failed
  attempts are rate-limited globally (and per `CF-Connecting-IP` when
  `OSB_TRUST_CF=1`).
- Revoking a device closes its event streams and sockets at once.

## Transport to computers: plugin tunnel (protocol v1)

The control socket's `api.request` caps bodies at 1.5 MiB and cannot stream,
so the plugin carries HTTP and WebSocket traffic for the unified API over a
multiplexed tunnel.

Opening. Plugins that support it send `x-osb-tunnel: 1` on `/ws/client`.
The manager sends `{"type":"tunnel.open","ticket":"<64 hex>"}` on the control
socket; the plugin dials `GET {host}/ws/client/tunnel` with
`Authorization: Bearer <client token>`, `x-osb-ticket: <ticket>` and
`x-osb-plugin`. One tunnel per control connection: a newer `tunnel.open`
replaces the old tunnel, and closing the control socket closes the tunnel.
The manager closes an unused tunnel after 10 minutes.

Frames are binary WebSocket messages, at most 1 MiB + 5 bytes:
`stream: u32 big-endian | kind: u8 | payload`. The manager allocates stream
IDs, starting at 1, never reused on one tunnel. Text messages are ignored.

| Kind | Name       | Direction | Payload                                                     |
| ---- | ---------- | --------- | ----------------------------------------------------------- |
| 1    | REQUEST    | m → p     | JSON `{method, path, headers: [[name, value]], body, upgrade}` |
| 2    | RESPONSE   | p → m     | JSON `{status, headers: [[name, value]]}`                   |
| 3    | DATA       | both      | body bytes, at most 64 KiB                                  |
| 4    | END        | both      | none: this side's body is complete                          |
| 5    | RESET      | both      | UTF-8 reason, at most 200 bytes; the stream is gone         |
| 6    | CREDIT     | both      | u32 big-endian byte count the receiver consumed            |
| 7    | WS_TEXT    | both      | one text message                                            |
| 8    | WS_BINARY  | both      | one binary message                                          |
| 9    | WS_CLOSE   | both      | u16 big-endian code, then UTF-8 reason                      |

- REQUEST: `path` is path plus query, starting with `/api/`. `body: false`
  means the request has no body; otherwise DATA frames then END follow.
  `upgrade: true` asks for a WebSocket instead (no body).
- RESPONSE: sent once. For an upgrade, `101` means connected; any other status
  is the HTTP error, followed by DATA/END. After a 101 only WS_* frames,
  CREDIT and RESET flow.
- Flow control: each direction of each stream may have 256 KiB of DATA,
  WS_TEXT and WS_BINARY payload not yet credited. The receiver sends CREDIT
  once it has passed bytes on (to the HTTP client, the local request, or the
  local socket). Exceeding the window resets the stream (`flow_control`).
- A stream ends after both sides sent END (or RESPONSE + END for responses),
  after WS_CLOSE from both sides, or after a RESET from either side. Closing
  the tunnel resets every stream.

The plugin enforces, regardless of what the manager asks:
- Methods GET, HEAD, POST, PUT, PATCH, DELETE; `path` starting with `/api/`,
  no `\`, no `.` or `..` segments, no control characters, no segment that
  decodes to contain `/`, `\`, `?` or `#`.
- The blocked routes above, matched case-insensitively on the decoded path.
- Request headers passed on: `accept`, `content-type`, `x-opencode-directory`,
  `x-opencode-capabilities`, `x-opencode-ticket`, `last-event-id`,
  `if-none-match`, `if-match`, `if-modified-since`, `range`,
  `sec-websocket-protocol`. The plugin sets `Authorization` (the local
  password) and `accept-encoding: identity` itself.
- Response headers passed back: `content-type`, `content-length`, `etag`,
  `last-modified`, `cache-control`, `content-disposition`, `content-range`,
  `accept-ranges`, and `x-opencode-*`. A local 401 becomes 502.
- At most 64 open streams (`busy` reset beyond that) and 64 MiB per request
  body.

## Passes

1. Sketch: credentials + pairing UI; tunnel; routing + rewriting; merged
   session/project/active/event; Desktop connects, lists sessions of two
   computers, opens one, sends a prompt and sees it stream.
2. Structure: PTY and persistent PTY WebSockets, uploads, fs browse of
   virtual folders, permissions/forms, cursors, voice, error mapping.
3. Detail: offline computers mid-stream, reconnect resync, caching,
   rate limits, mobile app check, performance.
