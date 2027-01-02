# Agent network

Lets an agent on one computer run a session on another computer, for example the
server a project is deployed on. The main agent or any subagent can call it, and
the remote session can use the target's main agent or one of its subagents.
Computers never connect to each other: the manager relays every call and checks
the admin's rules each time.

## Rules (admin only)

A rule says which computers may start sessions on which others, one way only.

| Field | Meaning |
| - | - |
| `from` | Computer ids that may call, or `["*"]`: any computer, including ones added later |
| `to` | Computer ids that answer, or `["*"]` |
| `agents` | Agents the caller may pick on the target; `["*"]` any agent; empty: the target's default |
| `edit` | Allow file edits on the target (else `edit`/`write`/`patch`… are denied) |
| `shell` | Allow shell commands on the target (else `bash`/`shell` are denied) |
| `directory` | Folder the remote session works in (empty: the target's default) |
| `enabled` | Off keeps the rule but refuses calls |
| `note` | Shown to the calling agent (what the device is for, how to deploy…) |

No rule, no access. A computer never calls itself, even under `*`. When several
rules cover a pair, the most specific wins: both sides named, then one side named,
then `*` → `*`; among equals, the earlier rule. So "my laptop → any computer"
reaches computers enrolled later without editing anything, and a named rule can
still narrow one target.

Links saved by 0.2.126 (`from_client`/`to_client`) are read as one-computer rules.

## Tools (OSB plugin 0.2.126+ on the calling computer)

- `osb_devices`: computers this one may reach, with agents, rights, folder, note and online state.
- `osb_remote_task {device, prompt, agent?, background?, task?}`: starts a session there with the
  rule's folder and permissions and sends the prompt; waits for the final reply (up to 30 min), or with
  `background: true` returns a task id at once. `task` sends a follow-up into an earlier task's session.
- `osb_remote_status {task}`: a task's state, and its final text once done.
- `osb_remote_permission {task, request, decision, message?}` (0.2.129+): answers a permission
  request of the remote task, `once` or `reject`.

From plugin 0.2.129 on the calling computer, the manager posts into the calling session (OpenCode's
`synthetic` message, which wakes the agent) when a background task ends, and when a waiting call ended
early or lost its connection. This survives manager restarts and either computer going offline.

Permission requests of the remote session and its subagents go to the calling agent: a waiting call
returns with them, a background task posts them. Discord and phones are not asked meanwhile; the web UI
still shows the request and a person may answer first. What the rule denies never asks, so the agent
can't widen it. "Always allow" stays with people. Questions (forms) still go to people.

From 0.2.130 the plugin also adds a short guide to the system prompt: the linked computers with their
rights and notes, and the steps above. Only agents that have `osb_remote_task` on a computer with at
least one link get it. Rule changes reach it within about a minute.

The target needs no new plugin: the manager drives OpenCode's HTTP API there (`api.request`).
Permission requests and questions on the target show as usual (web UI, Discord).

## API

- `GET|PUT /api/network/grants` (admin): the whole rule list.
- `GET /api/network/agents/{client}` (admin): agents on a computer, for the editor.
- `GET /api/network/tasks` (admin): recent tasks.
