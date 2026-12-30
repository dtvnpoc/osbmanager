# VS Code in sandboxes

Sandboxes made from an image labelled `osb.code` run Microsoft's [VS Code
Server](https://code.visualstudio.com/docs/remote/vscode-server) (web build,
pinned by commit in `deploy/sandbox/Dockerfile`; extensions come from the
official Marketplace). The entrypoint accepts its
[license](https://aka.ms/vscode-server-license): one user per sandbox. It is served
by the manager at `/sandbox/<id>/code/` (see `src/code.rs`). The image also
ships a built-in extension, `deploy/sandbox/vscode-opencode`, that:

- adds an OpenCode chat to VS Code that talks to the sandbox's own OpenCode
  server,
- shows the workspace's OpenCode GUI plugins (such as WakaCode), and
- keeps VS Code settings, keybindings, snippets, extensions and themes the
  same in every sandbox through the profile below (switchable per sandbox).

The entrypoint writes `/run/osb/vscode.json` (mode 0600) with the OpenCode
address and password and the manager URL and client token. It then starts VS
Code with `OSB_VSCODE_CONFIG` pointing at that file and with
`OPENCODE_PASSWORD` and `OSB_CLIENT_TOKEN` removed from its environment, so VS
Code terminals don't inherit the secrets.

## Chat

The **OpenCode** container sits in the secondary (right) side bar, where
Copilot's chat would be (VS Code 1.106+ `secondarySidebar`). It opens once per
browser on first start, and the sandbox seeds
`workbench.secondarySideBar.defaultVisibility: "visible"`; after that the
user's layout wins. **Chat** (Ctrl+Alt+I) works like the dashboard's chat,
against the same OpenCode server and sessions:

- Workspace chip: **Switch Workspace** picks the folder OpenCode works in
  (the sandbox workspace, folders open in VS Code, OpenCode's known projects,
  or any folder). The choice is kept per browser; the view's subtitle shows it.
- Session picker, New session, **Delete Session** (with a confirmation), and
  Stop while the agent runs. A message sent while it runs steers the agent.
- **Check Config** opens a Markdown report: each config file OpenCode loaded
  for the workspace (secrets such as API keys, tokens, `env` and `headers`
  values hidden; `{env:…}` references kept), plugins and MCP servers with
  their status, and the problems found.
- A live transcript: Markdown, collapsible thinking and tool output, "Open
  file" on read/edit/write tools, and background shells.
- Agent and model pickers. Changing one switches the session, as in the
  dashboard.
- Permission requests (Allow once, Always allow, Deny) and questions
  (forms). Permission requests from other sessions show as notifications.
- **Auto-approve permissions** (⋯ menu): also marks the open chat on the
  server, so it and its subagents are allowed what they ask while VS Code
  is closed. Deny rules still deny.
- Context chips: the current file is attached by default (or the selection
  as an excerpt). **Ask OpenCode About Selection** (Ctrl+Alt+L) and the
  Explorer's **Add to OpenCode Context** add more. Files go to OpenCode as
  attachments (`files` with `file:` URIs), so it reads them itself.
- Slash commands: typing `/` lists OpenCode's commands (`/goal`, `/review`,
  `/init`, skills, MCP prompts); ↑/↓ and Enter or Tab pick one. A known
  `/name …` is run with `POST /api/session/{id}/command`, so it behaves as
  in the TUI; an unknown `/word` (such as a path) is sent as text. The ⋯
  menu's **Run a command…** starts one.
- `@agent` mentions: typing `@` lists agents, subagents first. A mentioned
  agent goes with the prompt as an `agents` attachment, so the model can hand
  the work to that subagent.
- Subagents: a list above the transcript shows the session's subagents
  (`@agent`, title, a spinner while one runs). Clicking one, or **Open
  @agent** on its tool row, shows its transcript; **Back** returns to the
  chat that started it.
- Goals: a bar shows the session's goal (`/goal <objective>`), its status
  and round, with **Pause**, **Resume** and **Clear** (`/goal pause|resume|clear`).
  It follows the `rpc.opencode.goal.changed` event.
- A "files changed" button that opens Source Control, and a status bar item
  that spins while the agent runs.

### Plugins

The **Plugins** view (collapsed under Chat) runs the workspace's OpenCode GUI
plugins with the dashboard's plugin runtime (see protocol.md, GUI plugins):
each plugin runs in its own blob worker without network access, its panels
(title bar, sidebar, session, home places) render in the view, its commands
show as buttons, and its title bar text is mirrored in VS Code's status bar,
the way WakaCode shows its coding time in Desktop's title bar. Plugin RPCs go
through the extension to `POST /api/rpc/{id}/{method}` on the sandbox's
OpenCode, scoped to the folder the plugin asks for; `osbplugin*` RPCs are
refused. Bundles come from `GET /api/plugin/gui?include=files`.

The view is built from `ui/src/vscode/plugins-main.tsx` by `npm run
build:vscode` in `ui/` into `media/plugins/` (not committed; the image builds
make it). Without it the view says to update the sandbox.

The chat code is plain CommonJS with no build step. `npm test` runs the unit tests
and an activation test against a fake server. `OPENCODE_BIN=… npm run
live-check` drives a real OpenCode with a fake model: attachments, live
deltas against the stored transcript, agent and model switching, a
permission, a question form, steering and Stop.

## Shared profile

```json
{
  "revision": 3,
  "settings": { "editor.fontSize": 14 },
  "keybindings": [{ "key": "ctrl+k ctrl+t", "command": "workbench.action.selectTheme" }],
  "snippets": { "rust.json": "{ \"main\": { \"prefix\": \"main\", \"body\": \"fn main() {}\" } }" },
  "extensions": ["esbenp.prettier-vscode", "dracula-theme.theme-dracula"],
  "updated_at": 1798190000,
  "updated_by": "sandbox: DongDongAI"
}
```

Before the first save, `revision` is 0, the lists are empty and `updated_*`
are `null`.

| Route | Auth | |
| --- | --- | --- |
| `GET /api/vscode/profile` | admin session | The profile. |
| `PUT /api/vscode/profile` | admin session | Saves `{ base_revision, settings, keybindings, extensions }`. |
| `GET /api/client/vscode/profile` | sandbox client token | The profile. |
| `PUT /api/client/vscode/profile` | sandbox client token | Same body; `updated_by` is the client name. |
| `PUT /api/sandboxes/{id}/vscode-sync` | admin session | `{ enabled }`: whether this sandbox takes part. 204. |

Themes sync as what they are: the theme's extension plus the
`workbench.colorTheme`, `workbench.iconTheme` and `workbench.productIconTheme`
settings. `snippets` maps user snippet file names (`name.json` or
`name.code-snippets`) to their text. A `PUT` without `snippets` (older
sandbox extensions, and the dashboard editor) keeps the stored ones; `{}`
clears them.

Only clients that belong to a sandbox may use the `/api/client/...` routes.
Other clients get 403, and a missing or unknown token gets 401. While sync is
off for the sandbox (the switch on its card, `vscode_sync: false` in
`GET /api/sandboxes`), its client gets 423: its VS Code keeps its own
settings and checks again every 30 s. When sync is turned back on, the
shared profile is applied and the local settings are first saved as a
backup.

A `PUT` must name the revision it was based on: when another writer saved
first, the answer is 409 and nothing changes. Saving the same content again
returns the current profile without a new revision.

Limits:

- `settings` must be an object of at most 256 KiB.
- `keybindings` must be an array of at most 128 KiB.
- `snippets` holds at most 100 files and 128 KiB.
- `extensions` holds at most 300 ids of the form `publisher.name`; ids are
  deduplicated without regard to case.
- The whole request body may be at most 512 KiB.

Each change sends `{ "type": "vscode.profile", "revision": n }` to dashboard
sockets (`/ws/ui`), so the Sandboxes page refreshes.

## How the extension syncs

VS Code Server keeps user settings and keybindings in each browser
(IndexedDB, the workbench's `vscode-userdata:` files), so every browser or
device that opens a sandbox syncs on its own. A fresh browser takes the
shared profile, and a change made in one browser reaches the others within
30 s. The extension's own `osbOpencode.*` settings stay local. While
`settings.json` or `keybindings.json` has JSON errors, sync waits instead of
sharing a broken file.

At startup and then every 30 s, the extension compares the server revision
with the last one it applied:

- When the server is newer, it writes the settings, keybindings and snippet
  files (removing synced snippet files that left the profile), installs
  missing extensions, and uninstalls only extensions that were removed from
  the server list since they were last applied.
- Local changes (settings, keybindings, snippets, installed extensions and
  themes) are sent back
  after a 2 s pause.
- On a conflict the server wins, and the local file is first saved to
  `~/.vscode-server/osb-sync-backup-<time>.json`. A sandbox that never
  synced also counts as a conflict when it already has settings of its own.

**OSB: Show Settings Sync Log** shows what it did, and **OSB: Sync VS Code
Settings Now** runs a round right away.
