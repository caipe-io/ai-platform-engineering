# Subscription Settings

- The inbox provides a subscriptions view. Settings supports app-owned event types, channel choices, pause/resume and quiet hours.
- External adapters that are not installed/configured remain unavailable.
- Follow one source from **Knowledge Bases → Ingestion Sources**. The bell starts off for every source. Completion and failures, including partial indexing, go to followers who can still read the source's job metadata.
- Follow an agent in **Autonomous → My Tasks** to get completion and failure alerts for your own tasks on that agent. Conversation follow-ups are excluded.
- Follow opts you in for that resource. Saved event or category opt-outs and delivery controls still apply. Unfollow stops future alerts, including queued deliveries.
- **Settings → Notifications** links to the two areas where you manage these follows. Installed apps manage their own followed resources. The personal test endpoint is rate limited and uses the current account only.

Delivery gives a verified enabled account the same baseline `user` role as
sign-in. Administrator and custom app roles still require current identity-provider
role mappings. A cached administrator flag does not grant delivery access.
