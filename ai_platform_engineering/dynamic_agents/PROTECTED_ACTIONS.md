# Ownership-checked actions with mandatory approval

Use `protected_actions` in saved agent YAML or the agent configuration API to
expose app/MCP mutations through one shared gate. No new editor controls are
required. Seed loading and native Harness publication preserve the policy.

```mermaid
sequenceDiagram
    participant User
    participant Gate as Protected action
    participant Provider as Installed app or MCP
    Gate->>Provider: Prepare exact arguments with current caller bearer
    Provider-->>Gate: Live owned target, bound request ID, expiry
    Gate->>Gate: Verify caller, arguments, ownership rules; checkpoint plan
    Gate-->>User: Approve or reject verified target
    User->>Gate: Explicit decision for displayed card
    Gate->>Provider: Confirm original request with current caller bearer
    Provider->>Provider: Recheck caller, ownership, expiry; consume request once
    Provider-->>Gate: Accepted target or denial
```

## Configure an action

```yaml
protected_actions:
  - name: restart_resource
    description: Restart this owned resource? Active work will be interrupted.
    parameters:
      type: object
      properties:
        resource_id: {type: string}
      required: [resource_id]
      additionalProperties: false
    transport:
      kind: app
      app_id: example
      path: /api/action
    ownership:
      rules:
        - {resource_key: OwnerEmail, claim: email}
        - {resource_key: OwnerId, claim: uid}
```

- Tool arguments contain only the configured resource/action parameters.
  Schemas must be inline JSON object schemas without `$ref`/`$dynamicRef`.
- App destinations are fixed at configuration time under the trusted
  `AUTHZ_SERVICE_URL` origin and the installed app proxy. Install/access policy,
  the exact POST path and required app scopes still apply.
- Ownership rules compare exact live resource attributes to claims from the
  **current cryptographically verified bearer**. Chat text, user-context headers
  and tool arguments are never identity evidence.
- At least one configured owner attribute must exist. Every configured attribute
  present must match; missing claims, conflicting owners and non-string values
  deny. Keys and values are case sensitive. Wildcard, substring, list and team
  matching are unsupported.
- A canonical user-ID claim is preferable. Explicit
  `{resource_key: OwnerId, claim: email, email_domain: example.com}` maps the
  email local part only for that exact domain. Use it only when the IdP guarantees
  the mapping. No automatic domain inference or alias stripping occurs.
- `ownership` can be omitted to delegate to the backend's canonical ownership
  policy. Configured runtime rules only narrow that authority; backend access
  checks always apply, and the provider must enforce the same ownership policy
  again at confirmation against live state.
- `interrupt_on: false` cannot disable these intrinsic gates. Per-turn
  `config_override.protected_actions` changes are rejected. Saved-policy changes
  go through the existing agent-edit authorization and native publication path.

## MCP transport

Replace `transport` above with:

```yaml
transport:
  kind: mcp
  server_id: primary
  prepare_tool: prepare_action
  confirm_tool: confirm_action
```

- Allow both protocol tools in `allowed_tools.primary`. Existing MCP server and
  agent permissions remain authoritative. A server-wide allowlist is supported.
- The runtime removes those raw prepare/confirm tools from the model's tool set
  and exposes only `restart_resource`. Collisions and missing grants fail closed.
- Each operation builds a fresh connection from the registered server and the
  current caller token, including signed agent context through the canonical
  MCP client. Credentials are not checkpointed. No mutation retry is added.
- HTTP/SSE servers with no credential sources or only caller-token header sources
  are supported. Stdio and shared/provider credential sources are rejected for
  this contract because they do not establish the required bearer identity.
- MCP results must use `structuredContent`; text-only results and `isError`
  responses cannot establish ownership or acceptance.

## Provider contract

Generic app requests use the existing `{success: true, data: ...}` HTTP envelope.
MCP tools return the same `data` object directly as `structuredContent`.

| Operation | App POST body | MCP tool arguments |
|---|---|---|
| Read-only prepare | `{kind: "prepare", action, arguments, ownership}` | `{action, arguments, ownership}` |
| Approved confirm | `{kind: "confirm", action, requestId}` | `{action, requestId}` |

Prepare returns:

```json
{
  "action": "restart_resource",
  "arguments": {"resource_id": "example-resource"},
  "requestId": "example-single-use-request",
  "expiresAt": "2030-01-01T00:02:00Z",
  "target": {"resourceId": "example-resource", "namespace": "primary"},
  "ownershipVerified": true,
  "ownershipConditions": {"OwnerEmail": "test-user@example.com", "OwnerId": "test-user"},
  "ownershipAttributes": {"OwnerEmail": "test-user@example.com", "OwnerId": "test-user"}
}
```

- The timestamp above illustrates the format; return a short, real expiry.
- `ownership` is an immutable map of configured resource keys to expected values
  resolved from verified caller claims, or `null` for backend-only policy. Missing
  claims become `null` values, which cannot match a present attribute. Prepare
  must bind and echo this exact map as `ownershipConditions`; the gate rejects a
  missing or changed map. Store it with the request and recheck against live
  attributes during confirm. Python providers can reuse
  `services.protected_action_models.check_ownership_conditions` for the exact
  all-present matching semantics.
- Submitted conditions only narrow the provider's canonical authorization. They
  are not independent ownership evidence: providers must validate the caller and
  enforce their own ownership policy even if a direct client omits or changes them.
- Prepare must authenticate the caller, resolve live resource state, verify
  ownership and access, and bind the complete arguments, action and target to
  that caller's request. It must not mutate the resource.
- `ownershipVerified` is a statement from the trusted provider, not a model field.
  Runtime `ownership` rules additionally require `ownershipAttributes` read from
  the resource. Providers must reject ambiguous/duplicate owner attributes.
- Confirm accepts only the saved request. Authenticate again and recheck live
  ownership, the bound ownership conditions, allowed scope, resource state and
  expiry immediately before mutation.
  Consume the request atomically before dispatch, including across replicas;
  restarts must preserve consumption or invalidate outstanding requests.
- A successful confirm returns
  `{status: "accepted", requestId, target}` with the **exact prepared target**.
  The gate reports acceptance separately from actual completion/recovery.
- Do not return bearer tokens or secrets in plans, public target metadata or errors.
- A prompt or a `requiresApproval` metadata flag cannot retrofit this contract
  onto a raw write tool. Add a conforming provider or an explicit typed adapter.
  Backend enforcement remains necessary for callers outside this runtime.

## Approval and resume guarantees

- The shared gate checkpoints the verified public plan, without bearer credentials.
  Resume reuses the original plan; it never silently prepares another request.
- A checkpointed nonce binds the card to its caller, configuration, tool,
  arguments, target, expiry and backend request. Reused backend IDs cannot reuse
  an old card. Only approve/reject decisions are accepted; edits, malformed JSON,
  batched decisions, wrong tools and stale or missing card IDs fail closed.
- The standard chat UI supplies `interrupt_id`. The runtime builds the approval
  receipt from the trusted checkpoint and addresses only that native LangGraph
  interrupt. Parallel and nested actions receive separate approvals.
- Expired plans and configuration changes cannot be confirmed. The current bearer
  is verified again after approval; configured claim mappings are rechecked.
- Timeouts, ownership changes, denials and ambiguous confirmation results never
  trigger automatic retries or new preparation. Check live state before a new
  user-approved attempt. Providers must independently fence replayed confirms.
- Supports Dynamic Agents and the Harness Engine native Deep Agents adapter.
  Other SDK runtimes must implement equivalent enforcement before opting in.

## EC2: first adapter

- `builtin_tools.ec2_reboot.enabled: true` remains the opt-in and exposes
  `reboot_ec2_instance(profile, region, instance_id)`.
- `services/ec2_reboot.py` only adapts the EC2 app's existing prepare/confirm
  payloads and validates its AWS target. The shared gate owns approval and resume.
- The EC2 app owns configurable tag/claim mappings, profile restrictions and IAM.
  Dashboard and SRE calls use that same canonical backend; no tag names or AWS
  credentials are added to the runtime. Enable the app route and dedicated roles
  independently. App confirmation expires after two minutes.
- Disable the tool and the app's mutation route to roll back. Do not fall back to
  an unguarded AWS, shell or SSM mutation when verification fails.

Regression assertions: `RUN-04.01` (EC2) and `RUN-04.02` (generic app/MCP).
Graph and HTTP/MCP tests use fake providers; live acceptance requires a separately
authorized disposable resource and the provider's own ownership/IAM test evidence.
