# Quickstart: validate the team card and room

## Automated

```bash
cd ui
npx jest src/lib/coordination/__tests__/team-view.test.ts src/components/chat/team
npx eslint src/lib/coordination/team-view.ts src/components/chat/team
npx tsc --noEmit -p .
```

## Manual (local UI with a team-enabled chat)

1. Start a chat with the six skill teammates joined and send a team request.
2. **Live card**: one card under your message with "Team is working", a progress count, a mini graph, and at most three ticker rows. No
   "started a task" lines and no transport labels.
3. **Pause**: select Pause; graph motion stops. Turn on reduced motion in the OS; reload; nothing moves continuously.
4. **Room**: select Open room. The chat column narrows and stays scrollable; the composer stays usable. Press Escape; focus returns to
   Open room.
5. **Finished**: the answer appears, followed by one summary line. Reopen the room: members show finished, the thread lists each
   message once, the final result is last.
6. **Inspector**: open Transport details; every delivery and task from the run is listed with its transport and status. Select a thread
   entry; the inspector opens on it.
7. **History**: reload the page and reopen the chat. The card shows the finished state with no flicker in the answer position.
8. **Narrow**: resize below 768 px; the room opens as a full-width sheet and closes the same way.
9. **Screen reader**: during a run, progress is announced at most every 5 seconds; completion is announced once.

## Reference run counts (SC-001)

For 6 teammates and 9 messages: at most 5 lines of team activity during the run and 1 after it, with the room closed.
