# Tasks: Agent Team Room

- [x] T001 [US3] Worker: `round` on frames, `discuss` phase with time guard, `replies` in result, frame limit 72 — `deploy/agentbridge-slim/team_worker.py` + tests
- [x] T002 [US3] BFF: accept round-2 frames; `replies`, `unavailable` in live progress and activity record; delivery accounting — `ui/src/lib/coordination/slim-team.server.ts`, `slim-activity.server.ts`, `ui/src/lib/chat-coordination.ts` + tests
- [x] T003 [US2] Activity details API returns `replies`, `unavailable` — `ui/src/app/api/chat/conversations/[id]/agents/route.ts`, `ui/src/hooks/use-chat-coordination.ts`
- [x] T004 [US1,US2] `buildRoomFeed()` pure model + tests — `ui/src/components/chat/team-room/room-model.ts`
- [x] T005 [US1] `TeamRoom` pane: graph, filters, feed, turn picker, a11y — `ui/src/components/chat/team-room/TeamRoom.tsx`
- [x] T006 [US1] Mount in `DynamicAgentChatView.tsx`; auto-open on a live turn; toggle in chat header
- [x] T007 Docs: Team Room section in `docs/docs/ui/chat-workspace.md`
- [x] T008 Quality gates; deploy to the validation stack; end-to-end run
  - Two `@team` turns: 5 teammates admitted, 1 refused (`DENY_NO_IDENTITY`), 13 SLIM deliveries including the reply round.
  - Room opened live, stayed open after the turn, replayed older turns; filters and close/reopen worked.
  - Fixed during the run: OpenSSL 3 libraries in the worker image, token tmpfs ownership in Compose, room closing when the turn ended.
- [x] T009 Browser regression test — `ui/e2e/rbac/chat-team-room.spec.ts`, in `npm run test:e2e:rbac-regression`
  - Mocked team activity: a live turn with a refused teammate and the reply round, then an older finished turn.
  - Covers auto-open, graph and feed text, filters, selection, the room staying open after the turn, turn picker replay, close and reopen, and the chat's minimum width.
  - Add a case to the regression matrix once this branch picks up the matrix from main.
