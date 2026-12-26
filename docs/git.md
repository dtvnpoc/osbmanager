# Git in sandboxes

**Sandboxes → Git** in the manager holds one git identity and a list of HTTPS
tokens that every sandbox uses. Enter a GitHub token once and `git clone`,
`pull` and `push` over HTTPS work in every sandbox, including new ones, with
no sign-in in each.

## What a sandbox gets

- `user.name` and `user.email`, written to `/run/osb/git-identity`, which the
  image's system config (`/etc/gitconfig`) includes. `git config --global`
  in a sandbox overrides it. Changes reach running sandboxes within a minute.
- `credential.helper=osb` in the system config: `git-credential-osb` asks the
  manager for the token when git needs one. Tokens are never written to disk
  in the sandbox and never appear in its environment.
- Only `https` requests for a listed host get a token. A host with a port
  (`git.example.org:8443`) must be listed with that port. With no username,
  git uses `x-access-token`, which GitHub and GitLab accept with a token.
- Without the manager (or for an unlisted host) the helper answers nothing and
  git falls back to its usual prompt or other helpers.

Sandboxes made from images older than this need **Update** first.

## Tokens

- Stored sealed with the manager's secret key (`OSB_SECRET_KEY` or
  `data/secret.key`), like provider logins.
- The admin API returns `has_token`, never the token. Saving a host without a
  token keeps the saved one; type a new one to replace it.
- Only a sandbox's own client token can read them. Computers enrolled with the
  device flow get 403 and keep their own git setup. Revoking a sandbox's
  client also cuts its access.
- Any program in a sandbox that can run the helper can read the tokens, the
  same as with a token typed into that sandbox. Prefer fine-grained tokens
  limited to the repositories you work on (for GitHub: Contents read and
  write).

## API

| Route | Auth | |
| --- | --- | --- |
| `GET /api/sandboxes/git` | admin session | `{ revision, name, email, credentials: [{ host, username, has_token }], updated_at }` |
| `PUT /api/sandboxes/git` | admin session | Saves `{ name, email, credentials: [{ host, username?, token? }] }`; answers like GET. |
| `GET /api/client/git` | sandbox client token | `{ revision, name, email, credentials: [{ host, username, token }] }`; 403 for other clients. |

Values may not contain control characters (they go into git's line-based
credential protocol and config files). At most 50 credentials; hosts are
lowercased names with an optional port.
