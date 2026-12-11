# Feature Specification: Agent Team Room

**Feature Branch**: `prebuild/feat/agent-team-identity` (stacked)

**Created**: 2026-12-11

**Status**: Draft

**Builds on**: [Agent Team identity and admission](../2026-12-11-agent-team-identity/spec.md)

**Input**: "Show the Team Room beside the chat in two panes, with a live graph of teammates and the chatter between them; let teammates answer each other, not just hand work forward."

## Overview

- **Problem**: an `@team` turn shows only a progress line. The owner can't see who is working, what each teammate sent to whom, or why a teammate sat out. Teammates also never respond to each other: work only flows forward.
- **Goal**: a Team Room pane beside the chat shows the team as a live graph and a feed of what teammates said to each other. Analysts get one reply round in which they read their peers' notes and respond.

```mermaid
flowchart LR
  chat[Chat pane] --- room[Team room pane]
  room --> graph[Graph: who is working, who sent what]
  room --> feed[Feed: messages, replies, handoffs, room notices]
  feed -. select .-> graph
```

## User Scenarios & Testing *(mandatory)*

### User Story 1 - Watch the team work beside the chat (Priority: P1)

The owner sends `@team …`. A Team Room pane opens next to the chat. Each teammate appears as a node; it shows as working, done or sat out. Edges animate while work is sent and turn solid once delivered.

**Independent Test**: send `@team` in a chat with three teammates; the room opens and every node reaches done.

**Acceptance Scenarios**:

1. **Given** a chat with SLIM teammates, **When** the owner sends `@team …`, **Then** the room opens beside the chat without hiding the composer.
2. **Given** a running turn, **When** a teammate starts or finishes, **Then** its node updates within the chat's polling interval.
3. **Given** a teammate that was refused, **When** the room shows the turn, **Then** that node is dashed and the feed says why.

### User Story 2 - Read the team chatter (Priority: P1)

Below the graph, a feed lists what each teammate sent and to whom, their replies to each other, deliveries, and room notices. Selecting a feed item highlights its edges.

**Independent Test**: after a turn, the feed holds one message per teammate and one reply per analyst; selecting one highlights the matching edges.

**Acceptance Scenarios**:

1. **Given** a finished turn, **When** the owner opens it in the room, **Then** the feed replays the same items in the same order.
2. **Given** a teammate whose Use permission was revoked, **When** the room loads, **Then** no text from that turn is shown: a live turn keeps its graph, and a finished turn says it can't be shown.
3. **Given** the filter "Handoffs", **When** applied, **Then** only delivery items remain.

### User Story 3 - Teammates answer each other (Priority: P2)

With two or more analysts, after the first analysis each analyst receives its peers' notes over SLIM and replies once. The editor receives both the analyses and the replies.

**Independent Test**: a turn with reviewer and risk produces one reply from each, and the editor's input includes them.

**Acceptance Scenarios**:

1. **Given** fewer than 50 seconds left in the turn budget, **When** the analysts finish, **Then** the reply round is skipped and the editor runs on the first notes.
2. **Given** one analyst, **Then** there is no reply round.

### Edge Cases

- Narrow screens: the room stacks below the chat.
- Reduced motion: edges change style without animation.
- Screen readers: the feed is a list; new items are announced politely by count, not by full text.
- No SLIM teammates: the room control is not shown.

## Requirements *(mandatory)*

- **FR-001**: The room MUST be available only to the chat owner, in chats with SLIM teammates.
- **FR-002**: The room MUST open automatically when an `@team` turn starts, unless the owner closed it in this chat.
- **FR-003**: The graph MUST show each teammate's state: waiting, working, done, sat out.
- **FR-004**: The feed MUST show, in order: room notices, messages (sender, recipients, text), replies, and deliveries.
- **FR-005**: Teammate text MUST render as plain text, capped per item, and MUST be withheld when any teammate in the turn has lost Use permission.
- **FR-006**: A finished turn MUST replay from stored activity.
- **FR-007**: The worker MUST run at most one reply round, only with two or more analysts and enough remaining time.
- **FR-008**: Audit events MUST stay free of message text.

## Success Criteria *(mandatory)*

- **SC-001**: The owner can name every teammate's state and who sent what to whom, without leaving the chat.
- **SC-002**: A replayed turn matches its live feed item for item.
- **SC-003**: A turn with the reply round finishes within the existing 2-minute turn budget.

## Assumptions

- Polling (10 s, plus focus) is fast enough for the first release; streaming the room is a later change.
- Actor templates accept peer notes as contributions; no template change is needed for replies.
