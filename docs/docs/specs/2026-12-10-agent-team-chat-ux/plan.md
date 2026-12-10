# Implementation Plan: Calmer agent-team chat

**Branch**: `prebuild/feat/agent-team-card-room` (stacked on `prebuild/feat/agent-team-slim-coordination` → #3261 → #3272) |
**Date**: 2026-12-10 | **Spec**: [spec.md](./spec.md)
**Input**: Feature specification from `docs/docs/specs/2026-12-10-agent-team-chat-ux/spec.md`

## Summary

Add an inline team card and a non-modal team room to the chat, both fed by one pure function that derives a deduplicated `TeamView`
from the team activity data the chat already receives (live events or a saved receipt). The graph is hand-written SVG with fixed role
slots, CSS-only motion gated on reduced-motion preference, and a pause control. Transport details move into a closed-by-default
disclosure in the room. No backend, storage, or dependency changes.

## Technical Context

**Language/Version**: TypeScript 5 (Next.js 16, React 19)
**Primary Dependencies**: existing only (Tailwind CSS, lucide-react icons, project `Button`); no new packages
**Storage**: N/A (reads the team activity collection added by the base branch; no schema change)
**Testing**: Jest with React Testing Library (unit tests for derivation, component tests for card, graph, room, and panel integration)
**Target Platform**: modern evergreen browsers (Baseline widely available; `closedby` treated as progressive enhancement)
**Project Type**: web application (UI only, `ui/`)
**Performance Goals**: live updates rendered within 1 s of event arrival for 12 teammates / 100 messages (NFR-002)
**Constraints**: no layout shift above the newest entry (NFR-003); 24 px targets; 4.5:1 text and 3:1 mark contrast in both themes
**Scale/Scope**: about 6 new files (1 lib, 4 components, tests), 1 edited file (`DynamicAgentChatPanel.tsx`), docs update

## Constitution Check

*GATE: Must pass before Phase 0 research. Re-check after Phase 1 design.*

| Principle | Status | Notes |
| --------- | ------ | ----- |
| I. Worse is Better | Pass | Fixed graph slots, not a layout engine; native `details` and `dialog`; answer keeps its existing renderer |
| II. YAGNI | Pass | Dropped run duration and "stopped" state from the spec instead of adding backend fields; no replay or swimlanes |
| III. Rule of Three | Pass | One derivation replaces three; no shared abstractions beyond it |
| IV. Composition | Pass | Card, graph, room take data and callbacks via props; derivation is a pure function |
| V. Specs as Source of Truth | Pass | Spec amended (FR-002, FR-003, FR-004) where data limits applied |
| VI. CI Gates | Pass | Jest, ESLint, and `tsc` gates listed in quickstart; must pass before PR |
| VII. Security by Default | Pass | Teammate output rendered as text, never HTML; no new inputs or endpoints |

**Post-design re-check**: Pass. Phase 1 artifacts add no dependencies, endpoints, or storage.

## Project Structure

### Documentation (this feature)

```text
docs/docs/specs/2026-12-10-agent-team-chat-ux/
├── spec.md
├── plan.md
├── research.md
├── data-model.md
├── quickstart.md
├── contracts/ui-contract.md
├── checklists/requirements.md
└── tasks.md            # created by /speckit.tasks
```

### Source Code (repository root)

```text
ui/src/
├── lib/coordination/
│   ├── team-view.ts                     # NEW: buildTeamView + selectors (pure)
│   └── __tests__/team-view.test.ts      # NEW
├── components/chat/team/
│   ├── TeamCard.tsx                     # NEW: inline card + debounced announcer
│   ├── TeamGraph.tsx                    # NEW: SVG graph, pause control
│   ├── TeamRoom.tsx                     # NEW: non-modal dialog, members, thread, inspector
│   ├── team.css                         # NEW: reduced-motion-gated keyframes
│   └── __tests__/                       # NEW: TeamCard, TeamGraph, TeamRoom tests
└── components/chat/
    ├── DynamicAgentChatPanel.tsx        # EDIT: render TeamCard; host room column
    └── __tests__/DynamicAgentChatPanel.team-card.test.tsx  # NEW: integration
docs/docs/ui/chat-workspace.md           # EDIT: document card and room
```

**Structure Decision**: UI-only change in the existing Next.js app. New team components live in their own `components/chat/team/`
folder so the 3,600-line chat panel only gains the mount points.

## Database migrations

N/A — no `db-migration.md`. The feature reads the existing team activity records and changes no schema or index.

## Delivery

- Lands as one PR stacked on `prebuild/feat/agent-team-slim-coordination`.
- The preview-only Agent Handoff components in the restore worktree are reference material and are not committed.
- Modern Web Guidance (dialog, motion, accessibility, content-first noise reduction) informed R3, R4, R7, and R9.

## Complexity Tracking

None.
