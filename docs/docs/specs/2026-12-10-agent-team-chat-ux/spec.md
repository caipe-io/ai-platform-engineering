# Feature Specification: Calmer agent-team chat

**Feature Branch**: `prebuild/feat/agent-team-card-room` (stacked on `prebuild/feat/agent-team-slim-coordination`)  
**Created**: 2026-12-10
**Status**: Draft
**Input**: User description: "Replace the noisy Agent Handoff block in chat with one compact inline team card that puts the primary agent's
answer first, plus an Open room side panel with a live team graph, a members rail, one deduplicated team thread, and a transport inspector.
Works for live runs and saved receipts. Accessible: non-modal panel, text alternative for the graph, pause control and reduced motion, one
debounced polite live region."

## Overview

When a chat turn runs with Agent Teams, the chat shows an "Agent Handoff" block. Today that block lists the same run three times: a team
thread, a message flow (graph, message list, and task list), and teammate outputs. Every line carries transport labels ("A2A / SLIM
message", "Substrate broker"). Each teammate adds separate "started a task" and "finished a task" lines. The block sits above the primary
agent's answer and uses three levels of nested sections. Users report it looks noisy.

This feature replaces that block with two surfaces:

1. **Team card (inline)**: one compact card in the chat. It shows the primary agent's answer first, a small team graph, a progress count,
   and the latest few meaningful teammate messages.
2. **Team room (side panel)**: opened from the card. It shows a larger team graph, a members rail with each teammate's status and current
   action, one team thread with each item shown once, and an inspector for transport details.

Both surfaces work during a live run and when someone reopens a finished run from its saved receipt.

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Read the answer without wading through team activity (Priority: P1)

A user asks a question that runs with Agent Teams. While the team works, the chat shows one compact team card. When the run finishes, the
primary agent's combined answer appears at the top of the card, and the team activity collapses to a one-line summary below it.

**Why this priority**: This removes the noise users complained about. It's useful even with no graph and no panel.

**Independent Test**: Run a team turn with 6 teammates. Confirm that the chat shows exactly one team card, the answer is the first content
in it once the run finishes, and no teammate output or delivery appears more than once in the chat.

**Acceptance Scenarios**:

1. **Given** a team run is in progress, **When** the user views the chat, **Then** they see one team card with a progress count ("4 of 6
   teammates done") and a status ("Team is working").
2. **Given** a team run has finished, **When** the user views the chat, **Then** the primary agent's answer is the first content in the
   card, followed by a one-line summary (teammate count and message count) and an "Open room" control.
3. **Given** any team run, **When** the user reads the chat, **Then** no teammate output, delivery, or lifecycle event is listed more than
   once, and no line in the card carries a transport label by default.
4. **Given** a team run that a user opens from history, **When** the chat loads, **Then** the card shows the finished state with the saved
   answer and summary, with no loading flicker in the answer position.

---

### User Story 2 - Watch the team coordinate at a glance (Priority: P2)

While the team works, the card shows a small live graph of the teammates. Teammates that are working are highlighted, and links between
teammates show messages being sent and received. Next to the graph, a ticker shows the 3 most recent teammate messages that have content,
each as "sender → recipient · one-line gist".

**Why this priority**: It's the coordination view users asked for. It depends on the card from Story 1.

**Independent Test**: Start a live team run and confirm that the graph updates as teammates start, send, receive, and finish. Confirm that
the ticker shows only messages with content, never start or finish events.

**Acceptance Scenarios**:

1. **Given** a live run, **When** a teammate starts working, **Then** its node in the graph shows a working state within 1 second of the
   event arriving.
2. **Given** a live run, **When** a message is sent and then received, **Then** the link between the two teammates shows "sending" and then
   "received" as two different styles.
3. **Given** a live run, **When** more than 3 messages with content have arrived, **Then** the ticker shows only the latest 3, newest last.
4. **Given** a teammate keeps the same role between runs, **When** the user views any run, **Then** that teammate keeps the same color and
   the same graph position in the card, the room, and the thread.
5. **Given** the user prefers reduced motion, **When** the graph updates, **Then** states change without pulsing or travelling-dot animation.

---

### User Story 3 - Open the team room for the full picture (Priority: P2)

From the card, the user opens a side panel (the team room). The chat stays usable next to it. The room shows a larger graph, a members rail
(each teammate's handle, status, and current action, such as "Checking rollback risk"), and the team thread.

**Why this priority**: It gives depth without putting that depth in the chat stream. It builds on Stories 1 and 2.

**Independent Test**: Open the room during a live run and from a saved run. Confirm that the members rail and thread match the run's events,
and that the user can keep scrolling and typing in the chat while the room is open.

**Acceptance Scenarios**:

1. **Given** a team card, **When** the user activates "Open room", **Then** a side panel opens with a heading naming the run and a visible
   close button, and the chat behind it stays interactive.
2. **Given** the room is open, **When** the user presses Escape or the close button, **Then** the room closes and focus returns to the "Open
   room" control.
3. **Given** a live run, **When** a teammate's status changes, **Then** the members rail updates that teammate's status and current action.
4. **Given** the team thread, **When** it lists activity, **Then** each message with content appears once, with its recipients and their
   delivery state on that same entry. Start and finish events appear only as member status, not as thread lines.
5. **Given** a narrow viewport (under 768 px wide), **When** the room opens, **Then** it covers the chat as a full-width sheet with the same
   close behavior.

---

### User Story 4 - Inspect transport details when debugging (Priority: P3)

A developer or operator wants to know which messages went over A2A or SLIM, which tasks went through the Substrate broker, and whether each
teammate's actor was created or reused. They open the inspector inside the room and see these details per message and per teammate.

**Why this priority**: It keeps the current debugging value, but shows it only on request.

**Independent Test**: Open the inspector for a finished run and confirm that every delivery and task shown today in "Message flow" is listed
there, with its transport and status.

**Acceptance Scenarios**:

1. **Given** the room is open, **When** the user selects a thread entry or a graph link, **Then** the inspector shows that message's sender,
   recipients, transport, and delivery status.
2. **Given** the room is open, **When** the user opens the inspector without a selection, **Then** it lists all deliveries (A2A / SLIM) and
   all tasks (Substrate broker), each with its status, and each teammate's actor state (created or reused).
3. **Given** a saved run from an older receipt with no event timeline, **When** the inspector opens, **Then** it lists the deliveries the
   receipt records and says that timing isn't available for this run.

---

### Edge Cases

- **Run with no teammate messages** (all work done by tasks only): the graph shows the teammates with no links, the ticker reads "No
  teammate messages yet" during the run, and the summary shows 0 messages.
- **Teammate fails or never finishes**: its member status reads "Didn't finish". The card summary counts it apart from finished teammates
  ("5 of 6 done, 1 didn't finish"), and the answer still shows if the primary agent returned one.
- **Receipt fails to load** for a saved run: the card shows the answer if it's stored with the chat. The room shows "Couldn't load team
  activity" and a Retry control, with no endless loading text.
- **Older receipts without a chronological timeline**: the room shows contributions and deliveries without order or timing, and doesn't
  invent a timeline.
- **Unknown or extra teammate roles** (beyond the 6 known roles): they get a position and a color from a fallback set, and no two teammates
  in one run share a color.
- **Long teammate output**: the thread shows the first lines with a "Show more" control. The ticker gist is one line and truncates.
- **Many teammates (more than 8)**: the graph stays legible, with labels that don't overlap. The members rail scrolls with the panel, not on its own.
- **User navigates away mid-run and returns**: the card and room rebuild from the latest events with no duplicated entries.
- **Several team turns in one chat**: each turn has its own card. Opening a room shows that turn only and names it in the heading.

## Requirements *(mandatory)*

### Functional Requirements

#### Team card (inline)

- **FR-001**: The chat MUST show exactly one team card per team turn, replacing the current Agent Handoff block, its Message flow section,
  and its Teammate outputs section.
- **FR-002**: After the run finishes, the primary agent's answer MUST appear above the team summary, so the answer is the first thing the
  user reads for that turn.
- **FR-003**: The card MUST show a status ("Team is working", "Team finished") and a progress count of finished teammates
  out of total teammates.
- **FR-004**: During a live run, the card MUST show a small team graph and a ticker of the latest 3 teammate messages that have content.
  After the run finishes, both MUST collapse to a one-line summary: teammate count and message count.
- **FR-005**: The card MUST NOT list start or finish events as lines, and MUST NOT show transport labels (A2A, SLIM, Substrate) by default.
- **FR-006**: The card MUST provide an "Open room" control that opens the team room for that turn.

#### Team graph

- **FR-007**: The graph MUST show each teammate as a node with a status (queued, working, finished, didn't finish), and each message route
  as a link with a state (sending, received).
- **FR-008**: Each teammate MUST keep one color and one position for the whole run, and that color MUST be the same in the graph, members
  rail, ticker, and thread.
- **FR-009**: The graph MUST keep its proportions at any container width. Nodes and labels MUST NOT stretch or overlap.
- **FR-010**: The graph MUST have a text alternative that states the teammates, their status, and the message counts. A list in the room
  MUST give the same information in readable form.
- **FR-011**: Continuous motion in the graph, such as pulsing nodes or travelling dots, MUST stop when the user prefers reduced motion. It
  MUST also come with a visible pause control whenever motion can last more than 5 seconds.

#### Team room (side panel)

- **FR-012**: The room MUST open as a non-modal side panel with a heading and a visible close button. The chat MUST stay scrollable and
  usable while it's open.
- **FR-013**: The room MUST close on Escape and on the close button, and MUST return focus to the control that opened it.
- **FR-014**: The room MUST show a larger team graph, a members rail, and a team thread for one turn only.
- **FR-015**: The members rail MUST show, for each teammate, their handle, status, and a short current action (such as "Reviewing the brief"
  or "Waiting on 2 teammates").
- **FR-016**: The team thread MUST show each message with content once, with its sender, its text, and each recipient's delivery state on
  the same entry. It MUST show the primary agent's final result as the last entry.
- **FR-017**: On viewports under 768 px wide, the room MUST open as a full-width sheet with the same close behavior.

#### Transport inspector

- **FR-018**: The room MUST offer an inspector that is closed by default. It shows transport details: for each message, the transport (A2A /
  SLIM) and delivery status; for each task, the Substrate broker status; and for each teammate, whether the actor was created or reused.
- **FR-019**: Selecting a thread entry or a graph link MUST open the inspector on that item.
- **FR-020**: The inspector MUST list every delivery and task that the current Message flow section lists, so no debugging information is lost.

#### Live and saved runs

- **FR-021**: The card, room, and inspector MUST work both for live runs (built from streaming events) and for saved runs (built from the
  stored receipt), with the same layout in both.
- **FR-022**: For receipts without a chronological timeline, the room MUST show contributions and deliveries without ordering or timing, and
  say that timing isn't available.
- **FR-023**: If team activity can't load, the room MUST say so and offer Retry. Retry MUST NOT require closing and reopening anything.

#### Announcements

- **FR-024**: Status changes MUST be announced to assistive technology through one polite announcement per card, at most once every 5
  seconds, summarizing progress ("4 of 6 teammates finished"). Individual messages MUST NOT be announced.
- **FR-025**: Completion of the run MUST be announced once ("Team finished. Answer ready.").

### Non-Functional Requirements

- **NFR-001 (Calm by default)**: With the room closed, a finished team turn MUST take no more vertical space in the chat than its answer
  plus one summary line.
- **NFR-002 (Responsiveness)**: Live updates MUST appear in the card and room within 1 second of the event arriving, for runs with up to 12
  teammates and 100 messages, with no visible jank while scrolling the chat.
- **NFR-003 (Stability)**: New live events MUST NOT shift content the user is reading. The answer and the thread entries above the newest
  one MUST NOT move when the ticker or graph updates.
- **NFR-004 (Accessibility)**: All controls MUST work with the keyboard alone, have visible focus, and have targets of at least 24 by 24 px.
  Color MUST NOT be the only way status is conveyed: each status also has a text label or a shape.
- **NFR-005 (Themes)**: Card, room, and graph MUST be readable in light and dark themes with at least 4.5:1 text contrast and 3:1 contrast
  for status marks.
- **NFR-006 (Privacy)**: The room MUST show only teammates and messages from the user's own conversation, under the same access rules as the
  chat today.
- **NFR-007 (Neutral naming)**: User-facing copy MUST use generic terms (teammate, team room, message, task). Transport names appear only in
  the inspector.

### Key Entities

- **Team turn**: one chat turn that ran with a team. It has a teammate roster, a status, and the primary agent's answer.
- **Teammate**: a member of the turn's roster. It has a handle, a role, a stable color and position, a status, a current action, an output,
  and an actor state (created or reused).
- **Team message**: content one teammate sent to one or more teammates. It has a sender, a gist, full text, and a delivery state for each
  recipient. It's carried over A2A / SLIM.
- **Team task**: work the coordinator assigned to a teammate through the Substrate broker. It has a status and an optional result.
- **Team receipt**: the saved record of a finished turn. It has contributions, deliveries, and, in newer runs, an ordered event timeline.

## Success Criteria *(mandatory)*

### Measurable Outcomes

- **SC-001**: For the reference run (6 teammates, 9 messages), the lines of team activity in the chat with the room closed drop from more
  than 30 today (block expanded) to at most 5 during the run and 1 after it finishes.
- **SC-002**: Each teammate output and each delivery appears at most once in the chat and at most once in the room's thread (today: up to 3 times).
- **SC-003**: In a task test, at least 9 of 10 users find the primary agent's answer within 3 seconds of a team run finishing.
- **SC-004**: In a task test, at least 8 of 10 users correctly name which teammate is still working during a live run, using only the card.
- **SC-005**: Every delivery and task in today's Message flow can be found in the inspector within 2 interactions.
- **SC-006**: Automated accessibility checks report zero serious or critical issues on the card and room. A keyboard-only walkthrough can
  open the room, move through every control, and close it again with focus restored.
- **SC-007**: With reduced motion on, nothing in the card or room moves continuously.

## Assumptions

- The roster, events (started, sending, received, finished), teammate outputs, and receipts the chat uses today give enough data for every
  view here. No new backend data is required, except "didn't finish", which is inferred when a run ends without a teammate's finish event.
- "Current action" labels come from each teammate's role, as they do today ("Checking risks"), plus derived waiting states ("Waiting on 2 teammates").
- The ticker's one-line gist is the first line of the teammate's message, shortened. No extra summarization is generated.
- The graph animates by default when the user has no reduced-motion preference, with a pause control.
- The room is closed by default. It opens only when the user asks.
- The current Agent Handoff block is removed, not kept as an option.
- Run duration and a "stopped" state aren't recorded today, so the summary omits them (amended during planning).

## Out of Scope

- Changes to how teammates are picked, provisioned, or grouped (team picker, actor provisioning, group creation).
- Negotiation or consensus features (confidence scores, convergence verdicts, shared plans).
- A room view that spans several turns or conversations.
- Replaying a run over time (a timeline scrubber or swimlanes). This could follow as a separate feature.
- Changes to the transport, broker, or the receipt format.
- Editing, retrying, or messaging individual teammates from the room.
