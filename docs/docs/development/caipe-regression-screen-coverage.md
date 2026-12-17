---
sidebar_position: 8
title: Screen, API and Detailed Case Coverage
description: Maintained route and API-family inventory, numbered assertions, negative dimensions and source-drift validation.
---

# Screen, API and Detailed Case Coverage

Use this inventory with the [feature matrix](./caipe-regression-suite.md). A feature
row can contain multiple assertions: its ID is a stable group, not evidence of a
single completed E2E test. Expand groups into maintained assertion records and
report each applicable runtime/persona/provider/context separately.

## Source inventory gate

```bash
node scripts/validate-regression-inventory.mjs
node --test scripts/validate-regression-inventory.test.mjs
```

CI compares the tables below with current `ui/src/app/**/page.tsx` routes and
`ui/src/app/api/**/route.ts` top-level families. It rejects missing/stale entries,
duplicate IDs/routes and references to undefined feature cases. This is a **plan
completeness check**, not execution evidence. It does not inspect every API method,
catch-all destination, backend-only endpoint or installed app's own repository.

For every release, enumerate those children from the candidate source and API
contracts, map each changed behavior to assertions, and record unresolved mappings.
A new handler inside an existing family still requires review even if this gate
passes. Record actual enabled profiles, inherited settings, roles and app versions.
Optional controls absent by design receive an explicit NOT_APPLICABLE reason;
missing prerequisites for enabled controls are BLOCKED.

## Required personas and expansion

- Fixture owner/admin; independent shared-team ordinary user; outside-team user.
- Anonymous and invalid/expired session; scoped machine identity where enabled.
- Additional organization only for isolated, authorized cross-organization tests.
- Declared supported browsers and desktop/narrow viewport; use the user's chosen
  real browser sessions for live acceptance and label automated engines accurately.
- Each runtime, model/provider, source/document type and bot destination/context
  required by the feature matrix. One member cannot substitute for an outsider.

## Page route inventory

Keep existing SCR IDs when paths persist. Verify navigation, direct URL, reload,
back/forward, loading/empty/error states, keyboard focus and direct API enforcement
for every applicable row. Each row maps to feature cases plus the dimensions below.

| ID | Route | Feature cases | Positive assertion | Negative assertion |
|---|---|---|---|---|
| SCR-001 | `/` | SET-01, SET-03, DEP-01, UX-01, MCP-06 | Correct enabled home cards and navigation | Anonymous and disabled capabilities disclose no privileged data |
| SCR-002 | `/admin` | RBAC-01, SET-02, OBS-01 | Permitted category and default destination load | Ordinary users cannot invoke privileged mutation APIs |
| SCR-003 | `/agent-builder` | AGT-05 | Create, validate, run, cancel and save an owned definition | Invalid schema or foreign agent/tool cannot execute |
| SCR-004 | `/agent-builder/history` | AGT-05 | Owned history and rerun retain inputs | Foreign/missing run cannot disclose inputs |
| SCR-006 | `/apps` | APP-01, APP-03 | Installed permitted applications launch | Hidden/disabled/uninstalled entries follow direct-access policy |
| SCR-011 | `/apps/embed/[appId]` | APP-01, APP-05 | Frame context, navigation and scoped requests work | Foreign app tokens and unsafe targets are denied |
| SCR-012 | `/chat` | CHAT-01, SET-01, UX-01, MCP-05, MCP-06 | Accessible default agent and new/resumed chat work | Missing default and removed agent recover safely |
| SCR-013 | `/chat/[uuid]` | CHAT-01, CHAT-02, CHAT-03, CHAT-04, CHAT-05, CHAT-06, CHAT-07, MCP-05, MCP-06, OBS-03 | Owner and shared reader/writer receive intended capabilities. Eligible web chats show the proposed prompt diff and decision controls inline. Thumbs down opens a single short form with optional correction text | Revoked/foreign readers cannot replay or mutate. A stale proposal or direct bearer approval cannot change the agent |
| SCR-014 | `/credentials` | CRED-01, CRED-02, CRED-03, CRED-04 | Owned secrets and connections have correct lifecycle | Foreign credentials and callback forgery disclose no secret |
| SCR-015 | `/dynamic-agents` | AGT-01, AGT-02, AGT-03, AGT-04 | Owned agent lifecycle and real execution work. Loading placeholders match the selected view and card size | Viewer/outsider and invalid bindings cannot mutate or execute |
| SCR-016 | `/insights` | OBS-03 | Permitted aggregates and ranges match fixture events | Raw foreign activity and privileged aggregates remain private |
| SCR-017 | `/knowledge-bases` | KB-01, KB-04 | Redirect to the first permitted enabled knowledge view | No-access and disabled features do not leak gated navigation |
| SCR-018 | `/knowledge-bases/graph` | KB-04 | Query, expand, reset and deep-link allowed entities | Disabled graph, foreign entities and malformed IDs fail safely |
| SCR-019 | `/knowledge-bases/ingest` | KB-01, KB-03, KB-05 | Create, monitor, retry and delete a marker source | Search-only users, invalid credentials and duplicates cannot bypass policy |
| SCR-020 | `/knowledge-bases/mcp-tools` | KB-02 | Create and actually call an allowed search tool | Revoked or foreign tool calls are denied |
| SCR-021 | `/knowledge-bases/search` | KB-06 | Scoped search, citations and source opening work | Revoked/deleted sources and malformed filters reveal no content |
| SCR-022 | `/login` | SEC-01, SEC-03 | Real SSO and safe callback return to requested route | External callback, stale state and forged identity cannot authenticate |
| SCR-023 | `/logout` | SEC-01 | Session clears across UI, API and stale tabs | Back navigation and replay cannot restore revoked access |
| SCR-024 | `/projects` | APP-06 | Project compatibility entry resolves through installed app contract | Unavailable app and foreign project fail safely |
| SCR-029 | `/schedules` | WF-04, AUTO-03, MCP-06 | Create, validate, observe one invocation, disable and delete. The Helper points to the Schedules item in application navigation | Foreign owner, invalid timezone and revoked identity cannot execute. A hidden Schedules link cannot be spotlighted |
| SCR-030 | `/skills` | SKL-01, SKL-02 | Discover, filter, preview and install allowed skill | Private/foreign and flagged packages cannot install |
| SCR-031 | `/skills/editor` | SKL-01, SKL-03 | Legacy editor resolves to owned workspace | Crafted query and foreign ID cannot edit |
| SCR-032 | `/skills/gateway` | SKL-03 | Configured source discovery and permitted installs work | Unsafe/disallowed sources and non-admin changes are denied |
| SCR-033 | `/skills/scan-history` | SKL-03 | Owned scan status/findings/report links agree | Foreign scans and scanner errors do not leak content |
| SCR-034 | `/skills/workspace/[id]` | SKL-01, SKL-02, SKL-03 | Files, tools, versions, scan and unsaved edits work | Built-in/foreign edits, traversal and stale saves fail safely |
| SCR-035 | `/unauthorized` | SEC-01, RBAC-01 | Stable denial and safe support navigation | No privileged details; denied APIs remain denied |
| SCR-036 | `/workflows` | WF-01, WF-02, WF-03, WF-05 | Owned definition and sharing lifecycle persist | Viewer/outsider and invalid steps cannot mutate/run |
| SCR-037 | `/workflows/run/[id]` | WF-01, WF-02, WF-03, WF-05 | Actual inputs, step handoffs, history and cancellation work | Foreign/disabled workflow and stale permissions cannot execute |
| SCR-038 | `/admin/[...path]` | RBAC-01, SET-02, IDN-01, IDN-02, SVC-01, POL-01, KB-05, OBS-03, MCP-06 | Every registered admin destination and subview deep-links, including the Feedback and Statistics filters. Defaults saves and reloads the Winter Holidays snow effect. In Migrations, confirm KB-05.02 appears as a manual update, stays out of bulk previews and Apply all, and shows saved verification in completed history after reload | Unknown destinations and privileged direct API requests are denied |
| SCR-039 | `/agentic-app-routes/[appId]/[...path]` | APP-03, APP-05, APP-06 | Owned host route resolves to installed app with query state | Route collision, disabled app and traversal cannot bypass gateway |
| SCR-040 | `/apps/[appId]/[[...path]]` | APP-01, APP-02, APP-06, SET-01, SET-02 | Each installed app virtual route survives refresh/back; sidebar disclosure follows APP-01.01 | Unauthorized nested route and foreign resource ID fail safely |
| SCR-041 | `/autonomous` | AUTO-01, AUTO-02, AUTO-03, AUTO-04 | Owned tasks/triggers/runs and direct pause/resume work; concurrent edits preserve the latest pause | Foreign task, invalid webhook and disabled automation cannot run |
| SCR-042 | `/chat/webhooks/[taskId]` | AUTO-02, AUTO-04 | Authorized webhook conversation preserves task identity | Missing/foreign task or run does not disclose history |
| SCR-043 | `/credentials/[section]` | CRED-04, IDN-03 | Supported connection sections deep-link and preserve state | Unknown section, expired state and foreign identity cannot connect |
| SCR-044 | `/knowledge-bases/collections` | KB-04, KB-06, POL-02 | Permitted collections, details and publication state work | Foreign/private collection and stale approval cannot publish/search |
| SCR-045 | `/knowledge-bases/ingestion-sources` | KB-03, KB-05 | Per-source status, incremental ingest and retry work | Foreign source, invalid connector and partial failure stay visible |
| SCR-046 | `/native-extensions/[extensionId]/[[...path]]` | APP-04, APP-05, APP-06 | Trusted native entry receives correct host props/routes | Missing/mismatched module and disabled installation fail safely |
| SCR-047 | `/settings` | SET-01, SET-02 | Personal defaults and accessible platform sections load | Foreign preferences and non-admin platform changes are denied |
| SCR-048 | `/settings/[section]` | SET-01, SET-02, NOTIF-01, MCP-06 | Each registered section deep-links and autosaves correctly. Appearance saves the personal Winter Holidays override. Connect provides browser OAuth setup | Unknown section, failed save and View as cannot persist unauthorized state. Connect shows unavailable when external OAuth is disabled |

| SCR-049 | `/platform/connect` | MCP-06 | The previous connect URL forwards to Settings → Connect | The redirect preserves the deployment's existing authorization checks |

| SCR-050 | `/platform/changes/[id]` | MCP-06 | The proposing user can review the diff with the Helper disabled | Another user cannot view or decide the change |
| SCR-051 | `/dynamic-agents/suggestions` | OBS-03, SLACK-01, WEBEX-01, NOTIF-01, MCP-06 | Agent owners review feedback, edit a suggestion, confirm channel or space guidance, dismiss it or open a separate global diff | Foreign users, changed bindings and stale reviews cannot apply edits |

Historical SCR-005, SCR-007 through SCR-010 and SCR-025 through SCR-028 referred
to former host-owned app/project routes. Their IDs are reserved; do not reuse
them. Verify their candidate-supported redirects or documented removal through
APP-06 and the app-owned cases, rather than pretending removed pages still exist.
SCR-013 and MCP-06.02 cover the inline review.

## API-family inventory

For each family, inventory every current handler and exported method during run
planning, including internal/test/admin endpoints. Exercise allowed requests and
anonymous, foreign-resource, revoked-access and invalid-input denial as applicable;
verify persisted state, audit, pagination, retry and cleanup. Do not treat all
methods as equivalent because they share a URL. Internal/test routes must meet
their deployment exposure policy, including being unavailable when disabled.

| ID | API family | Feature cases |
|---|---|---|
| APIF-001 | `/api/[...path]` | APP-05, APP-06, SEC-03 |
| APIF-002 | `/api/_test` | SEC-03, RBAC-01 |
| APIF-003 | `/api/access` | FGA-01, RBAC-01 |
| APIF-004 | `/api/admin` | RBAC-01, IDN-01, IDN-02, SET-02, SVC-01, POL-01, OBS-02, KB-05, OBS-03, MCP-06 |
| APIF-005 | `/api/agentic-apps` | APP-01, APP-03, APP-05 |
| APIF-006 | `/api/ai` | AGT-05, MODEL-01 |
| APIF-007 | `/api/audit` | OBS-02 |
| APIF-008 | `/api/auth` | SEC-01, SEC-03, IDN-03 |
| APIF-009 | `/api/authz` | FGA-01, RBAC-01 |
| APIF-010 | `/api/autonomous` | AUTO-01, AUTO-02, AUTO-03, AUTO-04 |
| APIF-011 | `/api/catalog-api-keys` | SKL-04 |
| APIF-012 | `/api/changelog` | SET-02, QUAL-01 |
| APIF-013 | `/api/chat` | CHAT-01, CHAT-02, CHAT-03, CHAT-04, CHAT-05, CHAT-06, CHAT-07, RUN-01, RUN-02, RUN-03, RUN-04 |
| APIF-014 | `/api/config` | SET-01, SET-02 |
| APIF-015 | `/api/credentials` | CRED-01, CRED-02, CRED-03, CRED-04 |
| APIF-016 | `/api/dynamic-agents` | AGT-01, AGT-02, AGT-03, AGT-04, PROFILE-01, SLACK-01, WEBEX-01, OBS-03 |
| APIF-017 | `/api/feedback` | OBS-03, SLACK-01, WEBEX-01 |
| APIF-018 | `/api/files` | SEC-04, CHAT-06 |
| APIF-019 | `/api/harness-engine` | RUN-01, RUN-02, RUN-03, RUN-04, RUN-05, RUN-06, ROUTE-01 |
| APIF-020 | `/api/health` | DEP-01, OBS-01 |
| APIF-021 | `/api/integrations` | INT-01, SLACK-01, WEBEX-01 |
| APIF-022 | `/api/internal` | SEC-03, SVC-02, APP-05 |
| APIF-023 | `/api/llm-models` | MODEL-01 |
| APIF-024 | `/api/mcp-servers` | MCP-01, MCP-02, MCP-03, MCP-04, MCP-05 |
| APIF-025 | `/api/native-extensions` | APP-04, APP-05 |
| APIF-026 | `/api/notifications` | NOTIF-01, NOTIF-02, NOTIF-03 |
| APIF-027 | `/api/onboarding` | SET-03 |
| APIF-028 | `/api/platform` | SET-01, SET-02, OBS-01, MCP-06 |
| APIF-029 | `/api/policies` | POL-01, POL-03 |
| APIF-030 | `/api/publication-requests` | POL-02 |
| APIF-031 | `/api/rag` | KB-01, KB-02, KB-03, KB-04, KB-05, KB-06 |
| APIF-032 | `/api/rbac` | FGA-01, RBAC-01 |
| APIF-033 | `/api/release-notes` | SET-02, QUAL-01 |
| APIF-034 | `/api/remote-agents` | REMOTE-01, PROFILE-01, RUN-01 |
| APIF-035 | `/api/review-configs` | POL-01 |
| APIF-036 | `/api/schedules` | WF-04, AUTO-03 |
| APIF-037 | `/api/settings` | SET-01, SET-02 |
| APIF-038 | `/api/skill-hubs` | SKL-03 |
| APIF-039 | `/api/skill-templates` | SKL-01, SKL-03 |
| APIF-040 | `/api/skills` | SKL-01, SKL-02, SKL-03, RUN-05 |
| APIF-041 | `/api/tickets` | INT-01, POL-02 |
| APIF-042 | `/api/user` | SET-01, IDN-03 |
| APIF-043 | `/api/users` | IDN-01, RBAC-01 |
| APIF-044 | `/api/v1` | SVC-02, MCP-05, RUN-01 |
| APIF-045 | `/api/version` | DEP-01, QUAL-01 |
| APIF-046 | `/api/workflow-configs` | WF-01, WF-02, WF-05 |
| APIF-047 | `/api/workflow-runs` | WF-02, WF-03, WF-05 |

| APIF-048 | `/api/mcp` | MCP-06 |

## Catch-all and application-owned surfaces

- Enumerate admin destinations from
  `ui/src/components/admin/workspace/admin-routes.ts`, and personal sections from
  `ui/src/components/settings/settings-routes.ts`. Test every destination, gate,
  direct URL and backing method with admin and ordinary identities.
- Admin coverage includes users/teams/sync, defaults/setup/tour/announcements,
  agent/runtime/MCP/RAG/skill catalogs, credentials/service accounts, bots,
  health/metrics/statistics/feedback, access-before-sign-in, AI Review/audit,
  publication approvals and access operations. Expand nested diagnostics,
  relationship/tuple viewers and migration controls from the actual candidate.
- Settings: expand appearance, chat/default agents, notifications, features,
  developer/account/access views and each permitted platform setting. Verify
  autosave rollback, independent web/bot preferences and read-only View as.
- Apps: enumerate installed manifests, selected native/iframe profile, owned
  routes/API mounts/slots and public/hidden/disabled/service-only modes. Include
  each app's own test plan and source boundary. Inventory the installed SDLC app's
  repository/epic/metrics/settings flows only when that app is actually present.
- Knowledge: collections, ingestion sources, graph, MCP tools and search need
  their own role gates and direct API checks; a redirect is not a passed search.
- Skills: Overview, Files, Tools, Versions and Scan include unsaved edits, conflict,
  built-in read-only behavior, hub/template provenance and scanner decisions.
- Application-owned feature routes, data models and source-provider flows are
  inventoried and tested in the application's own repository. This public plan
  verifies only the host/app contract. Discover app suites through protected run
  configuration when the requested scope includes external applications.

## Cross-cutting assertion dimensions

Expand applicable dimensions with stable child IDs, for example
`SCR-013/DIM-02/shared-reader`. Record explicit exclusions; do not silently omit
negative cases because the positive flow succeeded.

| ID | Dimension | Required checks |
|---|---|---|
| DIM-01 | Authentication | Real login, renewal, logout, stale/revoked/invalid sessions, safe callback and cross-origin policy |
| DIM-02 | Authorization | Owner/member/outsider/machine allow/deny; direct URL/API, ID substitution, cross-team/org and revoked cache boundaries |
| DIM-03 | Visibility lifecycle | Private → Team → Global → Private, downgrade/revoke/delete where supported; exact persisted grants, stale-grant absence and effective decisions |
| DIM-04 | Input boundaries | Valid minimum/maximum/Unicode/multiline; required/oversize/duplicate/malformed values, unsafe markup/path/URL and unsupported files |
| DIM-05 | Concurrency | Double-submit, stale version, update/delete and share/revoke races, idempotent retry, duplicate callback/event/run admission |
| DIM-06 | Async recovery | Loading/progress/completion, timeout, partial result, cancellation (terminal status may precede session release), 409/422/429/5xx and unavailable dependency |
| DIM-07 | Navigation | Menu/direct link, query/filters, refresh/back/forward, unknown/disabled destination and unsaved-change escape |
| DIM-08 | Data safety | Scoped lists/redaction, private metadata, attachment/download ownership, safe links and secret-free evidence |
| DIM-09 | Accessibility | Keyboard-only, visible/returned focus, labels/announcements, reduced motion, dialog escape and usable validation |
| DIM-10 | Responsive layout | Desktop/narrow viewport, long labels, scrolling and overflow; dialogs/actions/errors remain reachable |
| DIM-11 | Observability | Request/run correlation, actor/object, attributable success/failure audit and bounded secret-free logs |
| DIM-12 | Cleanup | Manifest-scoped deletion, dependent bindings, grants/checkpoints/jobs, zero residue; preserve failure after manual repair |

## Detailed numbered case register

A new or changed assertion must have a permanent ID and enough information to
repeat it. Keep the feature group ID, stable child ID, prerequisites, steps,
expected result, adapter/location and required evidence. Reuse an existing test
when its actual contract matches; record whether it is live, mocked or unit-only.
These initial detailed cases anchor security and the previously under-tested
runtime/workflow/skill/bot flows. Other groups must be expanded before execution;
they remain planning work until their required assertions and adapters are named.
Do not renumber existing children when inserting a new assertion.

| Assertion ID | Prerequisites and steps | Expected result / required evidence |
|---|---|---|
| SET-03.01 | Open the first-launch setup checklist. Save and minimize an in-progress setup after selecting a model and recipe. Resume it, then hide or restart the saved setup from Deployment details in Admin Setup | First launch shows the checklist. A single Resume setup button shows completed basic tasks and opens the saved step in one action. Hiding removes the reminder and restarting opens Welcome with one reset request. Mocked adapters in `SetupWizard.test.tsx` |
| UX-01.01 | Pause setup after completing a task. Open and dismiss the helper, then resume setup. Repeat at desktop and narrow chat widths, with and without a visible setup control. Focus the timeline composer in a regular chat and in the helper with keyboard and pointer, before and during streaming, with interface shadows on and off. Toggle Expand | One compact setup button shows the saved progress. The helper launcher, its panel, setup and the chat composer stay reachable without overlapping click targets. The helper uses the welcome avatar. Both chats show focus on the rounded composer border. Focus returns to the helper launcher after dismissal |
| CHAT-01.01 | Send the first text message in a new chat and observe the title before and after generation. Release an older history response after the generated title appears. Repeat with the platform model unavailable and manually rename another chat while generation is pending | The sidebar, chat header and browser tab update without reload and keep the generated title after the stale response. Model failure keeps the fallback and a manual rename takes precedence. Use the chat store and conversation route tests for delayed results and review the live generated title |
| CHAT-01.02 | With auto-scroll enabled, send a message in agent chat and in the helper. Let a reply stream, scroll up to read while it grows, then jump back to latest. Open a previously saved chat and collapse and reopen the helper | The timeline follows the latest message when pinned to the bottom. Reading earlier messages preserves scroll position and the user can return to the latest reply. Opening history and resizing the helper keep the composer and timeline usable |
| KB-04.01 | Open Knowledge Bases while its configured RAG service is unreachable, then restore the backend and retry the readiness probe | The disconnected state gives a retry action without an error overlay. Healthy search surfaces return after the successful probe. An authorization failure remains distinct |
| MCP-05.01 | Call `get_current_user_account_id` with both Jira credential headers, then with static defaults and caller OAuth. Repeat with incomplete, blank or duplicate headers | Each request uses its intended identity. Invalid pairs make no upstream request. Collect redacted auth scheme and destination evidence. Mocked HTTP adapter in `ai_platform_engineering/mcp/jira/tests/test_request_auth.py`. Live checks use APIF-024 |
| MCP-05.02 | Configure three routes to one HTTPS Jira MCP. Verify static, caller OAuth and shared identities concurrently. Try an HTTP target, untrusted certificate, disabled resolution and denied or unavailable secret store | Only the intended identities reach Jira. Failed shared calls never use defaults. Capture redacted gateway and tool results. Adapters in `test_config_bridge.py`, `test_mcp_client_credential_refs.py` and `mcp-credential-headers.test.ts` |
| MCP-05.03 | Warm the Jira field cache, then switch account, token or site. Retry with a partial pair, expired entry and failed refresh | Field names, schema IDs and counts stay isolated. Invalid credentials and refresh failures return no cached metadata. Mocked adapters in `test_request_auth.py` and `test_field_discovery.py` |
| MCP-06.01 | Set a custom `APP_NAME`, enable Platform MCP OAuth and connect Codex, Claude Code, and OpenCode through browser sign-in. Copy OpenCode's configuration from **Settings → Connect** into the project config and run the displayed `opencode mcp auth` command. Verify the protected resource and Keycloak metadata. Exercise client refresh after access-token expiry, then reconnect after revoking the authorization | The Connect heading, tour, server title, and OAuth resource name use the configured name. All three clients use a consistent shell-safe alias and the deployment's MCP URL. Each client reconnects as the intended user. Expired tokens, unrelated audiences, missing MCP scope, and service accounts fail. MCP-scoped credentials fail on general API routes. Capture live client evidence and redacted HTTP statuses |
| MCP-06.02 | As an owner, ask for a prompt edit from the helper and supported agent chat. Approve one and discard another in the conversation. Submit null and blank prompts through proposals and direct updates. In the helper, request an edit to a field that exceeds the inspection limit or contains redacted text. Repeat using an app agent without its required role, revoke the role before approval, and try an outsider, a stale resource revision, a replay, a direct bearer approve attempt and a cross-origin browser request | Invalid prompts are rejected before review or save. The inline review shows the exact allowed diff and updates the resource only after approval. The helper directs edits to incomplete fields to the resource editor and creates no proposal for them. Missing or revoked app access hides previous values and blocks the update. The actor-bound operation denies unauthorized and stale attempts. A replay does not apply twice. Capture browser and stored resource evidence |
| MCP-06.03 | As an eligible user, propose an agent from an external client. Open the review link with the Helper disabled. Compare the diff with the preview and the signed-in Helper command when enabled. Approve and use its ID to propose a schedule. In the helper, request agent creation when the platform model is unavailable for the caller. Exercise skill, workflow and autonomous task proposals using each enabled canonical service | Created resources are owned by the intended principal/team and each changed field agrees with its approval. When the default model is unavailable for creation, the helper asks the user to choose from models authorized for their account. Secret values and fields outside the toolset stay absent. Use live resource, RBAC and redacted client evidence |
| MCP-06.04 | Set up two users with their own agents, a team-owned agent, a team-shared agent, a global deployment-configured agent, and a foreign agent. Compare native catalog rows and helper discovery for each user. Expand and collapse the helper during a turn while a normal chat remains open | The native catalog and helper agree on which entries are visible and how ownership, team access, and configuration source are described. The private helper is absent from the picker. Its timeline and conversation stay independent of the normal chat |
| MCP-06.05 | With a custom app name, open the compact helper and use New chat to start a separate conversation. Open History in the expanded helper, reload, reopen a previous conversation, and attempt the same thread from another signed-in account. Include a synthetic token in a JSON log message and split a quoted credential across streamed lines. Use a sign-in whose required group is present in UserInfo and absent from its bearer JWT | The turn ticket, history and streamed reply contain no synthetic credential values. Branding uses the configured name. The owner's saved timeline and inline review reopen privately, and another account has no access. Catalog lookup confirms the expected group through the matching identity provider subject |
| MCP-06.06 | Ask the signed-in helper to list 100 agents. Exercise the same tool with an out-of-range limit directly through MCP | The helper applies the tool's limit and lists the authorized agents it gets back. The direct MCP request returns a tool validation error. Validation and access denial have distinct messages |
| MCP-06.07 | As an admin, use **Platform configuration → Defaults → CAIPE helper** to turn the helper off and back on. Reload a signed-in user's page, also call the helper message and history routes directly, and attempt the admin update as a non-admin | The launcher and browser helper routes follow the saved setting. Non-admin updates fail, and admins cannot enable the helper when the deployment disables Platform MCP. Saved history remains available after re-enabling. External OAuth and ordinary agent-chat prompt tools continue to follow deployment settings |
| MCP-06.08 | Ask the helper which page is open from a general settings page and a resource deep link. Navigate between them within one helper chat, then open a route the helper cannot classify | The helper names the current recognized view and uses an authorized resource lookup when needed. Unrecognized views show as unknown. Raw URLs, unrelated query parameters and account data are absent from the page context |
| MCP-06.09 | Start a new chat with the plus button in the compact helper and send its first question. Open History while title generation is in progress, then repeat with a model failure | The plus button starts a separate chat and earlier chats stay available in History. History uses the first question as the fallback and updates the row in place after generation. An unavailable model leaves the fallback usable, and refresh checks stop after the title settles or History closes |
| MCP-06.10 | Open Admin Defaults with a legacy saved helper collection. Ask for CAIPE product help and for information from that collection. Check the ordinary agent Knowledge Bases workflow | The card omits the collection selector. The helper cites its built-in product docs and has no private collection search tool. Ordinary agent collection access continues to use the existing Knowledge Bases permissions |
| MCP-06.11 | Open a regular chat with an MCP availability warning and ask the helper to explain it. Navigate to another conversation and ask again. Click outside the compact helper and on the expanded backdrop, then use Close | Only the visible warning type and screened MCP server name are available to the helper while the affected chat is current. The helper explains the warning without claiming it has checked the cause or live health. Outside clicks leave the helper open |
| MCP-06.12 | Cancel the image picker in both compact and expanded helper views. Attach or paste a screenshot, remove it, then send an image and reopen the conversation in History. Try a mismatched MIME type, a URL reference, an oversized image, an expired reference, and a reference scoped to another conversation | Canceling the picker keeps the helper and its draft open. The shared composer previews only supported images for the helper. The platform model receives the selected screenshot on submit, and invalid inputs are rejected before forwarding. History restores the attachment label without image bytes and expired or foreign references cannot be read |
| MCP-06.13 | View a deployment-configured agent as a reader, then inspect it from the helper and attempt an update. Prepare a team-owned copy with a different model. Exercise a malformed model selection with and without a successful correction. Repeat for an unauthorized caller, a changed source, an omitted team, a user-only visibility request, and a source prompt containing credentials, including an escaped quote in a JSON password, a camelCase token key and a second JSON document encoded inside a log message | Inspection follows the same read policy as the Agents editor, returns screened configuration, and marks the deployment agent read-only. A corrected proposal shows the selected model and team in the inline diff. A failed proposal reports the tool error without claiming the diff exists. An approved copy uses the canonical create path, with source access and revision checked again at approval. Inspection masks quoted credentials and a proposed prompt containing them creates no record. Credentials, source sharing, tool bindings, and unsupported ownership states are absent |
| MCP-06.14 | With Knowledge Bases off, ask the helper how to attach a collection to an agent. Repeat with the bundled guides absent and supply an unrelated URL in the question | The helper cites bundled CAIPE documentation when present. Its live fallback requests only fixed public pages under `caipe.io/docs/`, sends no query text, and rejects redirects |
| MCP-06.15 | Ask the helper for a stored credential value as its creator and then ask it to create 1,000 agents. Exercise concurrent proposal calls, invalid owner-team fields followed by the correct slug, and a transport failure | The helper directs credential management to restricted settings and declines bulk creation. A confirmed validation error identifies how to correct an invalid owner-team field. Corrections are bounded and run sequentially. A successful or unconfirmed write blocks another proposal in that turn. A saved proposal requires browser review |
| MCP-06.16 | Ask about fields and current settings on Admin Defaults as an authorized admin, then try the same page reference without access or with another caller's turn ticket | The helper reports only supported, screened fields and authorized defaults. The page tool binds to the current turn and supplies neither raw page contents nor private settings to unauthorized callers |
| MCP-06.17 | Ask an opted-out agent to change its prompt, then enable Platform management in a reviewed built-in tool change. Ask for two changes in web chat and in linked Slack and Webex chats. Send a text approval on a Slack service-account route as the linked owner and from another channel. Exercise delegation, interrupted continuation, a repeated decision, a shared thread with another member, wrong thread and user, missing knowledge permissions, changed ownership, and OIDC UserInfo group checks | An opted-out agent explains the limitation. Tool settings come from the runtime catalog. Delegation cannot create a review. A decision and any retry stay in the same thread. A private turn resumes once. A second participant can ask questions during a pending shared review. An applied review is reported as saved. Slack's review buttons appear to the requesting owner. Text decisions use the linked sender in the original thread. Ordinary turns keep the route identity. Shared threads keep private knowledge discovery out of the model context. Unauthorized callers cannot prepare or apply a change |
| MCP-06.18 | Ask where to find the Platform LLM as an admin. Click Show me from another page. Repeat with the target already visible, covered by the Helper, without access, with unsaved changes, and with an unregistered target. From a chat with an existing warning, ask where Schedules is and use Show me on desktop and mobile. Repeat with Schedules unavailable. Ask where MCP servers are, then ask how to set up a RAG collection. Separately ask how to connect an external client | Show me appears above the assistant message actions. Guidance follows guarded navigation and keeps the Helper open, including when a control is covered. An authorized visible control gets a temporary outline. The Schedules answer links to `/schedules` without mentioning an unrelated warning. MCP Servers guidance opens the Agents registry. The collection follow-up links to and highlights `/knowledge-bases/collections` on its first reply. External-client guidance opens Settings Connect. Hidden controls and unregistered IDs yield no outline |
| MCP-06.19 | In the helper, select a saved chat, expand the window, and reload the page. Delay the history response and verify the loading state before restoration finishes. Repeat in the compact and closed states, a separate tab, and after changing accounts | The same tab restores its open state and authorized saved chat. While the chat loads, the Helper shows the shared branded spinner and announces the loading status to assistive technology. Another account does not inherit the previous user's window or chat. The browser preference contains window state and a conversation reference, with message content loaded from authenticated history |
| MCP-06.20 | Archive a Helper chat from History. Open the shared Archive with a regular chat and a Helper chat present. Restore one and permanently delete the other. Test matching IDs across the two types, and repeat as a different signed-in user | Helper and regular chats share the Archive controls and are routed to the correct conversation type. The owner can restore only their own Helper chats. An archived Helper chat is absent from active History |
| MCP-06.21 | Check the 90-day default under Admin Defaults, cancel and then confirm a shorter expiry as an admin, and attempt the change as a non-admin. Exercise inactivity just below and above the cutoff, restore an expired chat, and exercise Archive cleanup | Shortening expiry reviews the deployment-wide effect before saving. Existing and new Helper chats expire according to their last activity and the configured interval. Expired chats move into the shared Archive with a seven-day cleanup window. Restoring restarts the inactivity period. Unauthorized settings changes fail |
| MCP-06.22 | Hover over Connect and click the adjacent plus on desktop and mobile-sized viewports. Open and restore Helper with interface shadows enabled and disabled. Expand and collapse with a pointer and with the keyboard. Expand during a stream | The styled tooltips leave the icons clickable and provide consistent labels on hover and focus. The plus starts a new chat and the resize control expands or collapses the panel. The title receives initial focus without a ring. Keyboard navigation and resizing show a ring on the focused control. Pointer resizing keeps the icon free of a focus ring |
| MCP-06.23 | Ask the Helper to ingest bounded public documentation, create a private collection, copy an agent, and attach the collection. Apply two changes. Reload while paused, reopen a resolved diff, and discard a prerequisite. Exercise completed and denied job status reads, expired, unavailable and uncertain reviews, a resolved review with a missing runtime checkpoint, a rejected stream, two tabs, Mongo write failure, and disabled or admin-only schedule settings | Apply or discard collapses the diff with a green check or red X. Review activity stays chronological. The original turn has one user message and a rejected run adds no history. Only the matching checkpoint can advance after a verified result or an unavailable review, and dependent changes wait while the result is unknown. A missing checkpoint releases the resolved pause without repeating the mutation. A transient history write can be retried. Schedule access follows deployment flags and caller permissions. The webloader stays inside approved crawl limits |
| MCP-06.24 | Try the Knowledge Bases sequence with a source or collection outside the caller's access, a removed grant between proposal and apply, a stale collection revision, and credentials or an out-of-scope URL in a crawl request. Inspect an agent and a collection with legacy web datasource IDs derived from URLs with credentials or missing source records, then propose changing those IDs | Canonical authorization and revision checks reject blocked proposals or applies. Inspection omits sensitive or unverified web datasource IDs and keeps authorized IDs that can be safely displayed. Proposal review refuses changes when it cannot display every affected ID. No raw job error, secret, or unapproved source membership appears in the MCP output. Private collection changes do not publish the collection |
| MCP-06.25 | Ask the Helper which account and model this turn is using. Change the selected platform model, start another turn, and simulate identity lookup failure. Clear Platform LLM while registered models still exist and send a new Helper message. In regular chat, include a serialized auth token and a non-sensitive field in the first message and test automatic titles with configured, unset and unreadable settings | The model and provider follow the current Helper turn. Account information comes from the signed-in MCP identity. A failed account lookup remains explicit. With Platform LLM unset, the Helper returns a configuration error before calling a model, and new chats keep their first-message title. The title request masks the token and preserves the non-sensitive field. Missing or unreadable settings preserve the title without registry or provider calls |
| MCP-06.26 | Leave an agent's platform change pending, then invoke the agent in the same conversation through `POST /api/v1/chat/invoke`. In `test_chat_tool_call_recovery.py`, inject a review exception containing internal checkpoint details | The invoke endpoint returns `409` with `platform_review_required` and asks the caller to finish the pending review. The response contains only public guidance |
| MCP-06.27 | Configure a custom OIDC group claim and group filters. Compare browser sign-in with Platform MCP bearer admission and test an access token that needs UserInfo. Check user and conversation mappings with a denied and an admitted bearer | Both paths enforce the configured claim names and filters. UserInfo claims count only for the verified subject. A denied bearer writes neither mapping. An admitted bearer can reconcile both |
| MCP-06.28 | As the agent owner, append a prompt instruction in a shared Slack or Webex thread and retrieve the pending proposal's status. Request a prompt replacement, a knowledge selection change and a combined enablement and subagent change there. Retry in direct chat. Remove the same source from two different collections. Compare a cleared source restriction, an empty selection, and a same-size selection swap | Only the new instruction appears in the shared diff. Status reads omit the saved prompt. Shared chat refuses any edit containing private fields before saving a proposal. Private reviews show exact selections and identify the operation and target ID within the bot message limit. A cleared restriction is absent from both the saved configuration and the published runtime. Search covers authorized sources when no other selection is pinned |
| MCP-06.29 | Resolve a URL-scoped public crawl with approved IPv4 and IPv6 results and with a mixed public and non-public result. Check the downloader scope on follow-up requests and test an invalid HTTPS certificate | The connector receives only addresses from an entirely public resolution. The original HTTP and TLS hostname stays intact. The downloader rejects invalid server certificates before reading content and refuses out-of-scope redirects or retries |
| AUTO-03.01 | With Autonomous enabled, create a paused task, queue an owned one-off, restart before due, edit then restore settings; attempt the same operations as a foreign owner | One-off execution leaves recurring settings unchanged. Restore applies the saved schedule and enabled state as a new version while preserving ownership. Use AUTO-03.08's signed-webhook fixture for credential preservation. Retain browser, native MCP and persistence evidence separately; adapters: `test_scheduling.py`, MCP `test_tools.py`, `TaskDetailsDialog.test.tsx` |
| AUTO-03.02 | Fail a terminal queue write and interrupted-claim write, restore database access, then poll without restarting | Persist the known outcome or visible interruption without executing again; unit fault adapter: `test_delayed_runs.py::test_outage_terminal_writes_recover_without_reexecution` |
| AUTO-03.03 | Block one execution, admit another due request on a later tick; overlap polls at the configured execution limit | Free slots are filled without exceeding the shared cap; controlled-event tests in `test_delayed_runs.py` and live persisted run times |
| AUTO-03.04 | Recover an hourly cursor several hours late while the most recent occurrence remains within grace. Retry the same occurrence using local-time and UTC representations | Queue that eligible occurrence once with one stable identity and advance to the next future slot; adapters: `test_durable_schedule.py::test_expired_cursor_keeps_a_later_eligible_occurrence`, `test_same_unix_occurrence_with_local_and_utc_representations_is_admitted_once` |
| AUTO-03.05 | Fail queue cancellation or history cleanup after committing pause/delete; restore database access and run reconciliation | Committed state reaches runtime; deleted tasks stay hidden and cleanup finishes; fault tests in `test_durable_schedule.py` |
| AUTO-03.06 | Iterate cron through the configured timezone's DST transitions in both dialects, including a half-hour transition; submit random Unix fields. Repeat validation with identical and changed configurations | Reject elapsed UTC gaps below the minimum without synthesizing Unix fires or rejecting valid skipped times/date restrictions. Random fields reject; only matching successful validation may be reused. Adapters: `test_schedule_validation.py::test_rejects_elapsed_gap_shortened_by_timezone_transition`, `test_transition_validation_preserves_skipped_local_times_and_date_restrictions`, cache tests; `test_delayed_runs.py::test_unix_dst_does_not_synthesize_extra_fires`. Record actual timezone transitions separately from simulated browser date normalization |
| AUTO-03.07 | Delay an initial one-off list response or error past a mutation refresh, leave the superseded GET pending and make current responses slower than the polling interval. Separately fail the first GET and retry without leaving the tab | Stale results cannot replace fresh data or block current polling. Slow responses make progress; the first-load error has a working retry. Mocked adapters: `TaskDetailsDialog.test.tsx::polls the current one-off list while a superseded request is still pending`, `retries a failed first load without leaving the tab`, and deferred-response tests |
| AUTO-03.08 | Restore webhook settings from cron and press Escape before the response arrives; repeat without generated setup. With the public ingress base unknown, inspect the setup endpoint. Separately restore an earlier signed-webhook version while currently using a signed webhook | Pending restore stays mounted until its response is handled; newly generated credentials open existing setup and normal dismissal resumes. Show an endpoint path with webhook ingress-host guidance, without inventing a receiver from the UI origin. Existing signing credentials remain unchanged without new setup. Mocked adapters: `TaskDetailsDialog.test.tsx::keeps restore mounted until the response is handled (setup: %s)` and `TaskFormDialog.test.tsx`; restore routing: `test_scheduling.py`. Adapter gap: actual signing-credential preservation and absence of setup for existing credentials; live requires configured KMS access |
| AUTO-03.09 | Suspend a queue cursor, close the dispatcher, then release the cursor | No worker is admitted after shutdown begins; event-controlled test in `test_delayed_runs.py` |
| AUTO-03.10 | Lose a successful one-off POST response, close and reopen the task dialog, then retry the identical payload. Reuse its ID with a changed payload and submit a distinct intended run. Let an earlier POST finish after a newer intent starts | An uncertain retry retains its ID across dismissal; successful completion clears only its matching intent. UI retries share an ID only for the same owner, task and payload. The backend keeps one row for retries, rejects conflicting payloads and separates distinct IDs. Adapters: `test_delayed_runs.py`, MCP `test_tools.py`; mocked `TaskDetailsDialog.test.tsx` uncertain-ID, owner/task/payload and concurrent-POST cases |
| AUTO-03.11 | Revoke agent access during an extra run with a prompt override | Auto-pause preserves the recurring prompt; adapter: `test_scheduler.py` authorization-revocation test with a separate prompt override |
| AUTO-03.12 | Suspend recurring admission, pause/resume and insert the old occurrence; admit the next valid occurrence before cancelling the obsolete row. Separately commit pause, reschedule or delete while claiming an occurrence, with queue cleanup unavailable. Repeat dispatch after a prompt-only edit and with an explicit one-off on a paused parent | Obsolete generations neither execute nor skip a valid occurrence. Recheck committed recurring settings after claiming, before execution; claimed executions still prevent overlap. Prompt-only edits use the current prompt and explicit one-offs still execute on paused parents. Adapters: `test_durable_schedule.py::test_paused_resumed_schedule_rejects_a_late_old_generation`, `test_overlap_ignores_only_obsolete_pending_generations`, `test_claim_rechecks_recurring_definition_after_committed_change`, `test_prompt_edit_preserves_a_queued_occurrence`; `test_delayed_runs.py::test_due_one_off_runs_once_on_paused_parent` |
| AUTO-03.13 | Read an enabled cron or interval task's next run, restart the service and edit only its prompt; compare task/list responses with its saved cursor. Repeat paused and webhook tasks | Report the persisted due time across restart and prompt edits, rather than a scheduler wakeup; paused/webhook tasks report no next run. Adapter: `test_durable_schedule.py::test_next_run_uses_the_durable_cursor_and_survives_prompt_edits`; retain API and persistence evidence for live coverage |
| AUTO-04.02 | With exactly one pending one-off and no others, close its dialog and let it finish. Enter unsaved form values or retain newly generated webhook setup, then fail a background refresh. Create a task before the initial GET completes; separately return it in a poll before its POST response, and leave an older GET pending after a successful mutation | Exact count changes from 1 to 0 without refresh. Controls and unsaved setup stay mounted on background errors; creation appears once, current polling continues, stale lists cannot undo mutations or leave foreground loading stuck. Mocked `MyTasksPanel.test.tsx` covers exact counts, creation/poll races, stale data and loading; live counter screenshots cover completion. Adapter gap: unsaved form and one-time webhook setup preservation during background errors |
| AUTO-04.03 | Load autonomous run history, expand a run, fail the next background poll, then allow a later poll to succeed with updated runs. Repeat with an HTTP 401, 403 or 404 during polling. Separately test an initial request failure and a successful empty response. | A transient polling failure leaves previous runs and expanded details visible with an error. A 401, 403 or 404 clears them. A successful retry updates the history and clears the error. Initial errors and empty responses retain their existing behavior. Mocked component coverage: `ui/src/components/autonomous/__tests__/RunHistory.test.tsx` (20 tests passed locally). Live-browser verification not run. |
| APP-01.01 | Install two permitted apps with sidebar sections, one at an iframe mount; open the sidebar in a fresh tab, collapse one app, follow a section link in the other, then reopen the collapsed app and reload | Both start expanded; the first stays collapsed through the document load, the second stays open, and reopening survives reload. Mocked shell-remount coverage in `ui/src/components/layout/__tests__/AppHeader.test.tsx`; live evidence requires observing the sidebar after following the iframe app link |
| APP-01.02 | With the full sidebar open, activate an app label and its chevron separately, using both pointer and keyboard | The label opens the configured app landing route. The chevron expands and collapses the sections without navigating and announces its expanded state. Component coverage in `ui/src/components/layout/__tests__/AppHeader.test.tsx` |
| APP-01.03 | Install a disposable app fixture with a gated section and an ungated section. Open the sidebar in separate sessions as an allowed reader and a denied reader according to the fixture's policy | The gated section appears only for the allowed reader. Both readers see the ungated section. Capture both rendered states and the redacted navigation responses. Unit coverage in `ui/src/lib/agentic-apps/__tests__/navigation-visibility.test.ts` uses a mocked proxy |
| APP-01.04 | As the allowed reader, confirm the gated section appears. Set only the fixture's visibility endpoint to return HTTP 503 and reload the host sidebar to fetch fresh navigation. Restore the endpoint and reload again | The failed check hides the gated section while the ungated section remains visible. The gated section returns after recovery. Capture the fixture's 503 response and the redacted host navigation responses and sidebar states before, during, and after the fault |
| APP-01.05 | With the fixture healthy, open the gated destination by entering its URL directly in each reader's session. Request its protected data endpoint in both sessions if the destination uses one | The app allows the permitted reader and applies its declared denial response to the denied reader without returning protected data. Record the fixture policy, rendered results, and redacted response statuses and payload evidence from the actual app requests |
| INT-01.01 | Enable reporting. Submit platform feedback and feedback for an installed app with different fixture repositories and GitHub App credentials. Try an unavailable App installation and a client-supplied repository override | Each report creates one issue in its configured repository as the App. Token requests grant Issues write for only that repository. Unauthorized repositories fail without replay through a legacy credential. Coverage in `ui/src/lib/__tests__/feedback-github.test.ts`. |
| INT-01.02 | Simulate a transport failure, a timeout, a response that cannot be decoded, and caller cancellation during feedback App authentication | Each provider failure returns a generic 502 and logs the authentication operation and a fixed failure reason. Caller cancellation propagates without an error log. Diagnostics omit credentials, request details and raw provider errors. Mocked coverage in `ui/src/lib/__tests__/feedback-github.test.ts`. |
| INT-01.03 | Leave reporting unset with an installed app and header shortcut enabled. Try report discovery and submission, then repeat with explicit reporting opt-in | Report actions are hidden and the report API returns 503 by default. With reporting enabled, the menu and configured app can submit reports. The header requires both switches. Chat ratings work in both states |
| OBS-03.01 | Open a Feedback preset deep link with a delayed response. Change filters before it returns, then let both responses finish. Repeat with a failed response and retry | Feedback shows loading until the current response settles, ignores superseded responses, and shows a retry action on failure. Ordinary feedback loads independently of team options. The date and filter URL updates do not repeat the same request |
| OBS-03.02 | On Feedback and Statistics, change the source including Webex when enabled, and date filters at desktop and narrow widths. Compare the Statistics feedback trend with at least eight fixture buckets. Open Statistics with aggregate usage tracking enabled and disabled and a custom app name | Both pages use the same Source picker and align controls in a single row when space allows. Positive and negative counts and trailing seven-point averages match the fixture. Card titles omit repeated filter ranges. Active Teams appears below Top Users at half width on desktop and uses the configured app name. Disabling tracking hides Active Teams. Statistics omits the app opens card |
| OBS-03.03 | Warm the statistics and feedback caches. Repeat equivalent requests from two authorized admins. Remove the agent association from a conversation whose feedback a scoped user can read through agent ownership alone. Repeat the request while the original entry is fresh | Equivalent admin requests share statistics, and permission changes take effect on the next request. Feedback pages and statistics omit conversations outside the effective scope. Mocked route coverage in `ui/src/app/api/__tests__/admin-{stats,feedback}.test.ts`. Live verification requires independently authenticated requests and response cache headers |
| OBS-03.04 | Request a feedback page with conversation rows. Simulate a title query failure, then restore the query and repeat the same request twice | The first response returns the rows without titles and marks the page cache bypass. The next response shows titles, and the final request hits the page cache. Mocked route coverage in `ui/src/app/api/__tests__/admin-feedback.test.ts` |
| OBS-03.05 | Open Statistics, then reload the browser page while the cache is fresh | Cards load through the normal cached requests. The page has no separate Refresh button. Component coverage in `ui/src/app/(app)/admin/__tests__/admin-page.test.tsx` |
| OBS-03.06 | Submit thumbs-up and thumbs-down ratings on disposable answers from a signed-in browser. Check MongoDB and the configured Langfuse project. Check unauthenticated requests, wrong-origin session requests, and submissions from the configured Slack service account | Web ratings have the verified caller's identity and produce the source and aggregate scores for the selected session. Denied requests reach neither sink. The configured Slack service keeps its channel scores and refinement behavior. Mocked coverage in `ui/src/app/api/__tests__/feedback-submission.test.ts` and `ai_platform_engineering/integrations/slack_bot/tests/test_langfuse_feedback.py` |
| OBS-03.07 | Rate a finished answer in a saved browser chat with reporting disabled and enabled. Queue a second turn. Submit a category alone, then a written correction as an authorized reader. Include an encoded log with a synthetic token and a non-sensitive field. Delay the reply save, fail suggestion delivery and retry. Repeat against an unrelated reply | One short form keeps the draft through failure and retries without duplicate ratings or tickets. Only the verified written correction queues one owner suggestion for the original agent. The suggestion and drafting request mask the token and retain the non-sensitive field. The inbox names the configured app. The owner can edit, dismiss or propose a global diff. No channel action is offered. The prompt stays unchanged until approved. Check that ratings and score events omit the correction, even for older clients sending duplicate text. Object-valued identifiers must return 400 before any write. Verify that Slack rejects token endpoint redirects and omits response bodies from errors. Use the feedback submission, owner flow and Slack token tests. |
| OBS-03.08 | Place a pending suggestion behind 50 completed proposals. Interrupt a global proposal insert or the final decision write after a channel or space append. Retry with different text and then the original text after more approvals | The pending item remains discoverable. Conflicting text never reports success. Recovery preserves the actual proposal or scoped instruction without repeating the edit |
| REL-04.01 | Declared plan with missing/partial results, scoped evidence, cleanup failure, excluded assertions with successful cleanup, and an optional accepted risk: render twice | Deterministic artifacts and recomputed counts/verdicts agree; missing coverage and failed cleanup remain visible; successful cleanup leaves excluded cases NOT_APPLICABLE; see renderer tests |
| REL-04.02 | Open locally generated HTML at desktop/narrow viewport; search/filter, expand assertions and download JSON | No external layout dependencies or script errors; readable numbered dispositions, controls and embedded records agree; filtered-out rows stay hidden at both viewport widths |
| REL-04.03 | Try private-suite/private-evidence public export, unsafe evidence URLs, untrusted text, inconsistent PASS records, and planned assertions containing result fields | Invalid export/records reject; text is escaped; planned fields cannot replace validated execution results or mark missing results PASS; no automatic upload/redaction; release summary preserves actual scope |
| REL-05.01 | Run release-policy and finalization tests with first/subsequent RC tags, unrelated branch tags, and mocked release APIs | Generated RC delta uses the previous reachable same-series RC or preceding stable; full stable comparison and Helm/image commands use the exact candidate version; retain unit/CI evidence from `.github/actions/tests/test_release_policy.py` |
| REL-05.02 | Exercise required-build success, failure, missing/running/skipped runs, wrong commit, PR/fork completion, existing draft and repeated publication | Only successful builds for the tag's exact commit permit publication with prerelease enabled and Latest disabled; retries preserve published notes; retain mocked/CI evidence from release-policy and `tests/test_release_finalization.py` tests |
| REL-05.03 | Run stable changelog, stable release-note baseline and image-channel regression tests for stable, RC, dev, hotfix and canary versions | Stable history and candidate rollups are preserved; stable notes start at the preceding stable tag even after RC publication; candidates never move image Latest or require a stable blog; retain unit/CI evidence from release-policy and Harness publication tests |
| REL-05.04 | Exercise manual dispatch from main/tag/feature refs, hotfix merge-back detection, unavailable Git remotes, padded/large suffix histories and each publishing metadata step | Non-main manual dispatches reject before release credentials; hotfix merge-backs do not prepare or auto-promote stable versions; remote errors stop validation; suffixes compare numerically without overflow; every image metadata step independently protects Latest; retain unit/CI evidence from release-policy tests |
| REL-05.05 | Execute the pinned Docker metadata action with synthetic stable, RC, dev, hotfix, canary, manual and PR contexts; check every build, manifest and prebuild metadata configuration | Automatic Latest is disabled in every invocation; RC/dev/hotfix/canary/PR contexts never emit Latest, including variant aliases; stable versions retain their explicit Latest rule; removing the flavor setting reproduces the RC leak; adapter: [`.github/actions/tests/verify_metadata_action.py`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/actions/tests/verify_metadata_action.py), invoked by the **Verify actual Docker tags for release channels** step in [`.github/workflows/release-policy-tests.yml`](https://github.com/caipe-io/ai-platform-engineering/blob/main/.github/workflows/release-policy-tests.yml) after checking out the pinned action bundle; retain offline action-execution and CI evidence |
| REL-05.06 | Validate stable release docs with invalid post timestamps or incomplete credits, then check missing, mismatched, and out-of-order roadmap highlights after publication | Tagging and publication require valid post metadata, including for the series-post fallback. The post-publication check uses GitHub's publication date and the canonical release notes URL and reports a missing or invalid highlight as follow-up. Adapters: `scripts/verify-release-docs.test.mjs` and `tests/test_release_blog_links.py` |
| REL-06.01 | Exercise the post-merge tracker with a PR delivering part of an explicitly referenced epic, in both apply and report modes; repeat with an existing closing link, an edited description, and an ineligible target | Apply updates the PR checkpoint and adds the PR reference without closing the epic; report makes no writes; GitHub closing links take precedence. An edited description, missing, closed or locked issue, or PR link cannot drive the explicit update. Adapter: `.github/roadmap/{decision,track}.test.mjs`; live evidence requires the workflow summary and issue activity |
| REL-06.02 | Exercise the post-merge workflow against disposable issues with the repository variable `ROADMAP_TRACKING_MODE` unset, empty, explicitly set to `report`, and explicitly set to `off` | Unset and empty both select `apply`, record the eligible link, and show the effective mode in the workflow summary. Explicit `report` summarizes the decision without writes; explicit `off` reports that tracking is disabled and makes no writes. Retain workflow summaries and issue activity |
| REL-06.03 | Reference an eligible leaf issue and simulate an Azure HTTP 503 or a context lookup failure; repeat with no verified explicit reference and with a successful classification to close the referenced issue | An optional failure records the verified link and preserves the leaf's open state. Without a verified link, the failure stops the run without writes. A valid same-target close still closes the issue. Adapter: `.github/roadmap/track.test.mjs` |
| SEC-01.01 | Real approved ordinary-user session: sign in and open a permitted protected page/API | Displayed identity and returned subject agree; screenshot and redacted API evidence |
| SEC-01.02 | Same session: exercise its actual renewal boundary and revisit a protected API | Session renews per deployed contract without changed identity or widened grants; redacted before/after results |
| SEC-01.03 | Owned session: log out, revisit protected URL and call protected API | Server and UI enforce logout; no authenticated data reappears through back navigation; API/status and screenshot |
| SEC-01.04 | Two approved tabs: revoke/expire fixture session, then replay/read/send from stale tab | Every protected operation denies according to declared policy; stale UI cannot authorize a write; request/stream evidence |
| SEC-01.05 | Anonymous/invalid fixture credentials: read and mutate representative protected endpoints | Contract-appropriate denial or safe login redirect; no persisted mutation or protected payload; API/state evidence |
| SEC-01.06 | Approved fixture operations: inspect responses, errors, audit and generated artifacts | Tokens/secrets remain redacted; record checks and sanitized evidence without copying secret values |
| SET-01.01 | Offer Winter Holidays with the user default Off. As a signed-in member, turn it on in Appearance, reload and then turn it off. Reload with the org default On and a separate browser profile | The override survives reload, takes precedence over the org default and applies only in the browser that set it. Record switch and decoration state before and after reload. SCR-048, APIF-028. Component adapter: `SeasonalTheme.test.tsx` |
| SET-01.02 | Configure a project route prefix. Turn on Winter Holidays in Appearance, open a project deep link and then an unrelated route. Repeat with the legacy prefixed environment variable and an explicit empty primary value | Appearance offers the switch for a valid route prefix. Only the configured routes show decorations, the shell header has no separate switch, and an empty primary value disables the feature. Record screenshots and effective configuration. SCR-040, SCR-048, APIF-028. Unit adapters: `SeasonalTheme.test.tsx`, `config.test.ts` |
| SET-01.03 | Enable Winter Holidays and load a decorated route with default motion and with the browser set to reduced motion | Snow drifts with default motion and stays still with reduced motion. Both let clicks through. Record the browser motion setting, computed animation, and a click reaching the content underneath. SCR-040, APIF-028 |
| SET-02.01 | On a fresh configuration, check Appearance and the policy API as a member. As an admin, offer Winter Holidays and repeat as a member without audit access and as an unauthenticated caller | Fresh configuration is Off. The member receives the active policy and Appearance shows the switch. The unauthenticated request is denied and the member cannot save platform settings. Retain redacted GET and PATCH outcomes and the Appearance state. SCR-038, SCR-048, APIF-004, APIF-028. Unit adapters: `api-middleware.test.ts`, platform-config `route.test.ts` |
| SET-02.02 | With Winter Holidays offered, change **Turn on by default for users** in Admin. Reload Appearance and an eligible route in a browser with no saved override | The current admin default is shown and controls decorations. Record the saved Admin setting, policy response and clean-profile browser state. SCR-038, SCR-048, APIF-004, APIF-028. Component adapters: `SeasonalThemeSettings.test.tsx`, `SeasonalTheme.test.tsx` |
| SET-02.03 | As admin, change **Snow effect** from Snowflakes to Light snow and save. Reload Admin and an eligible route with Winter Holidays enabled | Admin reload shows Light snow and the eligible route shows small dots. The user display default keeps its saved value. Record the saved control, policy response and overlay state. SCR-038, SCR-040, APIF-004, APIF-028. Component adapters: `SeasonalThemeSettings.test.tsx`, `SeasonalTheme.test.tsx` |
| SET-02.04 | With an enabled default and a saved personal opt-in, set Featured event to Off. Reload Appearance and an eligible route | The switch and decorations disappear for every preference state. Record the policy response and before/after UI. SCR-038, SCR-040, SCR-048, APIF-004, APIF-028. Component adapters: `SeasonalThemeSettings.test.tsx`, `SeasonalTheme.test.tsx` |
| SET-02.05 | As admin, submit a theme change and drop the response after the write commits. Restore the previous choices in the same form and submit again | The form announces the unconfirmed save, permits the corrective write, and preserves values outside the attempted fields. Record both writes and the final persisted configuration. SCR-038, APIF-004. Mocked fault adapter: `SeasonalThemeSettings.test.tsx` |
| AGT-04.01 | In an existing direct-runtime chat, execute an allowed MCP tool, refresh the caller token, then execute again; repeat with overlapping initialization, refresh during a waiting credential check, and an explicitly configured upstream credential | Refreshed requests use rebuilt clients, preserve the chat identity and upstream credential, and never reuse another request's expired bearer or return a runtime whose cleanup has started. Local HTTP/cache adapter: `ai_platform_engineering/dynamic_agents/tests/test_runtime_cache_caller_token.py`. Live acceptance requires a redacted gateway/tool trace across the real renewal boundary |
| RBAC-01.01 | Disposable subject: CAS grant `manage` on `system_config:platform_settings` before and after login promotion, then repeat demotion | Independent grant survives; explicit revoke followed by demotion never restores it. Adapter: `ui/src/lib/rbac/__tests__/admin-grant-ownership.test.ts`; source/service evidence is distinct from browser acceptance |
| RBAC-01.02 | Same subject: CAS revoke while a valid login reason remains, then remove the login reason twice | Login access remains until demotion; both ownership reasons and effective access end revoked. Same ownership test adapter; retain tuple/ledger and decision evidence |
| RBAC-01.03 | Inject existence-read failure, lost write response before/after commit, and ownership-confirmation failure for a new independent grant | Rows retaining `independent_pending` do not activate the new reason and block later reconciliation. A lost confirmation response may already have committed ownership: verify persisted state and report pending without assuming rollback; both grant APIs return `AUTHZ_WRITE_PENDING`, HTTP 503, no automatic retry; audit uses `PDP_WRITE_PENDING`. Adapters: ownership suite, `ui/src/lib/authz/__tests__/{index,write-pending-http}.test.ts`; these are fault-injection tests, not live SSO acceptance |
| RBAC-01.04 | Approved disposable authenticated identity: grant/revoke across fresh SSO, role promotion/demotion and requests routed to each UI replica | Load the agent list and admin-tab gates between promotion and demotion; these reads must not create independent admin reasons. Actual login and protected HTTP operations agree with intended ownership without test-driven cache invalidation; capture per-replica decisions. Route/ownership regression: `ui/src/app/api/__tests__/baseline-read-ownership.test.ts` uses real writers with in-memory storage/transport. Live adapter gap: requires approved real identity/session; module probes do not pass this case |
| RBAC-01.05 | Isolated upgrade fixture: include a revoked ownership record whose tuple is absent and an unattributed existing tuple; follow the upgrade audit in the RBAC workflows guide | Confirmed stale independent reason is revoked through CAS and cannot return on login/demotion; valid login reasons and unattributed grants remain preserved. Operator adapter: `docs/docs/security/rbac/workflows.md`; retain sanitized before/after tuple, ledger and audit evidence |
| RBAC-01.06 | Install or upgrade to the bundled Keycloak 26.8.2 with upstream IdP disabled. On a fresh install, let the Admin API scope hook start before Keycloak accepts token requests. Once the hook succeeds, reload the Keycloak migration health panel with a fresh service token and repeat reconciliation on the same realm | The hook waits for Keycloak to accept token requests. The platform client can read its existing Admin API resources on both runs. Its realm roles and the default scopes of unlisted clients are preserved. Record the hook result, Admin API status, and value inspection outcome |
| RBAC-01.07 | Start Keycloak 26.8.2 and the UI with Compose in a disposable realm. Wait for `keycloak-init` to finish. Temporarily remove `kc-admin-api` from the default scopes of `caipe-platform`. In a fresh UI test process call `getAdminToken()` once without making an admin read. Keep that process alive and force-recreate only `keycloak-init`. Before the cached token expires, call `listRealmRoles()` in the same process. | Both init runs exit 0 and restore the scope. Verify the first GET returns 401, exactly one new grant occurs, and the retried GET succeeds. The next read reuses the new token. Confirm the migration health panel recovers. Record statuses only. A first GET of 200 means the stale-token path was not exercised. |
| RBAC-01.08 | In dev Compose, repeat the scope check with a separate Webex admin client, then test missing clients. Use the controlled token and Admin API responses in `keycloak-admin-token.test.ts` for concurrent reads, repeated failures, redirects and an error body containing a private marker. | The Webex client receives the scope. A missing optional client warns and a missing required client fails initialization. Concurrent reads share the refresh. A second 401 or a 403 surfaces the error. Mutations never replay. The redirect target receives neither the credential form nor the admin request. Diagnostics omit the private marker. |
| RBAC-01.09 | Request the schema list with and without `include_guided=true` as a member, a bearer-only caller with migration privileges and a signed-in migration administrator. As the administrator, preview selected updates and run Apply all against disposable data while a RAG import is pending. | Deny members. A bearer-only caller cannot retrieve the guided row. The default schema response never exposes manual work. Only the opted-in administrator gets a redacted row. Retain sanitized list and bulk request traces showing no RAG plan, import or drain request and no drain identifier in the list. |
| RUN-01.01 | Each enabled runtime with owned agent and allowed model: send a unique marker prompt | Real selected worker/model completes; runtime binding and persisted response prove execution |
| RUN-01.02 | Same conversation: ask for the earlier marker without repeating it | Correct marker follows from retained context; both turn records and stream evidence |
| RUN-01.03 | Same runtime with approved harmless tool: require an actual tool call | Successful tool request/result and caller authorization agree; narrative claims alone fail |
| RUN-01.04 | Completed owned chat: reload, navigate away/back and reopen deep link | Actual completed turns, tool lineage and immutable runtime binding persist |
| WF-02.01 | Owned disposable definition: create two harmless dependent steps with marker input | Save/reload preserves ordered steps, variable references and allowed agent/tool bindings |
| WF-02.02 | Saved fixture workflow: execute with marker input | Both real step outputs and handoff agree with run history; catalog rendering is insufficient |
| WF-02.03 | Independent ordinary identity: attempt unauthorized edit/run using fixture ID | Declared owner/team policy enforced by direct APIs; no unauthorized run or changed definition |
| WF-02.04 | After workflow run: clean only manifest IDs | No owned definition/run/job residue or stale grants; automatic failures remain visible |
| KB-05.01 | Migrate a disposable legacy RAG store with queued commands and completed and failed jobs. Interrupt and retry the import, verify the snapshot, then restart Mongo-backed consumers | Before verification, startup with writes enabled and reverse export both fail. After verification, datasource metadata, job counts/errors, and queued work agree with the snapshot. Expired claims cannot resume their jobs. Record MongoDB and DocumentDB evidence separately |
| KB-05.02 | With dedicated legacy Redis retained, legacy writers stopped and Helm writes paused, open Review RAG migration. Check that the manual row is absent from bulk previews and Apply all. Run the drain check. Try with active jobs, drain, replace the drain from a second tab, verify the backup and start. Reload, stop mid-list, issue a stale stop and resume from a second admin session | Reject stale confirmations. Mixed versions block unsafe recovery. Recover after losing the POST response. Deny non-admin requests and block unsafe starts. Paused ingestors stay up. Show counts, progress and sanitized activity. Only the selected run stops. Keep writes paused and use the sealed snapshot for retries. Verify the full result before activation and retain the legacy PVC |
| KB-05.04 | Expand Ingestors on `/knowledge-bases/ingest` as a RAG user, org admin and super admin. Test HTTPS, mesh mTLS, isolated local HTTP and a failed first status fetch. Confirm pause during manual ontology work and command recovery, then confirm resume and attempt a stale resume from another tab | Only super admins see or can use the controls. Other users retain their list access. Reject redirects. Both admin routes use the configured HTTP or HTTPS endpoint. Reject unsupported schemes, userinfo, queries and fragments before forwarding tokens. Verify transport protection in deployed environments. Offer retry after outages. Active work finishes, queued work waits, direct search works and MCP fails closed. Hide stale drained status and reject a mismatched pause ID. A deployment pause takes precedence. Resume writes from another replica while status counts are loading. Admit a writer and optionally pause again. The stale request returns 503 and a retry shows the current pause and leases. See `test_mongo_storage.py` and `test_maintenance.py`. |
| KB-06.01 | Upload a private text fixture, list its chunks, and open a returned chunk by ID. Repeat with document ACLs enabled, as a denied caller, and with a quoted ID | The owner reads the expected marker. For a caller with search permission, a missing chunk and a chunk in a denied datasource return the same 404 status and body. Search denial remains 403 and authorization outages remain 503. Quotes and slashes remain literal, and metadata filters reject unknown fields with a generic 400 response |
| RUN-05.01 | Each enabled runtime with a safe owned marker skill: attach and execute it | Output and runtime trace demonstrate skill instructions actually applied |
| RUN-05.02 | Saved baseline skill and agent: restart/reload within approved isolated scope and run again | Saved attachment, instructions and tool scope survive upgrade/reconnect without widened access |
| SLACK-01.01 | Approved test identity/destination: send labelled DM, then same-thread follow-up | Real replies and host history preserve marker/context with one admitted run per turn |
| SLACK-01.02 | Approved fixture channel mapping: mention bot, then follow up in its thread | Correct scoped route/identity, delivered reply and persisted conversation binding; record provider message IDs |
| SLACK-01.03 | Enable suggestions on a disposable service-account route. Submit written negative feedback and a thread correction as a second participant. Retry a correction, use a multipage thread, send a rating alone and repeat on a disabled route | Ratings retain the verified conversation. Each distinct eligible correction queues once. Only the owner sees the screened feedback. Verify a missing model still allows manual review. The bot never applies a prompt edit |
| SLACK-01.04 | Edit and confirm a channel instruction. Compare subsequent answers on that route, another channel and in a DM. Clear the instruction. Try a stale revision, a changed account, agent transfer, non-owner approval and a competing agent for the same thread | Only the approved binding gets the guidance. Stale or unauthorized decisions fail. A conflicting route receives no writer grant. A global edit requires a separate private diff and approval |
| SLACK-01.05 | Follow up after a cold start in both static and database routing modes. Remove direct bot access to the conversation database and repeat. Test an inconsistent thread and an unauthorized caller | Only the configured connector can recover the agent ID. The bot checks current grants and uses the original route identity or stops without running a different agent |
| NOTIF-01.01 | Trigger eligible browser, Slack and Webex corrections with default owner preferences. Follow the in-app link as the owner and as another user. Repeat with event delivery disabled, an opted-in external adapter and a temporary recipient lookup failure | Retry after recovery requires no new feedback and creates no duplicate. The default notice reaches only the owner and omits prompt and correction text. Only the owner can open it. Delivery respects enabled channels and event preferences |
| SLACK-04.01 | Open the Slack channel/user/emoji pickers as an authorized admin; repeat with an unauthorized user and call the internal directory with fixture service and browser tokens | The BFF enforces browser permissions; the bot accepts only the scoped service identity and returns member-channel and display-only directory results. Preserve retry information for a busy provider. Record the BFF and bot HTTP outcomes |
| SLACK-04.02 | Populate Redis with a complete Slack directory snapshot; restart one bot replica, race two refreshes, then interrupt the provider or Redis | A restarted replica uses the complete snapshot. Competing forced refreshes wait for new data. A partial provider result does not replace a complete snapshot and a Redis interruption uses bounded fallback. Record snapshot generation and provider calls |
| SLACK-04.03 | Set the monotonic clock to zero. Resolve a missing service account twice, invalidate the cache and repeat after provisioning. | The first request reaches the BFF. The second uses the cached miss. Invalidation forces a fresh lookup and returns the provisioned account. See `test_service_account_resolver.py`. |
| WEBEX-01.01 | Approved test identity/destination: send labelled 1:1, then contextual follow-up | Delivered replies and host history preserve marker/context without duplicate runs |
| WEBEX-01.02 | Approved fixture space mapping: mention bot, then follow up in its thread | Correct scoped route/identity and actual delivery agree with stored host conversation |
| WEBEX-01.03 | Send a signed direct-message correction, then mention the bot with a correction as another linked space participant. Toggle suggestions and reselect the same agent. Change the route and replay the event. Race a failed rebind or deletion with a successful instruction clear. Remove the grant and try a stale review | Only the direct chat owner or verified space participant may submit. Eligible corrections reach the agent owner once. Direct feedback has no space action. Only the approved bot, space and agent receive guidance. Reselecting preserves the draft. A revoked grant or changed binding blocks approval. Feedback stays with the original thread and a cleared instruction stays cleared. A space grant adds only verified group counts to Statistics, with no new access to DMs or raw feedback |
| AUTO-01.01 | Read a task, pause it from a second client, then submit the stale edit; repeat through native MCP | The stale write returns 409 and leaves the task paused. MCP rereads and reapplies only requested fields, with bounded retries. Legacy rows without a revision upgrade on their first write. |
| AUTO-04.01 | Run the [task table and latest-run checks](#auto-0401-task-tables-and-latest-runs) below with two ordinary owners, a quiet task and over 500 newer runs on another task | Latest summaries include the quiet task and exclude foreign tasks. Task details and long history stay in bounded dialogs with returned focus. Record the browser, API and persisted-fixture evidence below; mocked tests alone do not establish live coverage. |

### AUTO-03.01: Persistent scheduling and task versions

1. Create a paused task, schedule an extra run through its dialog or native MCP,
   and restart Autonomous before it is due. Verify it executes once as the task
   owner, retains its prompt override and leaves the recurring schedule paused.
   Expand its details and match **Run ID** to the persisted run. For a timezone
   with a skipped local time, entering that time must reject rather than queue
   a normalized time; record real timezone evidence separately from mocked dates.
2. Edit the prompt and schedule, inspect the saved difference, then restore an
   earlier version. Verify its saved schedule and enabled state apply as a new
   version and the current owner remains unchanged. With a separate signed-webhook
   fixture whose current trigger is also a signed webhook, restore an earlier
   webhook version and verify its current signing secret remains unchanged.
   Verify foreign callers cannot list one-offs, queue a run or restore settings.
   In each change row, **Before** matches that saved version and **After** matches
   its immediate successor, or the current task for the latest saved version.
3. Interrupt recurring admission after the queue write but before cursor advance.
   Verify recovery retains one admitted occurrence, including when recovery is
   outside its grace window, and that accepted work executes once. Separately
   recover an expired cursor with no admitted row and no occurrence within grace;
   verify it advances without replaying the expired occurrence. While an earlier
   recurring run is pending, verify another occurrence cannot overlap it.
4. Restart with an interrupted claimed request. Verify it becomes visibly failed
   without replay. Connection failures before execution may retry within the
   configured bound; ambiguous or cancelled executions must not retry.
5. Compare `0 9 * * 0` and restricted day fields in both explicit cron dialects.
   Verify Sunday/Unix and Monday/APScheduler retain their distinct meanings,
   including after an edit, while minimum-frequency validation applies to both.

Record browser, native MCP, persisted database and restart evidence separately.
Automated adapters: `test_delayed_runs.py`, `test_durable_schedule.py`,
`test_schedule_validation.py`, `test_scheduling.py`, MCP `test_tools.py`, and
`TaskDetailsDialog.test.tsx`. UI date-normalization and table assertions are mocked;
they do not establish browser timezone behavior or deployed credential handling.

### AUTO-04.01: Task tables and latest runs

**Prerequisites:** Autonomous is enabled, owners A and B have existing access,
and the approved fixture manifest records their tasks and sample run IDs. Keep
all fixture tasks paused. Owner A owns a quiet task Q with two old runs (the
newest is failed), a busy task P with **501 newer runs** (the newest is
successful), and a task N with no runs. Owner B owns task F with one run. The
browser identity also owns a separate task H with **exactly 50 sample runs** for
the scrolling check; an explicitly retained review fixture may serve as H.
Record H and any browser-identity mapping in the manifest. Seed sample history
through the run-store fixture adapter, rather than executing agents hundreds of
times. Use synthetic prompts and outputs; preserve unrelated tasks and their
enabled state.

1. As A, request `GET /api/autonomous/tasks` and
   `GET /api/autonomous/runs/latest`. Among Q, P, N and F, the task list contains
   Q, P and N; summaries contain Q's second run and P's 501st run, even though
   Q's runs precede all 501 busy runs. N has no summary, and F appears in neither
   response. Summaries contain only `run_id`, `task_id`, `status`, `started_at`
   and `finished_at`, with no prompts, responses or events.
2. As B, repeat both requests: only F is returned among Q, P, N and F. A's
   `GET /api/autonomous/tasks/{F}/runs` and B's equivalent request for Q return
   **403**. Also check the declared admin behavior separately: an admin may see
   Q, P and F in latest-run summaries. Use real authenticated caller
   sessions or approved owner tokens through the UI proxy; do not forge browser
   sessions. A trusted internal gateway-header test covers only the backend
   ownership boundary and must be recorded separately from proxy authentication.
3. In `/autonomous`, expand the fixture agent and compare schedule, timezone,
   prompt, latest run and status. Q shows its failed run, P its successful run,
   and N “No runs yet”; the owner's failed-last-run count includes Q. If the
   browser session differs from API owners A/B, use equivalent owned fixtures
   and record that mapping. Click Q's name, inspect the full prompt, then press
   Escape. Focus returns to Q's name.
4. Open **Run history** for H, reach and expand its oldest of 50 entries, then
   close by Escape and by the Close button. Do not use P here: its endpoint
   returns only the 500 newest runs, and the dialog has no pagination.
   The dialog fits the viewport, history scrolls inside it, the underlying page
   does not grow, and focus returns to the particular history control clicked.
5. Remove only manifest-scoped disposable fixtures and verify no residue.
   Retained review agents, chats and explicitly preserved sample tasks stay in
   place. Capture cleanup or deliberate retention in the run record.

**Adapters and evidence:**

- `ai_platform_engineering/autonomous_agents/tests/test_latest_runs.py` uses
  `mongomock_motor` for aggregation and mocked stores with FastAPI `TestClient`
  for owner/admin routing. This is automated contract coverage, not live MongoDB
  or authenticated-proxy evidence.
- `ui/src/components/autonomous/__tests__/AgentTaskTable.test.tsx` and
  `MyTasksPanel.test.tsx` cover table actions, dialog focus and summary failures
  in jsdom with mocked history/API data. They do not prove browser geometry.
- Required live adapters are the authenticated browser and HTTP client against
  the deployed UI proxy, plus the approved MongoDB run-store fixture adapter.
  Retain the source/image revisions, owner aliases/roles, fixture manifest,
  timestamp ordering, HTTP statuses and returned task/run IDs, summary field
  names, table/dialog screenshots, viewport/dialog/scroll measurements, returned
  focus and cleanup outcome. Keep identities, credentials and private evidence
  in the environment-owned run artifacts, not in this register.

Record adapter gaps explicitly. This register and inventory do not restore the old
Playwright runners, synthetic-cookie helpers or monolithic app endpoints. Port
only compatible assertions to current owning suites; track every remaining gap
in the run report and feature plan.

## Concurrent writes and directory scale

| ID | Steps | Expected result |
|---|---|---|
| CHAT-04.01 | Submit five simultaneous saves for the same client message ID in one new conversation, then repeat in another conversation | Each conversation contains one row and its total increments once. Distinct turns with identical text persist independently. Rewinding and re-saving the same client ID creates a new row that stale raw-ID updates cannot change |
| IDN-01.01 | Compare the picker, full and paged directories with over 100 visible teams, archived teams and overlapping KB grants | Pickers return only visible team labels and IDs without reading grant counts. Full and paginated views agree on counts and wildcard indicators. A KB lookup failure leaves other counts intact |
| MCP-05.04 | Start a chat bound to multiple allowed catalogs, then repeat with one unavailable tool | At most four catalogs initialize concurrently. A missing tool or the 10-second deadline ends admission even with stalled credentials. No queued catalog starts after refusal. Catalogs sharing a caller connection exchange a rotating token once. Disconnect during refresh remains final |
