# Agent Requested Alerts

- `POST /api/notifications/agent-events` accepts only a signed-in user and a saved chat they own. Shared/admin-audit access and service accounts are rejected.
- Turn on **Notify me** in a saved chat to receive alerts for the chat. Explicit event opt-outs and channel settings still apply.
- The web client submits completion, error, and input-required events it observes. An assigned agent tool can also publish a user-delegated event.
- Event types: `input_required`, `completed`, `failed`. Recipient, content, callback, channels and destinations are host-controlled.
- Stable caller event IDs deduplicate retries; quota and subscription checks apply. An alert does not pause, resume or approve agent execution.
- Platform MCP transport/tool exposure remains in #2866 and requires explicit assignment to agents.
