# Discord

OSB Manager can post OpenCode notifications to Discord channels, and people can answer
permission requests and questions from Discord. It only uses HTTP: messages go out through
the bot's REST API, and clicks come back to the **Interactions Endpoint URL**. No gateway
connection is opened, so nothing has to stay online besides the manager.

## Setup (Integrations → Discord, admins only)

1. Create an application at <https://discord.com/developers/applications> and add a bot.
2. Copy the **Application ID**, the **Public Key** (General Information) and the **bot token**
   (Bot → Reset Token) into the Discord tab and save.
3. Copy the tab's Interactions Endpoint URL (`<OSB_PUBLIC_URL>/api/discord/interactions`)
   into General Information → Interactions Endpoint URL. Discord checks it with a signed
   PING when you save there; the manager must be reachable over https.
4. Use **Add bot to server** (View Channel, Send Messages, Embed Links, Read Message History),
   pick the server, and choose who may answer: roles and/or user IDs. Nobody else can click.
5. Add rules: a channel, the events to send, optional computers (none = all), an optional
   mention (`@here`, `<@&role id>`), and whether run events of subagent sessions count.

## Events

| Event | When |
| - | - |
| `session.done` | The session and all of its subagents are idle, with nothing waiting on a person |
| `subagents.done` | Every subagent under a session is idle |
| `session.idle_subagents_running` | The session's own reply ended while its subagents still run |
| `permission.asked` | A permission request with a menu: **Allow once**, **Always allow**, **Deny** |
| `form.created` | A question: a menu per choice question (up to 8). One choice question answers as soon as you pick; more need **Submit**. Questions that take your own answer get an **Other…** entry that opens a popup; text and number questions use **✏️ Answer…** (up to 5 in one popup). Larger forms link to the web UI |
| `session.idle` / `session.failed` / `session.interrupted` / `session.busy` | Run state changes |

Permission requests and questions from subagents are always sent (they wait on a person);
`session.*` run events of subagents only when the rule includes subagents.

Messages use Discord Components V2 (one coloured container, no embeds). Every message links to the session. Once a request is answered, from Discord or anywhere else,
its messages keep the question, lose their menus and buttons, and say who answered. Failed answers are reported only to the
person who clicked. Unanswered requests are forgotten after 7 days.

## Security

- Every interaction is checked against the app's Ed25519 public key, with timestamps older
  than 5 minutes refused; the application ID and server must match.
- Only members of the chosen server can answer: everyone (pick the `@everyone` role) or the allowed roles and users; answers go through the same RPC allow-list
  as the web UI.
- The bot token is sealed with the manager's vault key and never returned by the API.
- `OSB_DISCORD_API` overrides the Discord API base (for tests).

## API (admin auth)

`GET|PUT|DELETE /api/discord`, `GET /api/discord/guilds`,
`GET /api/discord/guilds/{id}/channels`, `GET /api/discord/guilds/{id}/roles`,
`POST /api/discord/test {channel_id}`. `POST /api/discord/interactions` is Discord's.
