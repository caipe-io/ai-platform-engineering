# Webex bot

The bot resolves linked users and invokes the existing BFF chat stream with
on-behalf-of user tokens. Room/DM policy and thread ownership run before dispatch.

## Thread feedback

Set `WEBEX_FEEDBACK_HINT_ENABLED=true` on the bot to show correction instructions
on direct and group replies. The hint is off by default. Linked users can still
submit signed corrections when the hint is hidden.

- Reply in the thread containing the bot's answer with `correction: <details>`
  or `👎 <details>`. In a group space, mention the bot before the command.
- Feedback uses the linked user's identity and requires `WEBEX_LINK_HMAC_SECRET`
  (at least 32 bytes) on the bot and BFF. The bot confirms whether it saved the
  correction or queued it for the agent owner. The correction stays out of chat history.
- Space suggestions require an active route with **Draft suggestions from written
  Webex corrections** enabled. Approved instructions apply to later requests on
  the same bot, space, and agent route.

## Feedback cards

Set `WEBEX_FEEDBACK_CARDS_ENABLED=true` on the WDM bot to post a rating card
after a saved, completed answer. The default is off. Deploy the matching feedback
API first and configure the signing key described above. In Helm, set
`webex-bot.config.WEBEX_FEEDBACK_CARDS_ENABLED` to `"true"`.

Linked users can rate a reply for 30 days. A new vote replaces their previous
rating. The bot acknowledges votes in direct messages and stays silent in spaces.
Written corrections remain available. Native message reactions are separate.

## Native app assistants

- Apps must opt into the Webex client in their assistant manifest. Unsupported
  native assistants are omitted from bot discovery and rejected at invocation.
- Configure `WEBEX_LINK_HMAC_SECRET` (at least 32 bytes) on bot and BFF, alongside
  the existing OBO client credentials. Do not log either secret or the user token.
- The bot signs the trusted room/thread context and exact outgoing JSON bytes.
  Missing configuration leaves Dynamic Agents requests unchanged; native
  dispatch fails closed until both sides are configured.
- Native apps independently verify the host's short-lived assistant proof and
  retain their own data permissions. Group support is a separate app capability.
- Existing AG-UI rendering, message size/edit limits and thread IDs are retained.
- Configure new-thread agent selection through the existing route/DM preference.
  Existing threads remain pinned until an explicit, backed-up migration updates
  their stored agent/thread-owner metadata and clears the in-memory owner cache.

The complete gateway/app contract is in `ui/app-sdk/README.md`.

For routing, identity linking, and deployment configuration, see the
[integration guide](../../../docs/docs/integrations/webex-bot.md).

## Reply limits

- `WEBEX_MESSAGE_MAX_EDITS`: 1–20 edits per message; defaults to 10. One edit is
  reserved for completion or errors. Use 20 only with a confirmed higher API limit.
- `CAIPE_UI_BASE_URL`: public browser URL for full-response links; falls back to
  `WEBEX_LINKING_BASE_URL`. Example: `https://chat.example.com`.
- `APP_NAME`: deployment name used in reply footers and link labels.

Streaming updates require 240 new characters and a one-second interval. Replies
fit within 7,439 UTF-8 bytes, including the footer. Oversized replies keep the
original text prefix, reserving at least 100 bytes for the link and expanding that
reservation to fit the actual URL. No model call is made for truncation.

New successful turns persist full user/assistant text through the existing
OBO-authenticated messages API. A truncated reply links to `/chat/<conversation-id>`
only after that write succeeds. Existing conversation permissions still apply;
Webex space membership does not grant browser access. Older metadata-only turns
are not backfilled. Missing/invalid public URLs or failed writes produce an
explicit link-unavailable notice.

## Optional Harness Gateway transport

- Set `WEBEX_HARNESS_GATEWAY_ENABLED=true` to admit Engine runs and subscribe
  to replayable AG-UI events through the BFF at `CAIPE_API_URL`.
- Default: `false`, independent of Slack's setting. Applies to all bot identities
  in this Webex process; existing room/user policies and OBO identity still apply.
- Requires BFF Harness Engine configuration and an Engine-enabled agent.
  Native/app bindings keep the existing signed BFF dispatch; this switch does
  not migrate threads. Permission failures never fall back to another runtime.
- Reuses `slack_bot/utils/harness_gateway.py`, already included in the Webex image.

See the [transport contract](../../../docs/docs/integrations/bot-harness-gateway.md)
for deployment settings and restart limitations.

## Linking completion feedback

- Bot-issued SSO links carry the configured bot ID; the OAuth start route signs it into the existing ten-minute state cookie. The verified callback notifies that bot's DM using the authenticated Webex profile's person ID, never a room/person supplied in a URL.
- App connection actions may append a local `return_to` path to `/api/auth/webex-link/start`; it is signed with the OAuth state and offered as a return action on the completion screen. External URLs, API paths, and encoded redirect tricks are rejected.
- The account screen reloads saved identity state without HTTP caching and gives the next step to retry a DM. Identity linked does not imply agent access granted.
- Confirmation delivery uses the existing bot-admin service credentials and notification scope. A delivery failure shows a warning but does not undo a saved link.
- The reported unsaved-setting behavior was not reproduced against a live deployment here. Tests check awaited save, error classification, stale UI state, and retry paths; deployment validation should also reload settings in a fresh browser session.
