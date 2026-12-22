---
description: "Task list template for feature implementation"
---

# Tasks: [FEATURE NAME]

**Input**: [Specification](./spec.md) and [plan](./plan.md)

<!-- Replace placeholders with concrete tasks and exact paths. Preserve completed
tasks on regeneration. Number new tasks sequentially without collisions.
Use [P] only for independent work on different files with no unmet dependencies.
Use [US1], [US2], etc. only on story tasks. Omit irrelevant examples and empty
sections. Link existing guidance instead of copying it. -->

## Phase 1: Setup

- [ ] T001 [Prepare the required environment or configuration in path.]

## Phase 2: Foundational

- [ ] T002 [Complete the shared prerequisite in path before starting stories.]

## Phase 3: User Story 1 - [Title] (Priority: P1)

<!-- Repeat this phase for each story in priority order. Put requested test
tasks first and confirm the failure before implementing the behavior. -->

**Goal**: [Outcome and requirement IDs]

**Independent Test**: [Action and observable result, or link to acceptance scenario]

- [ ] T003 [P] [US1] [Verify the acceptance scenario in test path.]
- [ ] T004 [US1] [Implement the behavior in path.]

**Checkpoint**: [How to confirm the story works independently.]

## Phase N: Polish & Cross-Cutting Concerns

- [ ] T005 [Update affected guides and regression cases at their paths.]
- [ ] T006 [Run applicable AGENTS.md quality gates and verify acceptance criteria.]

## Dependencies & Execution Order

[Show story dependencies and parallel task IDs per story.]

## Implementation Strategy

[Identify the first usable increment and any rollout constraints.]
