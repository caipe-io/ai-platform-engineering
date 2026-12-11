# Implementation Plan: Agent Team Room

**Spec**: [spec.md](./spec.md)

## Technical context

- **Worker** (`deploy/agentbridge-slim/team_worker.py`): progress frames gain `round` (1 or 2). New `discuss` phase between `analyze` and `edit`. Result gains `replies`.
- **BFF** (`ui/src/lib/coordination/`): accept round-2 frames, store `replies` and `unavailable` in live progress and in the saved activity record; return them with the activity API.
- **UI** (`ui/src/components/chat/team-room/`): `TeamRoom` pane in `DynamicAgentChatView`, between chat and the context panel. Pure `buildRoomFeed()` turns events into graph state and feed items.

```mermaid
sequenceDiagram
  participant W as Team worker
  participant B as BFF
  participant M as Mongo
  participant U as Team room
  W->>B: started / sending / handoff / finished {round}
  B->>M: slim_progress.events, outputs, replies
  U->>B: GET /agents (every 10 s)
  B-->>U: slim_activity.live {events, outputs, replies, unavailable}
  U->>U: buildRoomFeed() -> graph + feed
```

## Frame budget

| Phase | Frames (max) |
|---|---|
| Round 1 (today) | 30 + result |
| Reply round, 4 analysts | 4 starts + 4 finishes + 12 sends + 12 deliveries = 32 |
| Total | 63, limit set to 72 |

## Decisions

- Reply text is a separate field (`replies`), so first analyses stay intact for replay.
- The editor receives each analyst's note with its reply appended; role keys stay letters only.
- Reply round runs only if 50 s or more of the 118 s worker budget remain.
- No new collection; the existing activity record carries the new fields.

## Constitution check

- Security: text gated by the same Use recheck as today; plain-text rendering; audit unchanged.
- Tests beside components; no new dependencies.
