# Automations

Integrations (`/integrations`, admins only) are built into the manager instead of a plugin
system: **Automations**, **Discord** (docs/discord.md) and **Webhooks** (docs/events.md).
Nothing is installed or loaded; an automation is data the manager runs.

An automation is *when* an event happens and its filters match, *then* run its steps in
order.

## Triggers

| Trigger | When | Filters |
| - | - | - |
| `session.done` | A session and all of its subagents are idle, nothing waiting on a person | computers, title contains, folder starts with |
| `subagents.done` | Every subagent under a session is idle | same |
| `session.idle_subagents_running` | The session's own reply ended while its subagents still run | same |
| `permission.asked`, `form.created` | A permission request or a question | same |
| `session.idle`, `session.failed`, `session.interrupted`, `session.busy` | Run state changes | same, plus "include subagents" |
| `client.online`, `client.offline` | A computer connects or disconnects | computers |
| `manager.started` | Init: the manager is up and listening | |
| `manager.stopping` | Deinit: SIGTERM or Ctrl-C; the manager waits up to 10 s for these | |
| `schedule` | Every N minutes (1 to 10080) | |
| `manual` | Only **Run now** (which works for any automation) | |

One automation fires at most 5 times per session in 10 minutes, so an automation that
prompts its own session cannot loop. At most 4 runs execute at once and 32 wait.

## Steps

| Step | Does |
| - | - |
| `discord` | Posts the text to a channel with the Discord bot (needs the bot token) |
| `webhook` | POSTs the body (JSON when it parses, else text) to an https URL; private addresses refused like webhooks |
| `shell` | Runs a command through the computer's OpenCode (`/api/shell`): in the event's session folder, on a chosen computer and folder, or in a sandbox's `/workspace`. Waits up to the timeout (1–600 s), keeps exit code and up to 16 KiB of output |
| `prompt` | Sends a prompt to the session (queue or steer) |
| `permission` | Answers the session's pending permission requests: allow once, always, deny |
| `sandbox` | Starts or stops a sandbox |
| `wait` | Waits 1–3600 s |
| `stop` | Ends the run (use with a condition) |

Any step can have **Only if** `left op right` (`eq`, `ne`, `contains`, `not_contains`).
A failed step ends the run, unless the next step (or if block) has a condition on `last.*` or
`steps.*` (that is how to handle a failure).

**If / else blocks** are marker steps in the same list: `{"kind":"if","if":{left,op,right}}`,
an optional `{"kind":"else"}`, then `{"kind":"end"}`. Steps between them run only in their
branch. Blocks nest up to 4 deep, must pair up, and markers never become `{{last.*}}`.
Up to 40 steps in total. In the editor, drag variables into fields and drag steps (or whole
blocks) into and out of branches.

## Templates

`{{event}}`, `{{time}}`, `{{client.id}}`, `{{client.name}}`, `{{session.id}}`,
`{{session.title}}`, `{{session.directory}}`, `{{link}}`, `{{last.ok}}`, `{{last.exit}}`,
`{{last.output}}`, `{{last.status}}`, `{{steps.N.ok|exit|output|status}}` (N from 1).
Unknown names are empty. In shell commands every value is single-quoted, so a session title
can never break out of the command.

## API (admin auth)

`GET|POST /api/automations`, `PUT|DELETE /api/automations/{id}`,
`POST /api/automations/{id}/run` → `{run_id}`, `GET /api/automations/runs[?automation=id]`
(newest 50; 200 kept).
