# UI contract: team card, graph, and room

Props and accessible structure that tests assert. Names are the accessible names screen readers and tests use.

## TeamCard

```ts
interface TeamCardProps {
  activity: SlimTeamActivitySummary;
  load: (turnId: string, signal: AbortSignal) => Promise<SlimTeamActivityDetails>;
  roomOpen: boolean;
  onOpenRoom: (turnId: string, opener: HTMLButtonElement) => void;
}
```

| State | Visible content | Accessible structure |
| ----- | --------------- | -------------------- |
| Live | "Team is working", "N of M teammates done", mini graph, ticker (up to 3 rows), Open room | `section` "Team activity"; see notes below |
| Finished | one line: "M teammates · K messages", Open room | same `section`; no ticker, no graph |

- Live state: one visually hidden, debounced `role="status"`; the ticker is a `ul` named "Latest teammate messages".
- No line contains "A2A", "SLIM", or "Substrate" (FR-005, NFR-007).
- Open room is a `button` with `aria-expanded` reflecting `roomOpen` and `aria-controls` pointing at the room.

## TeamGraph

```ts
interface TeamGraphProps {
  view: TeamView;
  size: "compact" | "full";
  onSelectLink?: (sender: string, recipient: string) => void;
}
```

- `svg` with `role="img"` and an accessible name from a `<title>`: for example "6 teammates: 4 finished, 2 working. 9 messages, 7
  received." (FR-010)
- Each node has a text label (compact: two-letter initials; full: handle) and a non-color status cue: finished nodes show a check mark,
  working nodes a ring, didn't-finish nodes a cross.
- Links: dashed while `sending`, solid when `received`.
- Pause/Play `button` rendered only while `view.state === "working"`.
- In `full` size, links are focusable buttons named "Message from @a to @b" when `onSelectLink` is set.

## TeamRoom

```ts
interface TeamRoomProps {
  turnId: string;
  activity: SlimTeamActivitySummary;
  load: TeamCardProps["load"];
  onClose: () => void; // caller returns focus to the opener
}
```

- `dialog` opened with `show()`, `closedby="closerequest"`, named by its level-2 heading "Team room".
- Regions in order: graph (`full`), members rail (`ul` named "Teammates"; each `li` has handle, status text, action), team thread (`ol`
  named "Team thread"), `details` with `summary` "Transport details".
- Close `button` named "Close team room". `Escape` closes it.
- Load failure: text "Couldn't load team activity." and a `button` "Retry" that reloads without closing the room (FR-023).
- Legacy receipt: text "Timing isn't available for this run." (FR-022)

## Chat panel integration

- `DynamicAgentChatPanel` renders one `TeamCard` per turn that has a `SlimTeamActivitySummary`: after the user message while live, after
  the turn's final primary answer once present (research R5).
- At most one room is open at a time; opening another turn's room replaces it.
