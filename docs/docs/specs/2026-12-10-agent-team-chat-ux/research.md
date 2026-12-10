# Research: Calmer agent-team chat

All decisions favor the constitution's "Worse is Better" and YAGNI principles: no new dependencies, no backend changes, one derivation
function feeding every view.

## R1. One derived view model instead of three derivations

- **Decision**: Add one pure function that turns live activity or a saved receipt into a single `TeamView` (teammates, messages, tasks,
  final result, counts). The card, graph, room, thread, and inspector all read from it.
- **Rationale**: The preview UI derived the same run three times (thread entries, flow deliveries, teammate outputs), which is where the
  duplication users saw came from. One function makes FR-016 and SC-002 ("shown once") a unit-testable property.
- **Alternatives considered**: Keep per-view derivations and dedupe each one (rejected: three places to keep in sync); move derivation to
  the server (rejected: live events already arrive client-side, and the receipt format stays unchanged per Out of Scope).

## R2. Graph rendering

- **Decision**: Hand-written inline SVG with a fixed `viewBox` and the default aspect-ratio behavior (`xMidYMid meet`). Teammates sit on
  an ellipse in roster order with the editor (fan-in role) at the center; unknown roles take the next free slot. Links are quadratic
  curves between node centers.
- **Rationale**: Six to twelve nodes with known roles don't need a layout engine. Fixed slots satisfy FR-008 (stable positions). Default
  aspect-ratio handling fixes the preview's stretching (`preserveAspectRatio="none"`), satisfying FR-009.
- **Alternatives considered**: d3-force or a graph library (rejected: new dependency, non-deterministic positions, supply-chain review
  per constitution VII); HTML nodes over an SVG layer as in the preview (rejected: that is what caused label drift at narrow widths).

## R3. Motion, reduced motion, and pause

- **Decision**: Two CSS animations only, both declared inside `@media (prefers-reduced-motion: no-preference)`: a travelling dash on links
  in the "sending" state and a fading ring on working nodes. A Pause/Play button toggles a `data-paused` attribute that sets
  `animation-play-state: paused`. The button shows only while the run is live, because animation stops when the run finishes.
- **Rationale**: Opting in to motion inside `no-preference` is the pattern the Modern Web Guidance motion guide recommends. The pause
  control meets WCAG 2.2.2 (motion lasting more than 5 seconds next to other content), which `prefers-reduced-motion` alone doesn't.
  The button label changes between "Pause" and "Play", so it doesn't also set `aria-pressed`.
- **Alternatives considered**: SVG `<animateMotion>` dots as in the mockup (rejected: SMIL ignores the media query and needs script to
  pause); static by default with opt-in motion (kept as a fallback if user testing finds the default too busy).

## R4. Team room element and placement

- **Decision**: The room is a `<dialog>` opened with `show()` (non-modal, not in the top layer), rendered as a sibling column to the chat
  body inside the chat panel. At 768 px and wider it takes `min(26rem, 40%)` of the width and the chat column shrinks. Below 768 px it
  is absolutely positioned over the chat body as a full-width sheet. It has a level-2 heading, a visible Close button,
  `closedby="closerequest"`, and an `Escape` key handler as a fallback where `closedby` isn't supported (Safari). On close, focus goes back
  to the "Open room" button.
- **Rationale**: Modern Web Guidance dialog rule 2 ("user keeps working in the page") calls for a non-modal dialog with a visible close
  button. A sibling column keeps the composer and messages unobscured (WCAG 2.4.11). `show()` rather than the `open` attribute follows the
  guide. Returning focus explicitly covers browsers that don't restore focus for non-modal dialogs.
- **Alternatives considered**: `<dialog popover="auto">` (rejected: light dismiss closes the room when the user clicks in the chat);
  `<dialog popover="manual">` (rejected: top layer overlays the chat and hides the composer on desktop); a modal `showModal()` drawer
  (rejected: makes the chat inert, contradicting FR-012).

## R5. Answer-first placement

- **Decision**: The card renders after the turn's user message while the run is live. When the turn's final primary answer exists, the
  card renders directly after that answer and collapses to the one-line summary.
- **Rationale**: Satisfies amended FR-002 without changing how chat messages render or how the answer is streamed.
- **Alternatives considered**: Embedding the answer inside the card (rejected: duplicates the existing message renderer, actions, and
  copy/feedback controls).

## R6. Colors

- **Decision**: Reuse the existing `agentMentionColor(handle, handles)` helper for every teammate color, applied to SVG through
  `currentColor`.
- **Rationale**: Mentions, the members rail, ticker, thread, and graph then share one source of color (FR-008), already checked for
  light and dark contrast.
- **Alternatives considered**: A new palette (rejected: a second color system).

## R7. Announcements

- **Decision**: One visually hidden `role="status"` element per card. A trailing debounce of 5 seconds updates its text with a progress
  summary ("4 of 6 teammates finished"); completion updates it once with "Team finished. Answer ready." Individual messages are never
  announced.
- **Rationale**: Matches FR-024 and FR-025 and the accessibility guide's advice to centralize and debounce live regions.
- **Alternatives considered**: Announcing each event (rejected: noisy for screen-reader users, the same problem the feature fixes).

## R8. "Didn't finish" and legacy receipts

- **Decision**: For live runs, a teammate with a "started" event and no "finished" event when the activity stops being live is "didn't
  finish". For receipts, the count is `participantCount − contributions.length`; those teammates have no handle, so the room shows
  "1 teammate didn't finish" without naming it. Receipts without `events` render contributions in stored order with a note that timing
  isn't available (FR-022).
- **Rationale**: Uses only data that exists today.
- **Alternatives considered**: Recording failures server-side (rejected: backend change, out of scope).

## R9. Transport inspector

- **Decision**: A `<details>` section at the bottom of the room, closed by default, titled "Transport details". Selecting a thread entry or
  graph link sets it open, scrolls the matching row into view, and highlights it.
- **Rationale**: Native disclosure needs no script for open/close and works with the keyboard and screen readers, per the
  content-first noise reduction guidance ("move secondary content behind on-demand disclosure").
- **Alternatives considered**: A tab in the room (rejected: tab widgets need custom ARIA and keyboard handling).
