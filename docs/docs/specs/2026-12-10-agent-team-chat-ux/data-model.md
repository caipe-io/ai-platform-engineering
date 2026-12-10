# Data model: Calmer agent-team chat

No persisted data changes. These are client-side view types derived from the existing `SlimTeamActivitySummary`,
`SlimTeamLiveActivity`, and `SlimTeamActivityDetails` in `ui/src/lib/chat-coordination.ts`.

## Inputs (existing, unchanged)

| Type | Source | Used for |
| ---- | ------ | -------- |
| `SlimTeamActivitySummary` | `coordination.slimActivity[]` per turn | turn id, participant count, delivery count, optional `live` |
| `SlimTeamLiveActivity` | streamed while the run is live | roster (`role`, `handle`), ordered events, per-role outputs |
| `SlimTeamActivityDetails` | `coordination.loadSlimActivity(turnId)` | contributions (handle, role, result, actor state, senders), optional events |

## TeamView (derived)

Built by one pure function, `buildTeamView(input)`, where `input` is either `{ live, participantCount, deliveries }` or
`{ receipt, participantCount, deliveries }`.

| Field | Type | Rule |
| ----- | ---- | ---- |
| `state` | `"working" \| "finished"` | `"working"` when built from `live`, else `"finished"` |
| `teammates` | `TeamMember[]` | roster order; live roster or receipt contributions |
| `messages` | `TeamMessage[]` | one per sender per exchange; never duplicated (FR-016) |
| `tasks` | `TeamTask[]` | one per teammate (Substrate broker work) |
| `finalResult` | `{ handle, text } \| undefined` | the editor's (fan-in role's) finished output |
| `counts` | `{ total, finished, didNotFinish, messages, deliveries }` | `total` = `participantCount`; `deliveries` = received recipients |
| `hasTimeline` | `boolean` | `true` for live, or receipt with `events` |

### TeamMember

| Field | Type | Rule |
| ----- | ---- | ---- |
| `handle` | `string` | as given |
| `role` | `SlimTeamRole \| undefined` | unknown roles allowed in receipts |
| `slot` | `number` | stable graph position: role index in `SLIM_TEAM_ROLES`, else next free slot |
| `status` | `"queued" \| "working" \| "finished" \| "didNotFinish"` | see transitions below |
| `action` | `string \| undefined` | role label while working ("Checking risks"); "Waiting on N teammates" while waiting for handoffs |
| `actorCreated` | `boolean \| undefined` | receipt only; shown in the inspector |

**Status transitions**: `queued → working` on `started`; `working → finished` on `finished`. When built from a receipt (run no longer
live), any roster member still `queued` or `working` becomes `didNotFinish`. Status never moves backwards.

### TeamMessage

| Field | Type | Rule |
| ----- | ---- | ---- |
| `id` | `string` | `${senderRole}:to:${"editor" \| "peers"}` (matches the worker's two exchanges) |
| `sender` | `string` | handle |
| `text` | `string \| undefined` | sender's output |
| `gist` | `string \| undefined` | first non-empty line of `text`, max 120 characters |
| `recipients` | `{ handle, state: "sending" \| "received" }[]` | a recipient's state never moves from `received` back to `sending` |
| `order` | `number` | index of first event; `undefined` order for legacy receipts |

### TeamTask

| Field | Type | Rule |
| ----- | ---- | ---- |
| `handle` | `string` | teammate |
| `status` | `TeamMember["status"]` | mirrors the member |

## Derived selectors

- `latestGists(view, 3)`: the three most recent messages that have a `gist`, newest last (FR-004, ticker).
- `links(view)`: unique `(sender, recipient)` pairs with the strongest state seen (`received` over `sending`) for the graph (FR-007).
- `progressText(view)`: "4 of 6 teammates finished" or "5 of 6 done, 1 didn't finish" for the card and the announcer.
