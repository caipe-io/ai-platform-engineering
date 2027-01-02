# Agentic Apps

## Assistant connection guidance

- Admin → Platform configuration → Defaults → Assistant connection guidance: choose an installed assistant app, add up to five channel guides, preview, and explicitly save.
- Each guide has an enabled flag, button label, optional Webex logo, popup title, Markdown instructions, and an optional action label/URL. Without a logo, the button displays its label. Use the exact deployment-owned bot address in the text; no bot identity is hardcoded.
- Disabled/absent guides are hidden. The assistant reloads guidance when reopened. Chat and History appear in the assistant header.
- Click the guide button or logo to open its instructions. The popup stays open until closed with its close button or Escape. Markdown uses the existing sanitized renderer. Actions accept HTTPS URLs without credentials or local absolute paths.
- Records are stored per app in `agentic_app_connection_guidance`. Reads require app access; writes require platform configuration administration. Changing guidance does not provision a user, link an identity, or grant agent access.

Connection guidance administration uses `?editor=true` for reads under both the
admin UI and system-config gates, independent of launch-role restrictions.
Guidance GET/PUT exchanges a nullable `revision`; saves reject stale revisions
with 409 and the editor offers an explicit reload without overwriting an edit.
Published guidance omits the local Webex identity-link action when linking is
not configured. The editor retains it so operators can prepare configuration.
Load failures offer Retry, and opening instructions moves keyboard focus into
the panel; Escape and Close restore the trigger focus.

History rows display lightweight action controls on hover/focus. They perform
no app, agent, or conversation-detail reads until Rename, Share, or Archive is
requested. The requested row then uses the canonical app/agent/owner validation
before opening a dialog or mutating history; other rows remain unloaded.

## Assistant document attachments

An app that owns its chat stream can add `assistant-attachments-v1` to
`catalog.capabilities`. The host uses an authenticated GET on the declared
stream path through the existing app proxy. Add an exact GET entry for that
path in `access.policyActions` with `defaultEffect` set to `allow` and the
appropriate required scopes. Keep the POST policy for sending messages.
A POST-only policy denies discovery. New file submissions require successful
discovery. During a timeout or HTTP 5xx, explicit retries and edits of saved turns
can use the most recent validated limits for the same user, agent, conversation
and path for up to five minutes in the current tab. A denial or invalid policy
disables this fallback. Without known limits, retain the turn until discovery
recovers. An interrupted assistant reply is only treated as a permanent file
rejection when a structured rejection code or validation artifact survives.
The response describes the files
the app can read. For example, a text-only assistant could return

```json
{
  "maxFiles": 1,
  "formats": [
    { "extensions": ["txt"], "mimeType": "text/plain", "maxBytes": 131072 }
  ]
}
```

Use lowercase extensions without a dot. The host applies the declared limits
to file selection, drop, paste and sending. The runtime must independently
validate file contents and limits after authorization. For permanent file
errors return HTTP 400, 413, 415 or 422 with a short user-facing `error` and
a `code` of `FILES_NOT_SUPPORTED`, `ATTACHMENT_TOO_LARGE` or `INVALID_ATTACHMENT`.
The chat displays the explanation as plain text and suppresses retry for
that turn. Transient failures remain retryable. Apps without this capability
keep the standard composer. Standard chat sends UTF-8 JSON and YAML as plain
text using their original filenames. Apps that declare those formats receive
their advertised MIME types. File extensions also support platforms without a
MIME mapping. Known browser aliases are normalized, while conflicting types,
empty input, malformed UTF-8 and obvious signature mismatches are rejected
before sending. A signature check cannot validate an entire document.

For rolling upgrades, deploy message writers and readers before enabling the
capability. Older APIs may omit the rejection code. New readers also recognize
the plain-text rejection prefix on interrupted assistant turns. Clients that
predate both checks may still offer Retry until refreshed. If discovery fails,
retry file support in the composer. Queued files and Home drafts stay in
memory and remain subject to the current limits. Reloading discards drafts.
