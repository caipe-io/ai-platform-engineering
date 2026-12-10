# Tasks: Calmer agent-team chat

**Input**: Design documents from `docs/docs/specs/2026-12-10-agent-team-chat-ux/`
**Prerequisites**: plan.md, spec.md, research.md, data-model.md, contracts/ui-contract.md, quickstart.md

**Tests**: Included. `.specify/TESTING.md` requires every acceptance criterion to become an automated test (Jest + React Testing
Library). Write each story's tests first and confirm they fail before implementing.

**Paths**: All source paths are relative to `ui/src/` unless they start with `docs/`.

## Format: `[ID] [P?] [Story] Description`

- **[P]**: can run in parallel (different files, no dependency on an unfinished task)
- **[Story]**: user story from spec.md (US1–US4)

---

## Phase 1: Setup

- [x] T001 Create the folders `components/chat/team/` and `components/chat/team/__tests__/`, and an empty `components/chat/team/team.css`
  imported by `components/chat/team/TeamGraph.tsx` (create the file with a placeholder export)
- [x] T002 [P] Add shared test fixtures for a 6-teammate run in `lib/coordination/__test-utils__/team-run.ts`: a live activity
  mid-run (2 finished, 2 working, 2 queued, 5 messages, 1 still sending), the same run finished as a receipt with `events`, a legacy
  receipt without `events`, and a receipt with 5 of 6 contributions (one didn't finish). Use roles from `SLIM_TEAM_ROLES` and handles
  `summarizer`…`editor`

---

## Phase 2: Foundational (blocks all stories)

**Purpose**: the single derivation every view reads (research R1, data-model.md).

- [x] T003 Write failing unit tests in `lib/coordination/__tests__/team-view.test.ts` covering: live and receipt inputs produce the same
  `messages` for the same run; each message appears once with all recipients on it; a recipient never moves from `received` to
  `sending`; member status transitions and `didNotFinish` for live-ended and receipt cases; `counts`; `finalResult` is the editor's
  output; `hasTimeline` is false for legacy receipts; `gist` is the first non-empty line capped at 120 characters; unknown roles get the
  next free `slot`; `latestGists(view, 3)` returns newest last; `links(view)` keeps the strongest state; `progressText` for both
  "4 of 6 teammates finished" and "5 of 6 done, 1 didn't finish"
- [x] T004 Implement `buildTeamView`, `latestGists`, `links`, and `progressText` with the `TeamView`, `TeamMember`, `TeamMessage`, and
  `TeamTask` types in `lib/coordination/team-view.ts` so T003 passes. Pure functions only; no React imports. Reference the preview
  derivations (`fromEvents`, `fromReceipt`, `liveFlow`, `receiptFlow`) in the restore worktree's `Slim*.tsx` for event semantics, but
  don't copy their duplication

**Checkpoint**: `npx jest lib/coordination/__tests__/team-view.test.ts` passes.

---

## Phase 3: User Story 1 — Read the answer without wading through team activity (P1) 🎯 MVP

**Goal**: one compact card per team turn; answer above a one-line summary once finished; no duplicates, no transport labels.

**Independent test**: render the chat panel with the 6-teammate fixtures; exactly one team section, no repeated outputs or deliveries,
no "A2A", "SLIM", or "Substrate" text, and the finished answer appears before the summary line.

### Tests for User Story 1

- [x] T005 [P] [US1] Write failing tests in `components/chat/team/__tests__/TeamCard.test.tsx` for: live state shows "Team is working"
  and "2 of 6 teammates done" (Acceptance 1); finished state shows exactly one summary line "6 teammates · 9 messages" and an Open room
  button (Acceptance 2); no text matches `/A2A|SLIM|Substrate|started a task|finished a task/` in either state (Acceptance 3, FR-005);
  Open room has `aria-expanded` and `aria-controls` (contract)
- [ ] T006 [P] [US1] Write failing integration tests in `components/chat/__tests__/DynamicAgentChatPanel.team-card.test.tsx` for: one
  card per turn with team activity; while live the card follows the user message; once the turn's final primary answer exists the card
  follows that answer (research R5, FR-002); reopening from history renders the finished card with no loading text in the answer
  position (Acceptance 4)

### Implementation for User Story 1

- [x] T007 [US1] Implement `components/chat/team/TeamCard.tsx` per contracts/ui-contract.md (live and finished states, Open room
  button, `section` named "Team activity"), reading only from `buildTeamView`. Leave a slot for the graph and ticker (filled in US2)
- [x] T008 [US1] Mount `TeamCard` in `components/chat/DynamicAgentChatPanel.tsx`: build a turn → `SlimTeamActivitySummary` map from
  `coordination.slimActivity`, render the card after the user message while live and after the turn's final primary answer once present,
  once per turn
- [ ] T009 [US1] Make T005 and T006 pass; confirm SC-001 counts with the fixtures (at most 5 lines live, 1 finished) in the integration
  test

**Checkpoint**: US1 works on its own; the chat shows a calm card with the answer first.

---

## Phase 4: User Story 2 — Watch the team coordinate at a glance (P2)

**Goal**: mini live graph and a 3-row ticker in the card, stable colors and slots, reduced motion and pause.

**Independent test**: with live fixtures, the graph reflects member and link states, the ticker shows only the newest 3 messages with
content, and the pause control toggles motion.

### Tests for User Story 2

- [x] T010 [P] [US2] Write failing tests in `components/chat/team/__tests__/TeamGraph.test.tsx` for: `svg` with `role="img"` and a
  `<title>` naming teammates, status counts, and message counts (FR-010); each node has a non-color status cue (check, ring, cross);
  sending links are dashed and received links solid (Acceptance 2); a teammate keeps its slot across re-renders with new events
  (Acceptance 4); the Pause button renders only while working and toggles `data-paused` and its label between "Pause" and "Play" without
  `aria-pressed` (FR-011); the SVG has no `preserveAspectRatio="none"` (FR-009)
- [x] T011 [P] [US2] Extend `components/chat/team/__tests__/TeamCard.test.tsx` with: the ticker `ul` "Latest teammate messages" shows at
  most 3 rows, newest last, each "@sender → @recipient · gist" (Acceptance 3); start and finish events never appear in the ticker; a
  node's working state appears after a `started` event is added (Acceptance 1)

### Implementation for User Story 2

- [x] T012 [US2] Implement `components/chat/team/TeamGraph.tsx` per research R2 and the contract: fixed `viewBox`, ellipse slots with the
  editor at the center, quadratic links, labels (`compact` initials, `full` handles), colors from `agentMentionColor` via `currentColor`,
  status cues, Pause/Play button while working
- [x] T013 [P] [US2] Write the keyframes in `components/chat/team/team.css`: travelling dash on `[data-state="sending"]` links and a
  fading ring on working nodes, both only inside `@media (prefers-reduced-motion: no-preference)`; `[data-paused] *` sets
  `animation-play-state: paused` (research R3, SC-007)
- [x] T014 [US2] Add the compact graph and ticker to `components/chat/team/TeamCard.tsx` for the live state using `latestGists` and
  `links`; reserve fixed heights so updates don't shift content (NFR-003)
- [x] T015 [US2] Make T010 and T011 pass

**Checkpoint**: US1 and US2 both work; the card shows live coordination calmly.

---

## Phase 5: User Story 3 — Open the team room for the full picture (P2)

**Goal**: non-modal room with full graph, members rail, deduplicated thread; chat stays usable.

**Independent test**: open the room from a live card and from a saved card; members and thread match the fixtures; Escape and Close
return focus to Open room; the chat input stays focusable.

### Tests for User Story 3

- [x] T016 [P] [US3] Write failing tests in `components/chat/team/__tests__/TeamRoom.test.tsx` for: a `dialog` named "Team room" opened
  non-modally with a "Close team room" button (Acceptance 1, FR-012); Escape and Close call `onClose` (Acceptance 2); the members rail
  `ul` "Teammates" lists handle, status text, and action for each teammate (Acceptance 3, FR-015); the thread `ol` "Team thread" lists
  each message once with recipient states and ends with the final result, with no start or finish lines (Acceptance 4, FR-016); load
  failure shows "Couldn't load team activity." and Retry reloads without remounting (FR-023); legacy receipt shows "Timing isn't
  available for this run." (FR-022); "1 teammate didn't finish" for the 5-of-6 receipt
- [ ] T017 [P] [US3] Extend `components/chat/__tests__/DynamicAgentChatPanel.team-card.test.tsx` with: opening the room keeps the
  composer focusable and the message list scrollable; closing returns focus to the Open room button (Acceptance 2); opening a second
  turn's room replaces the first; the heading names the turn (edge case: several team turns)

### Implementation for User Story 3

- [x] T018 [US3] Implement `components/chat/team/TeamRoom.tsx` per research R4 and the contract: `dialog` opened with `show()` from a ref,
  `closedby="closerequest"`, Escape `keydown` fallback, level-2 heading, full `TeamGraph`, members rail, thread (long text collapsed
  behind "Show more"), receipt loading with abort, error with Retry, legacy note. Render teammate text as plain text only
- [ ] T019 [US3] Host the room in `components/chat/DynamicAgentChatPanel.tsx`: wrap the chat body in a flex row; when a room is open
  render it as a sibling column (`min(26rem, 40%)` at ≥768 px) or an absolutely positioned full-width sheet below 768 px (Acceptance 5,
  FR-017); track the open turn id and the opener button and refocus it on close (FR-013)
- [x] T020 [US3] Make T016 and T017 pass

**Checkpoint**: US1–US3 work; depth is available without crowding the chat.

---

## Phase 6: User Story 4 — Inspect transport details when debugging (P3)

**Goal**: transport details on request, with nothing lost from the preview's Message flow.

**Independent test**: open Transport details for a finished fixture and find every delivery (A2A / SLIM), every task (Substrate
broker), and each actor's created or reused state.

### Tests for User Story 4

- [ ] T021 [P] [US4] Extend `components/chat/team/__tests__/TeamRoom.test.tsx` with: `details` "Transport details" is closed by default
  (FR-018); open, it lists every delivery with transport and status, every task with Substrate broker status, and actor created or
  reused per teammate (Acceptance 2, FR-020); selecting a thread entry or a graph link opens it and highlights the matching row
  (Acceptance 1, FR-019); legacy receipt lists recorded deliveries with the no-timing note (Acceptance 3)

### Implementation for User Story 4

- [ ] T022 [US4] Add the Transport details section to `components/chat/team/TeamRoom.tsx` (research R9), wire `onSelectLink` from the
  full graph and selection from thread entries to open the `details`, scroll the row into view, and highlight it
- [ ] T023 [US4] Make T021 pass

**Checkpoint**: all four stories work independently.

---

## Phase 7: Polish and cross-cutting

- [x] T024 [P] Add the debounced announcer to `components/chat/team/TeamCard.tsx` (one visually hidden `role="status"`, 5-second trailing
  debounce of `progressText`, one completion message) and tests for it in `components/chat/team/__tests__/TeamCard.test.tsx` using fake
  timers (FR-024, FR-025)
- [ ] T025 [P] Add edge-case tests in `components/chat/team/__tests__/TeamCard.test.tsx` and `TeamRoom.test.tsx`: run with no messages
  ("No teammate messages yet", 0 messages); more than 8 teammates render without overlapping labels (assert distinct slots); unknown
  roles get distinct colors within the run
- [x] T026 [P] Update `docs/docs/ui/chat-workspace.md` "AgentBridge SLIM preview" section: describe the team card, Open room, members,
  thread, and Transport details; remove any remaining Agent Handoff wording
- [x] T027 Run the gates from quickstart.md: `npx jest lib/coordination components/chat/team components/chat/__tests__/DynamicAgentChatPanel`,
  `npx eslint` on all changed files, `npx tsc --noEmit -p .`, and markdown lint on changed docs with `.github/linters/.markdownlint.yml`
- [ ] T028 Run the manual quickstart checks (live, pause, reduced motion, room, finished, inspector, history, narrow, screen reader) in
  the local UI and record results in the PR description
- [x] T029 Scan the diff for internal product names, hostnames, or endpoints before committing (public repository rule), then commit
  with `git commit -s`

---

## Dependencies and execution order

- **Setup (T001–T002)** → **Foundational (T003–T004)** → stories.
- **US1 (T005–T009)** depends only on Foundational. It's the MVP.
- **US2 (T010–T015)** depends on US1's card (T007).
- **US3 (T016–T020)** depends on Foundational and the card's Open room button (T007); it can proceed in parallel with US2 except for
  shared edits to `TeamGraph.tsx` (T012 must land before T018 uses the full graph).
- **US4 (T021–T023)** depends on US3's room (T018).
- **Polish (T024–T029)** after the stories it touches.

## Parallel opportunities

- T002 alongside T001.
- Within each story, the test tasks marked [P] (T005/T006, T010/T011, T016/T017) can be written in parallel.
- T013 (CSS) alongside T012 (graph component).
- T024, T025, T026 in parallel once US1–US4 are done.

### Example: User Story 1

```text
In parallel: T005 (TeamCard tests) and T006 (panel integration tests)
Then: T007 (TeamCard) → T008 (mount in panel) → T009 (green)
```

## Implementation strategy

1. **MVP**: Setup, Foundational, then US1. Stop and validate: the chat shows one calm card with the answer first.
2. **Increment**: US2 (live graph and ticker), then US3 (room), then US4 (inspector).
3. Each increment ends green on its tests and keeps the earlier stories passing.
4. Deliver as one PR stacked on `prebuild/feat/agent-team-slim-coordination` after Polish.

## Implementation notes (2026-12-10)

- Fixtures live in `lib/coordination/__test-utils__/` because Jest treats every file under `__tests__/` as a suite.
- T019 changed: the room opens in the Workspace sidebar's Agent Teams tab, in place of the agent list, instead of a
  separate column or overlay. `ChatView` owns which run's room is open, so the card and the sidebar stay in step.
  Opening it expands a collapsed sidebar; collapsing the sidebar or picking another tab closes it. Below 768 px, where
  the sidebar is a short strip under the chat, the room is a full-screen modal sheet (`TeamRoomSheet`) instead. Focus moves to the room's heading and returns to Open room.
- T024 changed: the announcer is one chat-level `TeamStatus` (the card moves under the answer when a run finishes). It
  throttles progress to one message every five seconds and announces completion once.
- Not done yet: T006 and T017 (chat panel integration tests), T021–T023 (select a thread entry or graph link to jump to its
  transport row), T025 (edge-case tests).
- T028 manual checks on the preview (2026-12-10): default chatbot with no admin setting, admin enable, live card, ticker,
  Pause, finished one-line card under the answer, Open room, Escape and focus return, Transport details, mobile sheet,
  narrow chat column, reduced-motion CSS, and status announcements all passed. Not checked with a real screen reader.
- Agent Teams are off until an administrator enables them (Admin → Agent Coordination); see `docs/docs/ui/chat-workspace.md`.
