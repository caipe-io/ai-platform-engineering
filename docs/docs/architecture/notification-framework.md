# Notification framework

CAIPE 1.4.0 adds event and preference contracts for the existing inbox.

## Event and preference contracts

- A typed platform event catalog defines categories, severity and defaults.
- A user's event override takes precedence over their category override, the administrator's event default, and the catalog fallback, in that order.
- Service degradation and recovery alerts default on. Ingestion, workflow, and agent events default off.
- Admins can change each platform event's default under **Admin → Platform configuration → Defaults**. App subscriptions require a personal opt-in.
- A `null` patch removes an override; unknown keys and non-boolean values are rejected.
- These contracts define preference resolution. Delivery through additional
  destinations is tracked in the [Notification Framework proposal](https://github.com/caipe-io/ai-platform-engineering/issues/2934).

## Solution architecture

![The platform catalog supplies defaults. Preference resolution checks the user's event override, then their category override, then the admin or catalog default.](/diagrams/notification-preferences.svg)

[Download editable Excalidraw](/diagrams/notification-preferences.excalidraw)

## Authenticated preference persistence

- `GET/PATCH /api/settings/notification-preferences` addresses the signed-in user only.
- Revision guards preserve concurrent edits, including first-document creation; persistent conflicts return 409.
- Existing settings remain intact and missing notification preferences inherit the effective platform defaults.

## Envelope and channel contracts

- Validate versioned metadata envelopes, bounded text, stable retry keys, and same-host relative destinations.
- Query strings and fragments are preserved. Conflicting `callbackUri` and legacy `href` values are rejected.
- Channel identifiers are contracts only; external delivery remains off until an adapter is installed and explicitly enabled.

## App registration and subscriptions

- Installed apps register 1–30 stable event types using their bound service account and `host.notifications` capability. Registration does not subscribe users.
- Users can subscribe, pause, select events/channels, and set quiet hours. App subscriptions and all external channels default off.
- Channel availability and enablement go through an adapter registry; missing integrations are unavailable.
- The host checks current app launch access. Resource-specific authorization remains the publisher responsibility pending resource-level CAS integration.

## Durable inbox queue

- Accepted jobs are durable before acknowledgement. Per-channel deliveries use deterministic keys, expiring leases, capped retries and expiry.
- Recheck current subscriptions and app launch access before delivery. Existing inbox entries remain readable.
- Only in-app delivery is implemented here. Missing external adapters fail explicitly. External adapters must honor the cancellation signal and use the delivery ID as an idempotency key where the provider supports it.
- `NOTIFICATION_EVENTS_ENABLED=false` stops workers and new queue acceptance. No NATS service is required.

## Trusted platform publishing

- Trusted backend producers use `POST /api/internal/notifications/events` with the configured internal publisher token. Keep this endpoint blocked at public ingress.
- Recipient subject/email must resolve to one canonical user record; mismatches are rejected.
- Direct publishing persists delivery jobs and reports failures explicitly. Publication failure must not fail the originating task.
- `NOTIFICATIONS_INTERNAL_TOKEN` enables the endpoint. Ingestion jobs and autonomous runs publish completion and failure events through it.
- In Helm, set `global.notifications.enabled` and `global.notifications.tokenSecret.name` to use the same existing Secret for the UI and publishers. Set `global.notifications.publisherUrl` when the internal UI service uses a custom URL.
- For Compose, pass the shared `NOTIFICATIONS_INTERNAL_TOKEN` and `NOTIFICATIONS_INTERNAL_URL` (the server-to-server UI base URL) through the existing environment file. Keep the endpoint private.
- Publication is best effort until the host accepts the event. The host deduplicates accepted deliveries by resource, run, event type, and recipient.
- Selecting `NOTIFICATIONS_TRANSPORT=jetstream` before its optional implementation is installed fails publication explicitly; it never falls back to direct delivery.

## Registered app publishing

- `POST /api/notifications` accepts registered event types from the installed, bound app service account.
- Canonical recipients, bounded request bodies and per-app/per-recipient quotas protect the queue.
- Successful queue acceptance returns 202; legacy unregistered app publishing retains its existing inbox response.
- Publishers remain responsible for resource-specific recipients until host resource-level CAS checks are integrated.

## Recipient-bound callback navigation

- Inbox links use an opaque recipient-bound marker. Sign-in returns to the exact destination, including query and anchor.
- Resolution checks owner, expiry and current app launch access. Markers grant no resource access.
- Resource-level CAS rechecks remain required before production for resource-backed events. Legacy direct links remain supported.

## Area preference shortcuts

- A reusable area toggle reads and updates the authenticated event preference API.
- Category choices and event defaults remain consistent with the shared catalog.
- Producer pages add their own area control independently. Full app/event delivery settings are a separate review unit.
