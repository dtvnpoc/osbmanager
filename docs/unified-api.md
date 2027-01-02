# Unified OpenCode API (design, pass 1)

Goal: `https://<manager>/` answers like one OpenCode 2.6.7 server whose
folders and sessions are those of every connected computer. The official apps
(Desktop, iOS, Android) connect to it with a device password or a pairing
code. Status: pass 1 implemented (`src/apps.rs`, `src/tunnel.rs`,
`src/unified/`, plugin `src/tunnel.ts`); terminal and client-MCP WebSockets
go through the tunnel too (plugin 0.2.113+, "WebSockets" below).

Implementation notes (pass 1):
- Unknown paths under OSB's own `/api` namespaces (`apps`, `clients`, `sync`,
  …) stay OSB's plain 404; every other `/api/*` path is the unified API.
- Routing order: a session or terminal ID in the path, then a directory
  (query, header, or JSON body `location.directory`/`directory`), then a
  `sessionID`/`parentID` (query or body), then a `<seg>~` project ID (path,
  query `project`/`projectID`, or body `projectID`), then the primary
  computer. A body path on another computer than the chosen one is 400.
- `GET /api/session?parentID=null…` is the merged list; a real `parentID`,
  `directory` or `project` filter goes to one computer, whose cursors are
  wrapped as `{"v":1,"one":<client>,"c":<upstream cursor>}` so the next page
  (sent with only `cursor`) reaches it again.
- Segments are kept in `unified_names`; two computers with the same name get
  `Name` and `Name-2` in client-id order.
- Live acceptance: `%TEMP%/opencode/unified-live/run.mjs` (two isolated
  OpenCode 2.6.7 servers with the plugin, a fake model, and a client that
  talks like opencode-kit).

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

## Rewriting rules (pass 1)

Response direction (one computer's real values → virtual), applied to JSON
bodies and to each `data:` frame of event streams:
- Keys `directory`, `canonical`, `cwd`, `worktree`, `root`, `from`, `path`,
  `file` holding an absolute path for that computer's platform, and every
  string in `sandboxes`: real → virtual.
- `uri` strings `file://…` whose decoded path is absolute: the path part
  real → virtual, percent-encoded per segment again.
- `projectID`, and `previous`/`adopted[]` next to a `projectID`: `<seg>~<id>`.
- Objects with `id` and `canonical` (Project, `location.project`,
  `project.updated` data): `id` → `<seg>~<id>`; when the object also has
  `time` (a full Project), `name` → `<seg>-<name or basename(canonical)>`.
- Strings elsewhere (titles, message text, tool output) are never touched.

Request direction (virtual → real) uses the same keys on JSON bodies, plus the
`location[directory]`, `directory`, `projectID` and `path` query parameters,
the `x-opencode-directory` header, and `{projectID}` path segments. A project
`name` in `PATCH /api/project/{id}` loses its `<seg>-` prefix. Every virtual
path in one request must name the target computer; otherwise 400
`InvalidRequestError` ("Path is on another computer"). `auth_token` is
removed from the forwarded query.

Uploads: `/api/info` reports `paths.tmp` as `/.osb-tmp`. A `path` under
`/.osb-tmp/` in `POST /api/experimental/fs/write` becomes the target
computer's own temp folder, read from its `/api/info` and cached.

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

Details:
- Computers taking part: clients that are online and whose plugin supports
  the tunnel. Others are left out of merged answers silently and answer 503
  `ServiceUnavailableError` ("<seg> is offline") when addressed directly.
- Primary computer: the first such computer by segment name.
- Merged session list: every computer gets the same query (without
  `cursor`) and the request's `limit` (default 100). The cursor is
  base64url JSON `{"v":1,"c":{<client id>:{"cursor":<upstream cursor or
  null>,"skip":<items of that page already returned>,"done":<bool>}}}`;
  `cursor.next` is null once every computer is done, `cursor.previous` is
  always null. `order=asc` sorts the other way.
- `/api/session/active`: union of every computer's `data`.
- `/api/project`: concatenation, rewritten.
- `/api/event`: our own first frame
  `{"id":"evt_…","type":"server.connected","data":{"stream":<uuid>}}`; the
  computers' `server.connected` frames are dropped; heartbeat every 15 s;
  computers online at the start join within 5 s. Owners of sessions and
  terminals are learned from events. The stream ends when the device is
  revoked, and also when a computer drops out (its stream was connected and
  ended) or joins later (comes back or is new): apps reconnect as they do
  after any lost stream and, on the new `server.connected`, load sessions,
  active state and projects again, so nothing from the gap stays stale.
- A computer going away mid-request: answers still waiting get 503
  `ServiceUnavailableError` at once (also held ones such as the browser
  attach); a response or event stream in progress is cut off; WebSockets
  close with 1011. While it is away, its sessions answer 503 (`<seg> is
  offline`) instead of "not found", as does an id that no online computer
  has while some computer is offline; merged lists show the others.
- `/api/info` (local): `{version:"2.6.7", pid:0, hostname:"OSB Manager",
  urls:[public_url], paths:{tmp:"/.osb-tmp"}, capabilities:{persistentPty}}`;
  `persistentPty` is true when every computer taking part reports it (read
  once from each computer's `/api/info` and cached).
- `fs/list` with directory `/`: one directory entry per computer segment.
- Responses: JSON is buffered (at most 64 MiB) and rewritten; event streams
  are rewritten frame by frame; everything else streams through unchanged.
  Status and the headers `content-type`, `etag`, `cache-control`,
  `content-disposition` pass back; `content-length` only when unchanged.
- `POST /api/location/reload` unloads the location and with it the OSB
  plugin carrying the request, so the computer resets the stream instead of
  answering. The manager then waits (up to 20 s) until `GET /api/location`
  answers again and replies `204`, as OpenCode does. Plugin 0.2.116+ loads
  the location again by itself after the reload, so the computer comes back
  within about 3 s.

Blocked (manager and, independently, plugin): `/api/pair`, `/auth/*`,
`/api/debug/*`, `/api/rpc/osbplugin*`, `/api/experimental/machine/*`. Other
routes are allowed: a paired device has full control, as with OpenCode's own
pairing.

### WebSockets (plugin 0.2.113+)

Apps open these sockets on the manager exactly as on OpenCode; each one is
carried to its computer as one tunnel stream (`upgrade: true`):

| Socket | Ticket from | Computer chosen by |
| --- | --- | --- |
| `GET /api/pty/{id}/connect` | `POST /api/pty/{id}/connect-token` | the terminal's owner |
| `GET /api/experimental/persistent-pty/{id}/connect` | `POST …/persistent-pty/{id}/connect-token` | the terminal's owner |
| `GET /api/experimental/client-mcp?name=` | `POST /api/experimental/client-mcp/token?name=` | the directory |
| `GET /api/experimental/browser/tunnel` (plugin 0.2.114+) | `POST /api/rpc/experimental.browser/tunnel.ticket` | the computer that issued the ticket |

- Credentials: Basic `opencode:<token>` (native apps), or only `?ticket=`
  (browsers cannot set headers on a socket). The manager remembers each
  ticket a computer issued through it: which computer, which target
  (`pty:<id>`, `persistent-pty:<id>`, `mcp:<name>`) and which device. A
  ticket opens only that target, only once, within OpenCode's 60 s, and not
  after its device was revoked; anything else gets the usual 401. The
  computer then checks and consumes the same ticket itself.
- The computer answers first: a refusal (403 for a used ticket, 404 for a
  gone terminal) reaches the app as that HTTP answer; `101` upgrades the
  app's socket, with the subprotocol the computer chose.
- Messages pass unchanged (no path rewriting inside terminal output or MCP
  JSON-RPC), at most 1 MiB each, with per-stream flow control both ways.
  Close codes pass through (reserved ones become 1000); the computer going
  away closes the app's socket with 1011; revoking the device closes it with
  4401.
- Other upgrade requests (`/api/event`, the machine link) get 404.

#### Desktop's live browser

Desktop attaches its browser with plugin RPCs on
`/api/rpc/experimental.browser/*`, which go to the directory's computer
like any request, with three differences:

- `attach` is held open for as long as the browser is attached, so the
  manager waits for its answer without the usual 60 s limit. Revoking the
  device ends it (401) along with every other request still waiting.
- Request bodies are passed unchanged when they hold paths that are not the
  manager's (page addresses, tab files); the computer checks them itself.
- The `tunnel.ticket` answer passes unchanged (its `path` is the tunnel
  route). Its ticket travels only in `x-opencode-browser-ticket` (with
  `x-opencode-browser-session`, `-connection` and `-protocol`), never in the
  URL, and works only on the computer that issued it. The computer's egress
  policy still decides which hosts and ports the browser may reach.

Voice (`/api/experimental/voice/*`) is plain HTTP and needs nothing special.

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
  `upgrade: true` asks for a WebSocket instead (a GET without a body; the
  plugin opens a local socket with the local password and the offered
  `sec-websocket-protocol`). Plugins before 0.2.113 reset it `unsupported`.
- RESPONSE: sent once. For an upgrade, `101` means connected (headers carry
  the chosen `sec-websocket-protocol`); any other status is the HTTP error,
  followed by DATA/END. After a 101 only WS_* frames, CREDIT and RESET flow.
- Flow control: each direction of each stream may have 256 KiB of DATA
  payload not yet credited, or more when both ends say so: the plugin
  (0.2.131+) dials with `x-osb-tunnel-window: <bytes>` and the manager puts
  `window` in `tunnel.open`; the smaller of the two (2 MiB now) applies.
  Socket messages always use 256 KiB. The receiver sends CREDIT once it has passed
  bytes on (to the HTTP client, the local request, or the local socket).
  Exceeding the window resets the stream (`flow_control`). Socket messages
  can be larger than the window (up to 1 MiB), so a sender may start a
  WS_TEXT/WS_BINARY message whenever less than 256 KiB is outstanding; a
  message started at or past that resets the stream. An empty WS_CLOSE means
  no status code (1005).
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
3. Detail: offline computers mid-stream and reconnect resync (done),
   caching, rate limits, mobile app check, performance.
