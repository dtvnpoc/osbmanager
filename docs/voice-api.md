# OpenCode 2.6.7 voice API audit

| Native route | Behavior |
| --- | --- |
| `GET /api/experimental/voice/models` | Authenticated, location-scoped catalog of voice models, transports and credential availability. |
| `POST /api/experimental/voice/session` | Authenticated, location-scoped broker. Accepts `model`, optional provider `session` settings, and a `transport` request. Returns a provider WebSocket descriptor or WebRTC SDP answer. |

There is no OpenCode chat session ID in the broker's request schema, and no OpenCode voice WebSocket or close route in the 2.6.7 OpenAPI snapshot. The `session` object is provider configuration, not chat authorization. For example, the OpenAI Realtime WebSocket adapter requests a client secret from the configured provider's `/realtime/client_secrets` endpoint, then returns the provider's URL, token and expiry. The broker is not in the media path after setup. The upstream `realtime.auth: "direct"` mode instead returns the configured provider key in the descriptor; do not hand that descriptor to OSB chat clients or treat its reported expiry as an ephemeral credential.

## Isolated check

Ran a password-protected OpenCode 2.6.7 server with a loopback-only OpenAI-compatible WebSocket fixture. The provider key and provider token were synthetic, and no microphone, speech provider, audio or production credentials were used.

- Both native endpoints returned `401` for missing or wrong server credentials, with no provider setup request. The authenticated model list returned `200`; missing provider credentials returned `503`, and unsupported models and transports returned `400`.
- The broker authenticated to the fixture and requested a 60-second client secret. The response carried the fixture token, not the provider key. A nonexistent OpenCode session ID inside provider settings was forwarded; the corresponding chat remained `404` before and after setup. This confirms there is **no native chat-session binding**, not that a binding check was bypassed.
- The fixture WebSocket rejected missing credentials and the OpenCode HTTP credential with `401`, accepted the fixture token, and observed close code `1000` with zero remaining sockets after client disconnect. The OpenCode broker remained healthy. Token expiry, reuse and revocation are provider policy; closing a socket is not evidence of token revocation. Real-provider and WebRTC teardown were not tested.

## Implications for OSB chat

Keep the user's explicit Start/Stop action and bind any future voice controller to the selected OSB client, session and connection lifetime. On stop, session switch, unmount or loss of connection, close the transport and stop microphone tracks rather than relying on expiration. The native broker does not do this for OSB. Do not persist provider credentials, SDP or ephemeral tokens in chat or logs. The connection test below exercises the controller without capture, playback or media relay.

## OSB Start/Stop connection test

The controls are off by default. Build the UI with `VITE_OSB_VOICE_TEST=1` for the isolated fixture, and set `OSB_VOICE_TEST_MODEL` and `OSB_VOICE_TEST_URL` in the enrolled plugin host's process environment. The URL must be the fixture's exact `ws://127.0.0.1:<port>/…` endpoint. This is not a production voice configuration.

The admin-authenticated `/ws/ui/voice` route creates a single-use ticket bound to the selected client, control generation, and `/ws/client/voice`. The plugin resolves the selected chat before invoking OpenCode and checks the returned provider URL against the configured fixture. The provider credential stays on the plugin host. Only fixed status messages cross the relay; provider payloads and all browser application input after Start are not forwarded. Voice setup is blocked in generic API passthrough because native direct mode can return a provider key.

The isolated Edge harness observed zero broker calls before Start or after an invalid admin or unknown chat request. Explicit Stop and switching chats each closed the provider socket; switching did not auto-start another. The fixture's provider key, short-lived tokens, and injected provider frame never appeared in browser WebSocket frames. The controls fit at 390px. No audio or real-provider sessions were tested.
