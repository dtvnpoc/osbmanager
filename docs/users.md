# Users and permissions

The manager has users. An **admin** can do everything, including managing
users on the **Users** page. A **member** reaches only what an admin granted.

The admin from before users existed (`OSB_ADMIN_EMAIL`, or the one created at
first setup) becomes the first admin; anyone signed in stays signed in.

## What a member can be given

| Permission | Allows |
| --- | --- |
| Clients: all, or a list | See and use those computers: sessions, terminal, files, events |
| Sandboxes: all, or a list | Start, stop, recreate, delete and open VS Code for those sandboxes (and use each one's client) |
| Create sandboxes | Create sandboxes; the creator then manages them |
| Connect computers | Make setup codes and allow computers on the sign-in page |
| Settings sync | Shared config, skills, logins, and pushes to the clients they reach |
| OpenCode apps | Pair OpenCode apps; an app sees only that member's clients |

A member also reaches what they brought in themselves: computers enrolled with
their setup code or approval (they may also revoke those), and sandboxes they
created.

Admin only: users, webhooks, the shared VS Code and git profiles, and a
sandbox's Docker-in-Docker switch.

## When access changes

Every request checks the user's access in the database, so a change applies
at once. Open pages hear about it right away: a page that lost a client
reloads its list, and VS Code tabs for a sandbox the user lost stop working
within 15 seconds. Disabling a user ends their sessions and revokes their
OpenCode apps. There is always at least one enabled admin.

## API

- `GET /api/me`: the signed-in user and `can` flags for the UI.
- `GET|POST /api/users`, `PATCH|DELETE /api/users/{id}`: admins only.
  `permissions` is `{ clients, sandboxes, sandbox_create, connect, settings, apps }`,
  where `clients`/`sandboxes` are `"all"` or a list of ids.
- `PUT /api/me/password` `{ current, password }`: any user; their other sessions end.
