# Phone notifications

The official OpenCode apps (iOS and Android) can get push notifications through
the manager. The manager sends them itself, so the computers need no notify
plugin and no config change. The code is in `src/push.rs`.

## How the apps register

- **Android, and newer apps,** use OpenCode's push API on the unified API:
  - `GET /api/experimental/push`
  - `PUT|PATCH|DELETE /api/experimental/push/device/:id`
  - `PUT|DELETE /api/experimental/push/device/:id/session/:sessionID` mutes or unmutes one session.

  The phone sends a relay callback URL and a P-256 public key. The manager
  answers with its own key, then posts encrypted messages in the
  `specs/v2/push.md` format:
  - `permission` and `form` (attention), each sent once per request;
  - `turn` when the whole session tree is done or failed, with an excerpt of the last reply;
  - a silent `clear` when a request is answered elsewhere, or when a new run starts.

  The level is per phone: `all`, `attention` or `none`.
- **iOS (notify-plugin protocol):**
  - The manager adds a virtual `opencode-notify-callback` entry to
    `GET /api/plugin` and answers `POST /api/rpc/mobile-notifications/pair`.
  - Prompts carrying `metadata.notification.callbackURL` (and session PATCHes
    with `notification.always`) are remembered, and still forwarded to the computer.
  - When that run ends, the manager posts `{title, body, sessionID, status}` sealed
    for the phone. iOS callbacks must point at the official relay.

## Security

- Phones belong to the app device (and so to the manager user) that registered
  them. A phone only gets notifications for computers its user may reach.
- Shared secrets are sealed in the vault. A relay answer of 404 or 410 forgets
  the phone.
- Callbacks must be https, with no credentials, query or fragment. Redirects
  are not followed.
- Encryption: HKDF-SHA256 (salt = device id or iOS ref, info =
  `OpenCode mobile notifications v2`), then AES-256-GCM with AAD `<info>:<id>`.
  The box is base64(nonce ‖ ciphertext ‖ tag).

## Requirements

The status feed must work on the computer. On OpenCode 2.7 that needs OSB
plugin 0.2.127 or later (older plugins asked for `session.updated`, which 2.7
rejects, and sent no status at all).

## Testing

Debug builds accept `OSB_TEST_PUSH_HTTP=1`, which allows `http://127.0.0.1`
callbacks so a fake relay can stand in. The end-to-end check is
`/tmp/opencode/push/e2e.mjs`.
