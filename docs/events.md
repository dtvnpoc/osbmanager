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
  { "id": "ses_…", "directory": "/abs", "title": "…", "parent": "ses_… (subagents only)", "state": "busy|idle|failed|interrupted",
    "pending": { "permissions": 1, "forms": 0, "inbox": 2 },
    "asked": { "permissions": 3, "forms": 1 }, "updated": 1798043280434 } ],
  "removed": ["ses_…"] }
```

On (re)connect it sends a full snapshot (`"full": true`) built from
`/api/session/active`, pending permissions and forms.
`asked` (plugin 0.2.121+) counts requests ever asked in the session since the plugin
connected, so the manager sees a new request even when an answer and a new ask land in
the same update.

The manager keeps the latest map per client in memory, pushes changes to
`/ws/ui` subscribers and fires webhooks on transitions.

Plugin 0.2.109+ also sends `{ "type": "catalog" }`, at most every 1.5 s, after
OpenCode reports `plugin.updated`, `provider.updated`, `model.updated`,
`models-dev.refreshed`, `agent.updated`, `command.updated`, `skill.updated`,
`integration.updated`, `credential.updated`, `credential.switched`,
`mcp.status.changed` or `config.updated`, and once each time its event stream
opens. OpenCode rejects the whole subscription if one type is unknown. OpenCode installs npm plugins and loads their providers and MCP servers
after startup, so a catalog read on connect can be incomplete. The manager
forwards a bare `catalog` frame to browsers.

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
{ "type": "catalog", "client": "<id>" }     // agents, models, plugins or MCP changed, refetch catalog.get
{ "type": "events", "client": "<id>", "events": [ … ] }
{ "type": "gap", "client": "<id>", "session": "ses_…" }  // refetch messages once
```

### Client RPCs on the socket

`ready` carries `"rpc": true` when the manager runs client RPCs on this socket.
The UI then sends every call there instead of one `POST /api/clients/{id}/rpc`
each, and falls back to HTTP while the socket is down:

```json
{ "type": "rpc", "id": "17", "client": "<client id>", "method": "sessions.list", "params": {} }
{ "type": "rpc", "id": "17", "result": … }                        // manager → browser
{ "type": "rpc", "id": "17", "status": 404, "error": "Not found" } // or a failure
```

Same rules as the HTTP route: the admin token is checked again for each call,
the same method/params allowlist and bridge timeouts apply, and frames can be
up to 2 MiB (attachments). At most 32 calls run at once per socket; more are
answered with status 429. Answers can arrive in any order; match them by `id`.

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
`permission.asked`, `form.created`, plus two tree events (plugin 0.2.122+, which reports
each subagent's `parent`): `session.done` when a session and every subagent under it are
idle with nothing pending (sent for the top session), and `subagents.done` when every
subagent under a session is. Each fires once until something in the tree runs again.
Discord rules use the same events (docs/discord.md).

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

With OpenCode's `experimental.browser_stream_tunnel` enabled, open **Session menu > Browser preview** and explicitly attach. The enrolled plugin resolves the session location and uses OpenCode's v4 attach RPC and upstream client mux. OpenCode keeps its permission and egress checks; OSB does not request additional network grants. The panel accepts HTTP GET previews for `localhost` and `127.0.0.1` only. It does not follow redirects, forward browser cookies, run page scripts, or submit forms. With a tab-capable plugin, users can open up to six preview tabs, select and close them, enter a new address, and follow same-origin links as buttons. The plugin parses bounded HTML without loading subresources and returns only text and link metadata. Older plugins keep the single text preview.

OpenCode authorizes `browser.tabs.list` before the plugin returns the attachment's tab inventory. It also authorizes `browser.frames`, which accepts an explicit tab ID and returns only that tab's metadata and its top-level preview document. OSB publishes tab metadata and document generations to the native attachment state so OpenCode can validate the target. No embedded frame is loaded, and `browser.frames` returns no page text, links, or file bytes. With the same native tab and permission checks, `browser.dialog` with `action: 'get'` returns the requested tab and `dialog: null`: inert previews do not run scripts. `accept` and `dismiss` are unsupported. The same checks apply to `browser.files.list`, which returns only the requested tab and `files: []`: previews do not retain downloads or captures. The read-only `browser.console` command returns the requested tab with `messages: []`, `truncated: false`, and `dropped: 0`: there is no page script execution or console capture. `browser.network.list` returns the one request that loaded the tab's current saved page: a completed `GET` with `resourceType: 'document'`, its status code (an HTTP 4xx or 5xx is still completed), timestamp, duration, and a `req_` ID. `urlContains`, `resourceType`, and `limit` filter it. Earlier history pages keep their own request, so back/forward restores it. `browser.network.get` returns that request's headers and, only when `includeResponseBody` or `includeBody` is set, the raw response text saved by the preview (at most 8,192 characters, then `maxBodyChars`, which is capped at 20,000). `includeBody` also reports an empty request body, since previews only send `GET`. Values of `Set-Cookie`, `Cookie`, `Authorization`, and `Proxy-Authorization` are replaced with `[redacted]`. Headers are capped at 100 entries, with names cut to 256 characters and values to 4,096; `headersTruncated` reports any cut. Redirects and non-text responses keep headers but report the body as `unavailable` (`notCaptured` or `binary`). Neither call re-fetches, and an ID from another tab or an earlier page fails.

When OpenCode authorizes `browser.tabs.open`, OSB uses the existing tunnel to fetch one credential-free HTTP URL on `localhost` or `127.0.0.1`. It opens a tab only in the already attached preview, subject to the shared six-tab limit. The tab is selected unless `focus: false` is supplied. Blank tabs are not supported. Workspace files are covered below.

When OpenCode authorizes `browser.tabs.focus`, OSB selects the requested existing tab in that attachment and returns its metadata. This uses the same selector as the preview UI; it does not open a panel, fetch a page, or change the document generation.

When OpenCode authorizes `browser.tabs.close`, OSB closes only the requested tab and returns the remaining attachment inventory. It aborts a pending fetch for the closed tab without interrupting an unrelated tab's fetch. Closing the last tab clears the preview without detaching.

When OpenCode authorizes `browser.reload`, OSB refetches only the requested tab's stored loopback URL. `browser.navigate` accepts a credential-free HTTP URL on `localhost` or `127.0.0.1` for an existing tab, not a workspace path. Both commands use the existing OpenCode egress-controlled tunnel; on success, only the target preview and its document generation change, without changing the selected tab. Preview responses are not cached, and redirects are not followed.

When OpenCode authorizes `browser.stop`, OSB cancels any pending preview fetch for the named tab and returns that tab's last completed state. It does not close a tab, advance its document generation, or interrupt a sibling tab's fetch. Stopping an idle tab is a no-op. A pending open has no tab ID yet and cannot be targeted by `stop`.

When OpenCode authorizes `browser.back` or `browser.forward`, OSB restores the named tab's adjacent completed preview without a network request or a focus change. Each tab retains its current page and up to eight other completed pages in memory. A restore advances the document generation; at either end of the history, traversal is a no-op. Successful new navigation discards forward entries. Reload replaces the current page without changing either side of the history.

When OpenCode authorizes `browser.snapshot`, OSB returns only the named tab's saved main-document text and its tab metadata, without another request or a focus change. The result is untrusted page text, not an accessibility tree: it has no layout boxes or embedded-frame content. OSB honors `maxChars` and `maxLines` within its existing preview limit and reports `truncated` when the saved source or requested output was clipped. With `interactive: true`, the snapshot lists the saved page's links and form controls instead, in document order, one per line. A link (same-origin and outside forms, at most eight, as shown in the preview) reads `- link "<label>" [ref=eN] (<url>)`. A control reads `- <role> "<label>" [ref=eN]`, followed by flags such as `[checked]`, `[disabled]`, `[readonly]`, and `[focused]`. A text field adds its current value; a password shows only its length. A dropdown adds one indented `- option "<label>" (value="<value>")` line per option, marking `[selected]` and `[disabled]` ones. Buttons note `(submits form)` or `(resets form)`. Labels come from `aria-labelledby`, `aria-label`, a button's own text, a `<label for>`, a wrapping `<label>`, `placeholder`, `title`, or `name`, in that order. Hidden inputs, `file`/`range`/`color` inputs, and controls inside `hidden` or `aria-hidden` subtrees are left out. A page lists at most 32 controls and 100 options per dropdown. With `interactive`, `browser.find` matches link and control labels. Ref-scoped, child-frame, depth-limited, and box snapshots are unsupported.

Refs belong to one tab. Every navigation, reload, or history change issues new numbers, so a ref from an earlier document fails with `stale_ref`, and a ref the tab never issued fails with `operation_failed`. `browser.click` on a link ref follows it in the same tab, like `navigate` to its saved URL: one `GET`, a new history entry, and no change to focus. Clicks need the left button, `count` 1 or 2, and no modifiers; others are unsupported. `browser.hover` checks the ref and returns the unchanged tab, because no script or style runs in the page.

Form controls keep their state in the preview only. The page is never re-fetched, no script runs, and a form is never submitted. Each edit returns the unchanged tab, with the same generation and no request:

- `browser.fill` replaces a text field's value. It honors `maxlength`, removes line breaks outside a `<textarea>`, and refuses read-only fields and non-numbers in a number field.
- `browser.select` chooses options by value, or by label when no value matches. A single-choice dropdown takes exactly one value. A missing or disabled option fails.
- `browser.check` sets a checkbox or radio button to the requested state. Checking a radio unchecks the others with the same name in its form; unchecking a checked radio fails.
- `browser.fill_form` applies its fields in order, all or nothing. A failure names the field's position and reports that no field changed.
- `browser.click` on a control focuses it. On a checkbox it toggles it, on a radio it checks it, and on a reset button it restores the form's initial values. A submit button fails with `unsupported`, because sending form data needs a real browser. A plain button does nothing more, because its script never runs.
- Using a field change on the wrong kind of control, such as `fill` on a checkbox or on a link ref, a disabled control, or an unknown ref fails with `operation_failed`.

Going back to a page restores its form as the agent left it; a reload or a new navigation starts from the saved HTML. On the focused tab, the chat panel lists the controls below the page text, read-only: their values (passwords as dots), checked state, and the focused control (`page.controls` and `page.focusedControl`).

`browser.scroll` moves a vertical position kept with the tab's current page, so back/forward restore it and a reload starts at the top. The position is clamped to an estimated height: saved text wrapped at 80 columns, plus one line per link and per form control, at 16 CSS pixels a line. Preview text wraps, so `deltaX` has nothing to move. The call returns the unchanged tab, with the same generation and focus and no request. When the scrolled tab is focused, the plugin sends a new `tabs` frame whose `page.scroll` is `{ y, max }`. The chat panel scrolls to the same fraction of its own height, because its layout differs from the estimate.

`browser.press` handles only keys that work without page script:

- `Tab` and `Shift+Tab` move keyboard focus through links and enabled form controls, in order. Past either end, nothing has focus. An interactive snapshot marks the focused element with `[focused]`. On the focused tab, the chat panel outlines it, using `page.focusedLink` (an index into `links`) or `page.focusedControl` (an index into `controls`), each `-1` for none.
- `Enter` follows a focused link like a click, presses a focused button, and adds a line break in a focused `<textarea>`. In a focused form field it fails with `unsupported`, because a browser would submit the form. With nothing focused, it returns the unchanged tab.
- In a focused text field, single characters (including `Shift+<letter>`), `Space`, and `Backspace` type at the end of the value, with the same limits as `fill`. Arrow keys, `Home`, `End`, and `Delete` change nothing there, because the caret stays at the end.
- `Space` toggles a focused checkbox, checks a focused radio, and presses a focused button. `ArrowDown` and `ArrowUp` move a focused single-choice dropdown to the next enabled option.
- Otherwise `ArrowDown` and `ArrowUp` scroll by 40 px, `PageDown`, `PageUp`, and `Space` by 400 px, and `Home` and `End` jump to the top or bottom, as `browser.scroll` does.

Every document change clears focus. Other keys are unsupported, because no script runs to receive them; this includes shortcuts such as `Control+A`, `Escape`, and characters with nothing focused.

`browser.lighthouse` runs static checks modeled on Lighthouse audits against the HTML source the preview saved for the current page. That source is the same body `network.get` returns, up to 8,192 characters. The checks never fetch images or subresources and never run scripts. They report Lighthouse audit IDs:

- Accessibility: `document-title`, `html-has-lang`, `html-lang-valid`, `image-alt`, `link-name`, `button-name`, `label`, and `meta-viewport`.
- SEO: `document-title`, `meta-description`, `http-status-code`, `link-text`, `crawlable-anchors`, `is-crawlable` (robots meta or `X-Robots-Tag`), and `canonical`.
- Best practices: `doctype`, `charset` (meta or `Content-Type`), and `viewport`.

Each category's score is the share of its applicable audits that passed. It is `null` when none apply, such as `image-alt` on a page with no images. The category titles say "static HTML checks". Each failure has a bounded description with up to three examples. If the saved source was clipped, an extra `osb-partial-source` failure reports it. `files` is always empty: OSB writes no report file. Checks that need rendering, script, contrast, or a console are not included, and a non-HTML page is unsupported.

`browser.files.get` fails with `operation_failed` for any file ID, including the `id` alias, because previews keep no downloads or captures; `browser.files.list` reports none.

`browser.tabs.open({ path })` and `browser.navigate({ tabID, path })` show workspace files. OpenCode resolves the path, refuses files outside the workspace, missing files, and folders, checks read permission and the `preview` permission, and then sends the preview a workspace-relative path. The plugin reads the file from the session folder on the client and never uses the HTTP tunnel for it:

- An `.html` or `.htm` file opens in a tab at `workspace://<session>/<path>`, the address OpenCode uses for a remote server's files. Opening the same file again reloads its tab instead of adding one. `navigate` with a path moves an existing tab to an HTML file and selects it; any other file type is refused.
- Any other file opens in the chat's **Files** panel and returns `{ path, shown: "file" }` without a tab.
- The page is parsed like a fetched one: no script, form, image, or other subresource is loaded. The first 16 KiB of the file is read, and the text is capped at 8,192 characters.
- The page's links, and addresses typed into the chat panel, may open only files in the shown file's folder or below. Hidden names and secret filenames (private keys, keystores, `.env` files, `credentials`, `auth.json`, and `secrets.*`) under that folder are excluded. Links to other folders, the web, or another session are dropped. After resolving symlinks, a linked file must still be inside both the workspace and that folder.
- `lighthouse` audits the file's source as a page with status 200. `network.list` is empty for a workspace page, since no request was made.

When OpenCode authorizes `browser.find`, OSB searches the same saved text for the literal `text` (or its `query` alias), ignoring case. It returns non-overlapping matches in the page's original spelling, one per line, with no surrounding text. No match returns empty content. `maxLines` and `maxChars` apply to the matches, and `truncated` is also set when the saved page itself was clipped. With `interactive: true`, it returns the link lines whose label contains the text, ignoring case. Child-frame searches are unsupported.

When OpenCode authorizes `browser.wait`, OSB checks the saved preview every 100 ms until the condition holds or `timeoutMs` passes (default 10,000 ms, capped at 30,000 ms):

- `load` waits until no preview fetch is running for the tab.
- `text` and `textGone` compare against the saved main-document text, ignoring case and runs of whitespace.
- `url` uses OpenCode's address match: plain text matches anywhere, and a `*` glob matches the whole address.
- `delay` pauses for `timeoutMs`.

Nothing runs in the page. Only a navigation, reload, or history change can satisfy a pending text or URL wait. Waits run alongside other commands, so a later `navigate` is not held up. A timeout returns `condition_unmet`, which OpenCode reports as `met: false`. A cancelled request stops its wait. Selector and ref waits are refused as unsupported because OpenCode implements them with `evaluate`. Child-frame waits are also unsupported.

Closing the panel or losing the relay connection clears the tab state and closes the upstream attachment. A new attach requires a fresh native ticket. This is not a full browser engine.
