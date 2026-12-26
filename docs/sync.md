# Settings sync

Run `npx github:dtvnpoc/osbplugin install --host https://manager.example.com --sync`
to enable files, skills and logins on trusted machines. Pass `--no-sync-auth`
to keep logins local. New sandboxes enable both. A file-only
pull never requests credentials. The Logins tab previews account metadata;
commit the selection once to distribute it to connected and future clients.
The manager does not continuously monitor local logins or token refreshes.

Host Docker sandboxes share one manager-written, read-only configuration tree
at `$OSB_SANDBOX_HOST_DIR/config`. A commit updates it once, including skills that
every computer gets; a skill limited by access rules is sent only to the
sandboxes that get it, which write it to `~/.agents/skills`. The
manager requests a reload on connected workers; stopped and new workers read
the same files when they start. Each sandbox keeps separate workspace and
OpenCode data directories. Login values go over its authenticated socket, not
into the shared config. Inline secrets in config files are visible to all
sandboxes. The per-machine file and conflict rules below apply to external
clients, not the manager-owned shared directory.

- **Sync profile**: which files under the OpenCode config directory
  (`~/.config/opencode`, or `$XDG_CONFIG_HOME/opencode`) are synced. Built-in
  OpenCode groups can be switched on or off, and custom paths or globs can be
  added, for example `oh-my-opencode-slim.jsonc`.
- **Current settings**: every save replaces the previous snapshot and pushes it
  to connected clients. A monotonic revision number prevents stale saves; no history or restore is retained.
- **Logins**: API keys, OAuth logins and external logins for every provider,
  pulled from a machine (the same data `opencode auth export` prints) or typed
  in the dashboard. They are encrypted on the manager and pushed to every
  auth-enabled machine.
- **Conflicts**: a file that was changed on a machine since the manager last
  wrote it is never overwritten silently. The machine reports a conflict and
  the dashboard shows a diff so the administrator can keep the machine's
  version or overwrite it.
- **Skills from Git repositories**: add a skill the way
  `npx skills add https://github.com/mattpocock/skills --skill improve-codebase-architecture`
  does. The manager downloads it once, pins the commit, and every syncing
  machine installs it into `skills/<id>/`, including machines that connect
  later and new sandboxes.
- **Editors**: the dashboard has its own pages for plugins, MCP servers,
  skills and logins. Plugin and MCP edits change the synced `opencode.json`. The manager removes comments and stores just one main config.

The dashboard groups this under **Settings**: Overview (profile, machines,
conflicts, pull), Providers, Plugins, MCP servers, Skills, Logins and Files.

## Sync profile

```json
{
  "defaults": [
    "config",
    "cli",
    "instructions",
    "agents",
    "commands",
    "skills",
    "plugins",
    "themes"
  ],
  "custom": ["oh-my-opencode-slim.jsonc"]
}
```

Built-in groups (all on for a new manager):

| id             | Label                | Patterns                          |
| -------------- | -------------------- | --------------------------------- |
| `config`       | OpenCode config      | `opencode.json`, `opencode.jsonc` |
| `cli`          | Terminal UI settings | `cli.json`                        |
| `instructions` | Global instructions  | `AGENTS.md`                       |
| `agents`       | Agents               | `agents/**`                       |
| `commands`     | Commands             | `commands/**`                     |
| `skills`       | Skills               | `skills/**`                       |
| `plugins`      | Local plugins        | `plugins/**`                      |
| `themes`       | Themes               | `themes/**`                       |

The profile's patterns are the union of the enabled groups' patterns and the
custom patterns. A revision only contains files matched by its profile; the
manager drops other files from a commit (they show as removed in the diff).

### Path rules

Paths are relative to the OpenCode config directory and use `/`. The manager
and the plugin apply the same rules:

- 1 to 512 bytes, 1 to 16 segments, each 1 to 128 bytes.
- No `.` or `..` segments, no empty segments, no leading `/`.
- No control characters and none of `< > : " \ | ? *`.
- A segment may not start with a space or end with `.` or a space.
- Windows device names (`con`, `prn`, `aux`, `nul`, `com1`-`com9`,
  `lpt1`-`lpt9`) are refused as the part of a segment before its first `.`,
  case-insensitively.
- Never synced: `node_modules` and `.git` segments anywhere; segments starting
  with `osb` or `.osb` (case-insensitive); segments containing `.osb-backup-`;
  `.env`, `auth.json`, `auth.jsonc` and `service.json` at any level
  (case-insensitive).

Patterns follow the same rules, and segments may also contain `*` (any
characters except `/`) and `?` (one character). `**` must be a whole segment
and matches zero or more segments. At most 64 custom patterns, 256 bytes each.

### Limits

| Limit                                   | Value     |
| --------------------------------------- | --------- |
| File size                               | 1 MiB     |
| Plain files per revision                | 1000      |
| Plain file bytes per revision           | 20 MiB    |
| Skills per revision                     | 100       |
| Files per skill                         | 500       |
| Bytes per skill                         | 10 MiB    |
| All entries per revision (files+skills) | 3000      |
| All bytes per revision                  | 64 MiB    |
| Commit message                          | 500 chars |
| Logins                                  | 128       |
| One login value (JSON)                  | 64 KiB    |
| All login values (JSON)                 | 512 KiB   |

These keep a settings frame (manifest plus logins) under the 2 MiB WebSocket
frame limit. File contents never travel in settings frames.

Any file type is synced; files that are not valid UTF-8 or contain a NUL byte
in their first 8 KiB are marked `binary` and shown without a text diff.

## Logins

A login is an OpenCode credential:

```json
{
  "id": "cred_29e2…",
  "integrationID": "openrouter",
  "label": "OpenRouter",
  "active": true,
  "value": { "type": "key", "key": "sk-or-…" }
}
```

`value.type` is `key` (`key`), `oauth` (`methodID`, `refresh`, `access`,
`expires`) or `external` (`methodID`); each may carry `metadata`.

- **Pull from a machine** reads every credential through OpenCode's local
  server API (`GET /api/credential`, the endpoint `opencode auth export` uses).
- **Typed API keys** are stored as `cred_osb_<integration id>`, label
  `OSB Manager`, active.
- Values are sealed with XChaCha20-Poly1305 under a 32-byte key from
  `OSB_SECRET_KEY` (64 hex characters) or, when unset, `secret.key` in the data
  directory (created on first start, mode 0600). The API never returns values;
  only `id`, `integration_id`, `label`, `kind`, `active`, `source` and
  `updated_at`.
- Removing a login stops further distribution, not necessarily local access.

OAuth providers that rotate refresh tokens (Claude Pro/Max, GitHub Copilot,
ChatGPT and others) can sign other machines out when one machine refreshes the
shared token. To limit this, a machine never replaces an OAuth login whose
`expires` is later than the pushed one, and it only re-applies a login when the
manager's copy changed. If an account with the same ID has a different token,
OpenCode 2.6.7 has no in-place value update. OSB won't revoke the original to
replace it. Reauthorize that machine if needed.

### MCP server logins

Remote MCP servers that use OAuth store their tokens as OpenCode credentials
too, under an integration id `mcp_<16 hex>` that OpenCode derives from the
server's name and URL (not from its `oauth` settings). The id is the same on
every machine, so MCP logins sync with the provider logins:

- A pulled MCP login only works on machines whose config has a server with the
  same name and URL, which the synced `opencode.json` provides.
- `sync.credentials` returns `integrationName` (the MCP server name or the
  provider name, from `ctx.integration.get`) so the dashboard can show which
  server a login belongs to. Logins store it as `integration_name`.
- Pre-registered clients may still require a new sign-in. Servers that used dynamic client registration may ask a machine to
  sign in again if the provider ties the registration to the first machine;
  sign in there with `/mcps` and pull again.

## Skills from Git repositories

The dashboard's **Add skills** form accepts the GitHub syntax from
`npx skills add`: a repository and optional skill names. Pasting the whole
command also works (`npx skills add <source> [--skill <name>]...`, `-s` too,
`--skill '*'` for all).

1. `POST /api/sync/skills/resolve { source, ref? }` downloads the repository at
   one commit and lists its skills. Files of every listed skill are stored as
   blobs right away.
2. The administrator ticks skills (those named with `--skill` are pre-ticked).
3. A commit with `skills.upsert` installs them. Every syncing machine writes
   them to `skills/<id>/` on its next settings frame, which it receives on every
   connect, so machines that were offline or enrolled later, and new sandboxes,
   get them too.

Example: `https://github.com/mattpocock/skills` with skill
`improve-codebase-architecture` installs
`skills/engineering/improve-codebase-architecture/**` from the repository as
`skills/improve-codebase-architecture/**` on every machine. This particular
skill declares `disable-model-invocation: true`. It is registered automatically;
use `@improve-codebase-architecture` to invoke it. OSB does not rewrite that flag.

### Sources

| Input                                             | Repository | Ref            | Subpath  |
| ------------------------------------------------- | ---------- | -------------- | -------- |
| `owner/repo`                                      | owner/repo | default branch |          |
| `https://github.com/owner/repo` (optional `.git`) | owner/repo | default branch |          |
| `https://github.com/owner/repo/tree/<ref>`        | owner/repo | `<ref>`        |          |
| `https://github.com/owner/repo/tree/<ref>/<path>` | owner/repo | `<ref>`        | `<path>` |

`ref` in the request body overrides the ref from the URL. A subpath limits
discovery to that directory. Only GitHub is supported. `owner` and `repo`
match `^[A-Za-z0-9_.-]{1,100}$`; refs match `^[A-Za-z0-9._/-]{1,200}$` without
`..`.

The manager calls GitHub with user agent `osbmanager`, and with
`Authorization: Bearer $OSB_GITHUB_TOKEN` when that variable is set (needed
for private repositories and for more than 60 requests an hour):

- Commit: `GET https://api.github.com/repos/{owner}/{repo}/commits/{ref}` with
  `Accept: application/vnd.github.sha` (the body is the 40-character SHA; ref
  `HEAD` for the default branch).
- Files: `GET https://api.github.com/repos/{owner}/{repo}/tarball/{sha}`
  (follows redirects), gzip tar, at most 100 MiB downloaded and 300 MiB
  unpacked.
- Errors: 404 `Repository or ref not found`; 403 or 429
  `GitHub rate limit reached; set OSB_GITHUB_TOKEN`; other failures
  502 `Could not download from GitHub`. Timeout 60 s.

### Discovery

Archive paths start with one top-level directory (`owner-repo-sha/`), which is
removed. Then:

- A skill is a directory containing a file named exactly `SKILL.md`, at most 8
  levels below the subpath (the subpath itself counts). A `SKILL.md` inside
  another skill's directory is part of that skill, not a new one.
- Skipped everywhere: symlinks, hard links, `.git`, `node_modules` and paths
  that break the path rules.
- `name` and `description` come from YAML frontmatter (`---` lines at the top);
  single-line scalars, optionally quoted, and `|`/`>` block scalars. Missing
  values are `null`.
- The skill **id** is the skill directory's name (OpenCode derives skill ids
  from the path), or the repository name when `SKILL.md` is at the repository
  root. Ids match `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and may not start with
  `osb` (case-insensitive).
- `--skill <name>` matches the id or the frontmatter `name`,
  case-insensitively.
- Skills with an invalid id, a duplicate id in the same repository, a file over
  1 MiB, more than 500 files or more than 10 MiB are listed with an `error`
  and cannot be installed.

### Installed skills

Installed skills are part of the revision:

```ts
type Skill = {
  id: string
  name: string | null
  description: string | null
  repo: string // owner/repo
  ref: string // as requested, for example "main" or "HEAD"
  commit: string // 40 hex
  path: string // skill directory inside the repository, "" for the root
  files: FileEntry[] // paths relative to the skill directory
  size: number
  updated_at: number // unix seconds of the commit that installed this version
}
```

- On machines the files live at `skills/<id>/<file path>` and are listed in the
  settings frame with `"skill": "<id>"`.
- A skill id can only come from one repository; installing the same id from a
  different repository is refused with 409 `Skill <id> is already installed
from <repo>` unless the request removes the old one in the same commit.
- Plain files may not be committed under `skills/<id>/` for an installed id
  (400). Pull previews leave those paths out.
- Removing a skill deletes its files on machines (when unchanged there).
- **Check for updates** (`POST /api/sync/skills/check`) resolves each
  repository and ref once and reports newer commits. **Update** resolves again
  and commits `skills.upsert` for the same ids.

## Access per computer

By default everything in a revision goes to every computer. Access rules
narrow that down for MCP servers and skills. They are part of the revision, so
they travel with the current settings snapshot.

A computer is a client name. Every folder enrolled from one machine has that
machine's host name, so a rule covers all of them, including folders enrolled
later. Each sandbox has its own name (`sandbox: <name>`).

Every rule has a setting for every computer, including ones that connect
later, plus exceptions by computer name:

```ts
type Rule<T> = { default: T; computers: Record<string, T> }

type Access = {
  mcp: Record<string, Rule<'on' | 'off' | 'hidden'>> // by MCP server name
  sources: Record<string, Rule<boolean>> // by skill repository, owner/repo
  skills: Record<string, Rule<boolean>> // by skill id
}
```

MCP servers:

| State    | On the computer                                                       |
| -------- | --------------------------------------------------------------------- |
| `on`     | Listed and started (`disabled: false`)                                |
| `off`    | Listed but not started until someone turns it on (`disabled: true`)   |
| `hidden` | Not listed and never started                                          |

- A server without a rule keeps what the config files say.
- Rules match by name, so they also apply to servers that are only in one
  computer's own config. For example, a camera server kept on one laptop:
  `cammcp: { default: "hidden", computers: { "laptop": "on" } }`. Every other
  computer has it removed, even if its config has it.
- Turning a server on or off in OpenCode (`/mcps` or the app) still works. It
  lasts until OpenCode restarts or the rule for that computer changes.

Skills:

- A source rule covers every skill installed from that repository, including
  skills added from it later. A skill rule replaces the source rule for that
  one skill.
- `false` means the skill is not installed on that computer: its files are
  left out of the settings frame, deleted there if they were synced before
  (unless changed locally), and its blobs refuse that client's token.
- Removing the last skill of a source or a skill drops its rules.

Limits: 200 MCP rules, 100 source rules, 100 skill rules, 200 exceptions per
rule; names are 1 to 128 characters without control characters.

## Plugin and MCP editors

The Plugins and MCP servers pages edit the synced global config instead of
raw JSON. They use only the endpoints above:

1. Read the canonical `opencode.json` or start with `{ "$schema": "https://opencode.ai/config.json" }`.
2. Edit the relevant fields and save strict JSON. The `config` group is enabled automatically.

When pulling from a machine with both main config files, the manager merges
objects recursively, with JSONC overriding JSON and root plugin arrays
concatenated. It removes machine-specific osbplugin entries and duplicate
plugin entries, so pulling and applying the same config again does not grow
the list. Without enable/disable rules, it keeps the first copy of an entry.
With rules such as `-acme` or `*`, it keeps the last copy so the same rule
still wins. A bare package entry is dropped when the same package also has an
object entry with options. Other custom JSONC files are transferred unchanged.


Plugins page (`plugins` array):

- Lists each entry with its package spec and options. osbplugin entries are
  shown as "per machine" and cannot be edited, because machines keep their own.
- Add: package spec (npm name, `name@version`, `github:owner/repo#ref`, or a
  path) and optional options as JSON. Edit options, reorder, remove.
- Shows each online machine's load status for the plugin from `plugins.list`.

MCP servers page (`mcp.servers`):

- Lists servers with type, command or URL, `disabled`, and for remote servers
  whether a synced login exists (a login whose `integration_name` equals the
  server name).
- Add and edit forms: local (`command` as a list, `cwd`, `environment`) or
  remote (`url`, `headers`, OAuth off / automatic / pre-registered with
  `client_id`, `client_secret`, `scope`, `callback_port`, `redirect_uri`,
  `auth_server_metadata_url`), plus `disabled`, `codemode`, `timeout`,
  `protocol` and `pool`. Values may use `{env:NAME}`.
- **Sign in** for an OAuth server explains the flow: sign in once on any
  machine with `/mcps` (or `opencode mcp auth <name>`), then pull logins from
  that machine; the login then syncs everywhere.
- Shows each online machine's connection status from `catalog.get`.
- **Access** on each server edits its MCP rule. **Servers configured on one
  computer** lists rules for servers that are not in the synced config and
  adds new ones by name (new rules start as hidden everywhere).

Skills page: installed Git skills grouped by repository (id, name,
description, commit, update available), **Access** for each source and each
skill, **Add skill**, **Check for updates**, remove a skill or a whole source,
and the plain skill files that sync through the `skills` group.

Logins page: providers and MCP servers in one table (kind, label, source,
updated), pull from a machine, add an API key, remove.

Providers page: override a built-in provider or add an OpenAI-compatible gateway
with `settings.baseURL`, optional `discovery.format` (`openai`, `openrouter`,
`litellm`), headers and model overrides. OpenCode 2.6.7 discovers models on each
computer using its saved login, refreshing every 10 minutes. Keys are saved in
the encrypted login store, not the shared JSON. Check models queries a connected
computer?s current catalog.

## Applying on a machine

For every `settings` frame the plugin:

1. Ignores the frame unless sync is enabled. Frames are applied one at a time
   per process, and across processes with a lock file
   (`~/.osbplugin/sync-<config-dir-digest>.lock`, created exclusively and removed
   after applying; wait up to 30 seconds for a competing writer), because every project
   location runs its own osbplugin instance against the same config directory.
2. For each file in the manifest, reads the local file (refusing symlinks,
   directories and hard links) and compares SHA-256 digests against its record
   of what it last wrote. The record is
   `~/.osbplugin/sync-<key>.json`, where `<key>` is the SHA-256 hex of the
   manager origin, a newline and the resolved config directory path:

   ```json
   {
     "files": {
       "AGENTS.md": {
         "manifest": "<manager sha256>",
         "local": "<sha256 as written>",
         "skill": null
       }
     },
     "credentials": {
       "cred_…": { "hash": "<sha256 of the manager's value JSON>", "created": true }
     }
   }
   ```

   Steps for a manifest entry with manager digest `M`:
   - If the record has `manifest == M` and `local` equals the local file's
     digest, nothing changed: skip without downloading.
   - Missing locally: download and write.
   - Otherwise download the blob (`GET /api/sync/blobs/{sha256}` with the
     client token), verify its digest and size, and build the target content
     (step 3 for config files). If the local file already equals the target,
     record it.
   - If the local file is unchanged since the last write (`record.local`), or
     the path and its exact local digest are in the `force` list: write `<file>.osb-backup-<ms>` of
     the old file and replace it atomically (temp file and rename, mode 0600,
     parent directories created with mode 0700). At most 3 backups are kept
     per file; older ones are deleted.
   - Otherwise (changed locally, or present before sync with different
     content): leave it alone and report a conflict.

3. The manager sends only `opencode.json`. The client writes to its existing
   `opencode.jsonc` if that is its only main file, otherwise to `opencode.json`.
   Bridge entries remain local. Semantic comparisons ignore formatting, object
   key ordering and the local bridge. A conflict reports the actual local path
   and raw digest. When both local files exist, review both before allowing a
   replacement; both are backed up and the JSONC filename is retained. Pulling
   from that computer first imports the combined settings. Update external
   clients to osbplugin 0.2.3 before syncing the new format.
4. A file this plugin wrote earlier that is no longer in the manifest is
   deleted (renamed to `<file>.osb-backup-<ms>`) when it belonged to a skill
   or still matches the frame's `patterns`, and only if it was not changed
   locally; if it was changed, it is kept and reported as a conflict.
   `opencode.json(c)` is never deleted. Other files are left alone, so turning
   a group off stops syncing it without deleting anything. Records of files
   that are gone are dropped.
5. With login sharing enabled, apply missing credentials via the authenticated local
   OpenCode API. Do not switch an unrelated active account, revoke an OAuth
   token to replace it, or roll back a newer local refresh. A changed value
   that cannot safely be applied is reported as `credentials_failed`. Removing
   an entry stops distribution. Only unchanged, plugin-created API keys
   can be deleted automatically. Revoke OAuth access at the provider.
6. If any file was written or deleted, reloads OpenCode's definitions so new
   skills, agents, commands, MCP servers and providers show up without a
   restart: `ctx.skill.reload()`, `ctx.agent.reload()`,
   `ctx.command.reload()`, `ctx.mcp.reload()`, `ctx.provider.reload()` and
   `ctx.model.reload()`, each best effort. After login changes it calls
   `ctx.provider.reload()` and `ctx.mcp.reload()`.
7. Sends `settings_applied` with any conflicts.

Before step 2, if the frame has `mcp`, the plugin saves the rules to
`~/.osbplugin/mcp-<key>.json` (same key as the record) and calls
`ctx.mcp.reload()` only when they changed. They are applied with an MCP
transform (`ctx.mcp.transform`) registered during plugin setup, which removes
`hidden` servers and sets `disabled` for `on` and `off`; config files are never
changed. The saved rules are loaded during setup, before OpenCode starts any
server, so a hidden server is not started after a restart even while the
manager is unreachable. A frame without `mcp` (an older manager) keeps the
saved rules.

Synced MCP servers (plugin 0.2.107+) are not written to the local main config.
When the plugin applies `opencode.json`, it removes `mcp.servers`, saves them
to `~/.osbplugin/mcp-servers-<key>.json`, and adds them with the same MCP
transform. They load during setup before the manager connects, and a changed
server list reloads MCP. `{env:NAME}` and `{file:path}` values are resolved
only when the transform is built; the saved file keeps the original values.
The global `mcp.timeout` stays in the config file and also applies to synced
servers. A server of the same name in a project config takes precedence. Access
rules apply after synced servers are added. On the first apply after upgrading,
servers previously written to the file are moved out. Malformed server entries
stay in the file so OpenCode reports them. A sandbox using the shared read-only
config keeps the file as is. `sync.scan` and `sync.read` include runtime servers
in the main config they return, so pulls and imports still see them. Conflict
digests and reviewed `force` digests use that same view, so **Use manager
copy** resolves a conflict on the main config. Removing
the main config from sync removes its runtime servers.

The plugin finds its own OpenCode server, in this order:

1. `service.json` in the OpenCode state directory
   (`$XDG_STATE_HOME/opencode`, default `~/.local/state/opencode`) when its
   `pid` equals `process.pid` (the background service and the desktop app):
   its `url` and `password`.
2. Under `opencode serve --service`, the service config
   `~/.config/opencode/service.json` (`hostname`, `port`, `password`).
3. The `--port` and `--hostname` arguments of `opencode serve` in
   `process.argv` (`0.0.0.0`, `::` or no hostname mean `127.0.0.1`), with the
   password from `OPENCODE_PASSWORD` or `OPENCODE_SERVER_PASSWORD`.

Requests use HTTP Basic auth with the user name `opencode` and require a password on a loopback endpoint. If neither source is available, logins report
`credentials_unavailable` and files still sync.

## HTTP API

All routes need an admin session unless noted. Errors are
`{ "error": "description" }`.

| Method | Path                                   | Body                                                     | Response                       |
| ------ | -------------------------------------- | -------------------------------------------------------- | ------------------------------ |
| GET    | `/api/sync`                            |                                                          | `SyncState`                    |
| POST   | `/api/sync/commit`                     | `Commit`                                                 | `SyncState`, 409 when stale    |
| POST   | `/api/sync/blobs`                      | raw bytes (at most 1 MiB)                                | `{ sha256, size, binary }`     |
| GET    | `/api/sync/blobs/{sha256}`             |                                                          | raw bytes (admin or client)    |
| POST   | `/api/sync/pull`                       | `{ client_id, profile?, include_logins?, logins_only? }` | `PullPreview`                  |
| POST   | `/api/sync/clients/{id}/read`          | `{ path }`                                               | `FileEntry` (blob stored)      |
| POST   | `/api/sync/skills/resolve`             | `{ source, ref? }`                                       | `SkillResolve`                 |
| POST   | `/api/sync/skills/check`               |                                                          | `[SkillUpdate]`                |
| POST   | `/api/clients/{id}/sync`               | `{ base_revision, force: [{ path, sha256 }] }` or empty  | 204                            |
| GET    | `/api/clients`                         |                                                          | `[ClientSummary]`              |

`GET /api/sync/blobs/{sha256}` also accepts a client token; clients may only
read blobs referenced by the current revision, excluding skills their computer
does not get.

### Types

```ts
type Profile = { defaults: string[]; custom: string[] }
type FileEntry = { path: string; sha256: string; size: number; binary: boolean }
type Login = {
  id: string
  integration_id: string
  label: string
  kind: 'key' | 'oauth' | 'external'
  active: boolean
  source: string
  updated_at: number
}

type SyncState = {
  revision: number // 0 before the first commit
  created_at: number | null // unix seconds
  message: string
  source: string
  profile: Profile
  groups: { id: string; label: string; patterns: string[] }[]
  files: FileEntry[] // plain files, sorted by path
  skills: Skill[] // sorted by id
  logins: Login[] // sorted by integration_id, label
  access: Access // see Access per computer
  limits: { file_bytes: number; total_bytes: number; files: number }
}

type Commit = {
  base_revision: number
  message?: string // legacy callers; not required
  profile: Profile
  files: { path: string; sha256: string }[] // full plain-file manifest; blobs must exist
  pull_id?: string // marks the commit as pulled from that machine
  logins?: {
    import?: string[] // credential ids from pull_id's preview
    keys?: { integration_id: string; key: string }[]
    remove?: string[]
  }
  skills?: {
    upsert?: { resolve_id: string; id: string }[]
    remove?: string[]
  }
  access?: Access // replaces all rules; omitted keeps the current ones
}

type SkillResolve = {
  resolve_id: string // valid for 30 minutes
  repo: string
  ref: string
  commit: string
  skills: {
    id: string
    name: string | null
    description: string | null
    path: string
    files: number
    size: number
    installed: boolean // same id installed from this repo
    update: boolean // installed at a different commit
    error: string | null
  }[]
}

type SkillUpdate = {
  id: string
  repo: string
  ref: string
  commit: string
  latest: string | null
  update: boolean
  error: string | null
}

type PullPreview = {
  pull_id: string // valid for 15 minutes
  client_id: string
  client_name: string
  files: (FileEntry & { status: 'added' | 'modified' | 'unchanged' | 'removed' })[]
  skipped: { path: string; reason: 'too_large' | 'limit' }[]
  logins: (Omit<Login, 'source' | 'updated_at'> & { status: 'new' | 'changed' | 'unchanged' })[]
  logins_error: string | null // set when the machine's credential API was unreachable
}

type ClientSummary = {
  sync_auth: boolean
  id: string
  name: string
  location: string
  online: boolean
  sync: boolean | null // null while offline
  plugin_version: string | null
  applied_revision: number | null
  sync_error: string | null
  conflicts: { path: string; sha256: string; size: number }[]
  synced_at: number | null // last settings_applied, unix seconds
}
```

- `source` is `dashboard`, `pull:<machine name>`, or `migration`.
- A commit with no file, profile or login change is refused with 400
  `Nothing to commit`.
- `PullPreview.files` lists every file the machine has under the profile;
  `removed` entries are files in the current revision that the machine does
  not have (they carry the revision's digest). The pulled blobs are stored, so
  a commit can reference them directly.
- `Login` also has `integration_name: string | null`.
- Only the latest snapshot is kept. Unreferenced blobs older than 24 hours
  are pruned at startup, leaving time for pending uploads and previews.

## WebSocket frames

The plugin opens `/ws/client` with these headers:

| Header          | Value                                  |
| --------------- | -------------------------------------- |
| `Authorization` | `Bearer <client token>`                |
| `x-osb-sync`    | `1` when sync is enabled               |
| `x-osb-plugin`  | osbplugin version, for example `0.2.0` |
| `x-osb-access`  | `1` when the plugin applies access rules (0.2.2 and later) |

Each computer gets its own frame: skills it does not get are left out and
`mcp` holds the state of every server with a rule, as that computer sees it.
Settings frames go only to machines that sent `x-osb-sync: 1`. Login values also require `x-osb-sync-auth: 1`. A normal pull previews files only. Set `include_logins: true` for credentials, or `logins_only: true` to skip files.

```jsonc
// manager → client, on connect, after every commit, and on /api/clients/{id}/sync
{
  "type": "settings",
  "revision": 7,
  "patterns": ["opencode.json", "opencode.jsonc", "cli.json", "oh-my-opencode-slim.jsonc"],
  "files": [{ "path": "oh-my-opencode-slim.jsonc", "sha256": "…", "size": 1586 },
            { "path": "skills/improve-codebase-architecture/SKILL.md", "sha256": "…", "size": 2210,
              "skill": "improve-codebase-architecture" }],
  "credentials": [{ "id": "cred_…", "integrationID": "openrouter", "label": "OpenRouter",
                    "active": true, "value": { "type": "key", "key": "…" } }],
  "force": [],
  "mcp": { "cammcp": "hidden" }
}

// client → manager
{ "type": "settings_applied", "revision": 7, "error": null,
  "conflicts": [{ "path": "AGENTS.md", "sha256": "…", "size": 812 }] }
```

`error` is `null` or one of `apply_failed`, `blob_fetch_failed`,
`credentials_unavailable`, `credentials_failed`. Conflicted files are not an
error; the revision still counts as applied.

### Internal RPC

The manager calls these over the existing request/response frames. They are
not in the `/api/clients/{id}/rpc` allowlist, and the plugin refuses them with
`sync_disabled` unless sync is enabled.

| Method             | Params         | Result                                                                                   |
| ------------------ | -------------- | ---------------------------------------------------------------------------------------- |
| `sync.scan`        | `{ patterns }` | `{ files: [{ path, sha256, size }], skipped: [{ path, reason }] }`                       |
| `sync.read`        | `{ paths }`    | `{ files: [{ path, sha256, size, base64 }] }`                                            |
| `sync.credentials` | `{}`           | `{ credentials: [Credential & { integrationName }] }` or error `credentials_unavailable` |

`sync.scan` walks the config directory (skipping symlinks, `node_modules` and
`.git`, at most 16 levels and 20,000 entries) and returns files that match the
patterns and the path rules. Files over 1 MiB are `skipped` as `too_large`;
files past the 1000-file or 20 MiB limit as `limit`; at most 200 skipped
entries are listed. `sync.read` refuses paths that break the path rules and
omits files that are missing, symlinks or over 1 MiB. The manager reads
missing blobs with `sync.read` in batches of at most 1 MiB of file data and
gives `sync.*` calls the long (120 s) timeout.

## Storage on the manager

- The current snapshot, logins and client sync state live in DuckDB (`manager.duckdb`).
- File contents are content-addressed blobs in
  `<OSB_DATA_DIR>/blobs/<first two hex digits>/<sha256>`, written atomically
  and verified on read.
- `GET /api/sync/blobs/{sha256}` returns `application/octet-stream`; 404 when
  unknown. `POST /api/sync/clients/{id}/read` returns 404
  `File not found on the machine` when the machine does not have the file.

## Upgrading from 0.1

On first start, 0.2 moves the old settings snapshot into the current settings store: its
files become revision 1 with source `migration` and message
`Imported from settings revision <n>`, and its provider keys become
`cred_osb_<provider>` logins. The old `settings` table is then emptied and
`/api/settings` is gone.

0.1 plugins do not send `x-osb-sync`, so they receive no settings until they
are updated; the dashboard shows them without a plugin version. Restart
OpenCode after updating osbplugin.

On upgrading from 0.2.2, the manager keeps the newest snapshot, discards historical revisions, and converts the main configuration to strict JSON.
