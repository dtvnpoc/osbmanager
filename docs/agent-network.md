# Agent network

Lets an agent on one computer start a subagent on another computer. Admins decide
which computer may reach which, and what the remote subagent may do there.

## Grants (admin only)

A grant is one direction: **from** computer → **to** computer.

| Field | Meaning |
| - | - |
| `from_client`, `to_client` | Computer ids (`to` must differ from `from`) |
| `agent` | Agent the remote session uses (empty: the target's default) |
| `edit` | Allow file edits on the target (else `edit`/`write`/`patch` are denied) |
| `shell` | Allow shell commands on the target (else `bash`/`shell` are denied) |
| `directory` | Folder the remote session works in (empty: the target's default location) |
| `enabled` | Off keeps the grant but refuses calls |

No grant, no access. A grant never implies the reverse direction.

## Tools (OSB plugin 0.2.126+)

The plugin registers these tools in every OpenCode connected to the manager:

- `osb_devices`: the computers this one may reach, with their agent, edit/shell rights and online state.
- `osb_remote_task {device, prompt, background?}`: starts a session on that computer with the grant's
  agent, folder and permissions, sends the prompt, then
  - waits for the reply (up to 30 minutes) and returns its final text, or
  - with `background: true`, returns a task id at once.
- `osb_remote_status {task}`: a background task's state, and its final text once done.

Permission requests and questions on the target appear as usual (web UI, Discord), under that computer.

## Manager side

The plugin sends `network.*` requests on its own control socket; the manager checks the grant on every
call (computer identity comes from the socket, never from the request), then runs the target's RPCs
(`sessions.create`, `sessions.update` permissions, `sessions.prompt`, `sessions.wait`, `sessions.messages`).

API: `GET|PUT /api/network/grants` (admin), `GET /api/network/tasks` (admin, recent tasks).
