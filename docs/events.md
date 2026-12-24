# Live events (osbplugin 0.2.8+)

Two sockets per enrolled OpenCode client:

1. **Control** `/ws/client` (always on): enrollment, sync, RPC, heartbeats,
   plus a low-rate **status feed**.
2. **Session events** `/ws/client/events` (on demand): opened only while a
   browser watches at least one session on that client, plus a short idle grace period.

The browser gets everything through one admin socket, `/ws/ui`.

## Status feed (control socket, plugin → manager)

The plugin subscribes to its local `GET /api/event'types=...` for:
`session.status`, `session.idle`, `session.execution.started|succeeded|failed|interrupted`,
`session.created`, `session.renamed`, `session.deleted`, `permission.asked`,
`permission.replied`, `form.created`, `form.replied`, `form.cancelled`,
`session.inbox.enqueued|delivered|cancelled`.

It coalesces per session (latest state, flush at most every 250 ms) and sends:

```json
{ "type": "status", "sessions": [
  { "id": "ses_…", "directory": "/abs", "title": "…", "state": "busy|idle|failed|interrupted",
    "pending": { "permissions": 1, "forms": 0, "inbox": 2 }, "updated": 1798043280434 } ],
  "removed": ["ses_…"] }
```

On (re)connect it sends a full snapshot (`"full": true`) built from
`/api/session/active`, pending permissions and forms.

The manager keeps the latest map per client in memory, pushes changes to
`/ws/ui` subscribers and fires webhooks on transitions.

## Watching (control socket, manager → plugin)

```json
{ "type": "watch", "sessions": ["ses_…"], "ticket": "<base64url 32 bytes>" }
{ "type": "watch", "sessions": ["ses_'"] }
{ "type": "watch", "sessions": [] }
```

`sessions` is the full current set (max 20). An empty set means close the
events socket, sent 30 s after the last viewer leaves. A ticket is sent only
when opening a new events connection. After either client socket reconnects, the
manager restores existing watches without another browser action.

## Session events socket (plugin → manager)

`GET /ws/client/events` with `Authorization: Bearer <enrollment token>` and
`x-osb-ticket: <ticket>`. Tickets are single use, bound to the client id, valid
for 60 s. One events socket per client; a new one replaces the old one.
Compression is negotiated the same way as the control socket, with its own
stream.

The plugin subscribes to selected execution, transcript, permission, form, inbox,
filesystem, VCS and MCP events. It forwards events for watched sessions, or for
the watched directories when an event has no session. Frames are batched up to
256 KiB with a 75 ms flush interval:

```json
{ "type": "events", "events": [ { "id": "evt_…", "type": "session.text.delta",
  "created": 1798043280434, "seq": 12, "data": { … } } ] }
```

`seq` is a per-socket counter starting at 1. The plugin sends `{ "type": "gap" }`
when the local stream opens or reopens, or after it drops events under backpressure.

## Browser socket `/ws/ui`

Auth: the first text frame must be `{ "type": "auth", "token": "<admin token>" }`
within 5 s; otherwise the manager closes with 4401. Never put the token in the URL.

Browser → manager:

```json
{ "type": "watch", "client": "<client id>", "sessions": ["ses_…"] }
```

The full set per client (max 20 per browser socket).

Manager → browser:

```json
{ "type": "status", "client": "<id>", "sessions": [ … ], "removed": [], "full": true }
{ "type": "clients" }                       // client list changed, refetch /api/clients
{ "type": "events", "client": "<id>", "events": [ … ] }
{ "type": "gap", "client": "<id>", "session": "ses_…" }  // refetch messages once
```

On `gap`, on socket reopen, or when a watched session first appears, the UI
refetches `sessions.messages` and then applies deltas. If the browser falls
too far behind, its socket closes with 1013 and reconnects to get fresh snapshots.
Polling is a fallback when live updates are unavailable or the plugin is older.

## Webhooks

Admin API (`/api/webhooks`, admin auth): list, create, update, delete, test.

```json
{ "id": "…", "url": "https://…", "events": ["session.idle","session.failed","permission.asked","form.created"],
  "clients": [], "enabled": true, "secret": "write-only" }
```

Delivered from the status feed transitions:
`session.busy`, `session.idle`, `session.failed`, `session.interrupted`,
`permission.asked`, `form.created`.

```json
{ "event": "session.idle", "client": { "id": "…", "name": "TheDT" },
  "session": { "id": "ses_…", "title": "…", "directory": "/abs" }, "time": 1798043280434 }
```

Header `X-OSB-Signature: sha256=<hex HMAC-SHA256(secret, body)>`, plus
`X-OSB-Event` and `X-OSB-Delivery`. The delivery ID is the same for all three attempts. Requests time out after
10 s (DNS lookup has its own 5 s limit), with retries after 1 s and 5 s.
Delivery is best-effort; updates are dropped if all delivery slots are busy.
Only `https` URLs unless `OSB_WEBHOOK_ALLOW_HTTP=1`; resolved addresses in private,
loopback, link-local and metadata ranges are refused unless
`OSB_WEBHOOK_ALLOW_PRIVATE=1`. No redirects.

## Parity RPCs (control socket)

All relative paths are resolved against the session's folder; `..`, absolute paths
and symlinks leaving the folder are refused.

| Method | Params | Result |
| --- | --- | --- |
| `sessions.diff` | `{ sessionID, from', to' }` | `[{ file, status, additions, deletions, patch, more' }]` (up to 200 files; encoded patch limit 256 KiB each, 1.5 MiB aggregate response) |
| `vcs.status` | `{ sessionID }` | `[{ file, status, additions, deletions }]` |
| `vcs.diff` | `{ sessionID, mode': "working"/"branch" }` | same shape as `sessions.diff` |
| `fs.list` | `{ sessionID, path' }` | `[{ name, path, type }]` (≤ 500) |
| `fs.read` | `{ sessionID, path }` | `{ path, text', binary, size, truncated' }` text ≤ 512 KiB |
| `sessions.revert.stage` | `{ sessionID, messageID }` | `{}` |
| `sessions.revert.commit` / `sessions.revert.clear` | `{ sessionID }` | `{}` |
| `sessions.fork` | `{ sessionID, messageID' }` | session summary |
| `sessions.shell` | `{ sessionID, command }` | `{}` (output arrives as events/messages) |
| `sessions.prompt` | adds `attachments: [{ name, mime, data }]` (base64, ≤ 5 MiB total) | `{ id }` |

## Interactive terminals

The terminal button in chat opens a terminal in that project on the selected client (plugin 0.2.101 or later). Closing the panel detaches the browser without stopping the process. Use the stop/remove control to terminate it. A dropped connection resumes the same terminal using OpenCode's output cursor; keystrokes are never retried across connections.

The browser authenticates `/ws/ui/pty` in its first frame. The manager creates a short-lived, single-use attachment ticket bound to the authenticated client's current control connection. The client connects outbound to `/ws/client/pty` using its enrollment bearer and that ticket. The plugin attaches to OpenCode's local PTY and uses the local API for resize; neither the upstream service password nor the terminal input is persisted by the relay. The usual `/ws/ui` and client events protocol are unchanged. Reverse proxies must allow WebSocket upgrades on both PTY routes.

## OpenCode 2.6.7 live endpoint coverage

| OpenCode operation | OSB Manager |
| --- | --- |
| `GET /api/event` | **OpenCode API > Live events** opens the selected client's unfiltered, all-location feed (plugin 0.2.104+). Chat still uses its separate filtered feed. |
| `GET /api/experimental/session/{sessionID}/log` | **Session menu > Session log** (plugin 0.2.102+). Reads available durable history then follows new events. Reconnect uses `after` (exclusive). |
| `GET /api/pty/{ptyID}/connect` | Interactive terminal in chat (plugin 0.2.101+). |
| `GET /api/experimental/persistent-pty/{ptyID}/connect` | **Terminal > Persistent** in a chat session (plugin 0.2.103+). Requires the upstream persistent terminal service. |
| `GET /api/experimental/browser/tunnel` | Native attachment transport (plugin 0.2.105+) and **Session menu > Browser preview** for local HTTP response text (plugin 0.2.106+). |

The log uses `/ws/ui/session-log` and `/ws/client/session-log` with the same authentication and one-use ticket binding as PTY. The browser holds at most 200 displayed events. The request is read-only and always targets the enrolled client's own OpenCode service; no arbitrary URL is accepted. `POST /api/experimental/mcp/{server}/connect` is a normal HTTP action, not a live endpoint.

OpenCode retains the event rows only when its host enables `events: { persist: true }`. The standard OpenCode 2.6.7 `serve` process tested without persistence emits the sync marker but does not return event rows. OSB Manager does not enable persistence or synthesize missing history.

Persistent terminals are scoped to one chat session and use `/ws/ui/persistent-pty` and `/ws/client/persistent-pty`. Reconnect uses OpenCode's byte offset. If another attachment already controls the terminal, OSB observes it without taking over. The dedicated terminal service retains the process when the browser closes its panel.

The raw feed is opt-in, read-only, and volatile: it does not replay events missed while disconnected. The browser retains up to 200 frames in memory while the inspector is open. Events above the relay size limit are marked omitted. Authentication is bound to the selected client, its active control generation, and a single-use ticket for `/ws/client/raw-events`.

### Experimental desktop browser attachment

OpenCode 2.6.7's native browser attachment uses the authenticated `experimental.browser` plugin RPC, not the session log or terminal channel. With `experimental.browser_stream_tunnel` enabled on the isolated host, the v4 attach call creates a live attachment and a temporary browser permission grant. The attachment can then request a protocol-v1 ticket for the binary WebSocket. OpenCode binds that ticket to the attachment generation, session, connection, and location, and consumes it on a successful upgrade. The native desktop client uses the upstream stream multiplexer; the server enforces its egress policy. Closing the attachment revokes its grant and unused tickets.

The OSB transport starts **after** the native attachment has obtained its OpenCode ticket. Connect to `/ws/ui/browser-tunnel` and send the initial JSON frame:

```json
{"type":"open","token":"OSB admin token","clientID":"enrolled client","sessionID":"ses_...","connectionID":"native attachment ID","directory":"absolute location","upstreamTicket":"OpenCode ticket","protocol":1}
```

The manager authorizes the caller and issues a separate one-use ticket for the enrolled plugin's `/ws/client/browser-tunnel` connection. The plugin passes the native ticket in OpenCode's required header, only to the fixed local OpenCode tunnel endpoint. It does not mint attachment tickets or change egress policy. The caller waits for `{"type":"ready"}` before sending upstream mux frames. All subsequent application frames are binary and forwarded with bounded buffering. The two sockets are coupled for disconnect cleanup; a new attachment requires a new upstream ticket, not automatic replay. Keep both tokens out of URLs and logs.

An isolated OpenCode 2.6.7 integration test verified the upstream mux through OSB, including rejection of incorrect session, connection, location or protocol, ticket reuse, and access or grant requests for the OpenCode server's own port. A permitted local fixture returned `200`, and disconnect revoked the native permission grant and unused ticket. This does not verify the Desktop UI itself. The API console remains HTTP-only and does not create native browser attachments.


### Chat browser preview

With OpenCode's `experimental.browser_stream_tunnel` enabled, open **Session menu > Browser preview** and explicitly attach. The enrolled plugin resolves the session location and uses OpenCode's v4 attach RPC and upstream client mux. OpenCode keeps its permission and egress checks; OSB does not request additional network grants. The panel accepts HTTP GET previews for `localhost` and `127.0.0.1` only. It does not follow redirects, forward browser cookies, run page scripts, or handle OpenCode browser tool commands. The response is bounded and shown as text. Closing the panel or losing the relay connection closes the upstream attachment. A new attach requires a fresh native ticket. This is not an embedded interactive browser.
