# Implementation Plan: [FEATURE]

**Branch**: `[YYYY-MM-DD-feature-name]` | **Date**: [DATE] | **Spec**: [spec.md](./spec.md)

## Summary

[Link the requirement and explain the approach. Reference existing guides and
contracts. Omit unused sections and remove instructions from the final plan.]

## Technical Context

**Language/Version**: [Runtime]

**Primary Dependencies**: [Relevant libraries]

**Storage**: [Persisted state or N/A]

**Testing**: [Checks and affected regression case IDs]

**Target Platform**: [Deployment target]

**Project Type**: [Component type]

**Performance Goals**: [Measurable targets]

**Constraints**: [Compatibility and security boundaries]

**Scale/Scope**: [Expected workload]

## Constitution Check

[Check .specify/memory/constitution.md before Phase 0 research and after
Phase 1 design. Resolve open questions and unjustified violations before proceeding.]

## Project Structure

**Structure Decision**: [List affected repository paths and existing modules to reuse.]

## Implementation Phases

[Order changes by dependency. Tie decisions and verification to requirement IDs.
Link relevant research, data models, contracts and quickstart checks.]

## Database migrations

<!-- For stateless work set Storage to N/A and omit this section and the file. -->

[Link db-migration.md or its technology-specific equivalent for persisted storage.
State whether operator action is required or the release is a no-op. Cover schema,
constraints, index rationale linked to data-model.md, safe batch sizes, idempotent
backfills and deduplication as applicable. Include environment differences, backup,
rollback or restore steps, and verification.]

## Complexity Tracking

[Only for justified exceptions. Explain the violation, need and rejected simpler alternative.]
