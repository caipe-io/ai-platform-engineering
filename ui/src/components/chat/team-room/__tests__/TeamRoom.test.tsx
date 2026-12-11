import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ChatCoordination } from "@/hooks/use-chat-coordination";
import { TeamRoom } from "../TeamRoom";

const live = {
  turnId: "turn-2", participantCount: 2, deliveries: 1,
  live: {
    teammates: [{ role: "summarizer" as const, handle: "summary" }, { role: "reviewer" as const, handle: "review" }],
    events: [
      { type: "started" as const, role: "summarizer" as const },
      { type: "finished" as const, role: "summarizer" as const },
      { type: "handoff" as const, role: "summarizer" as const, recipient: "reviewer" as const },
      { type: "started" as const, role: "reviewer" as const },
    ],
    outputs: { summarizer: "Six points about the draft." },
    unavailable: [{ handle: "proof", role: "evidence" as const, reason: "DENY_NOT_APPROVED" as const }],
  },
};

function coordination(overrides: Partial<ChatCoordination> = {}): ChatCoordination {
  return { slimActivity: [live], ...overrides } as ChatCoordination;
}

it("shows the live graph, chatter and refusals, and filters the feed", () => {
  const onClose = jest.fn();
  render(<TeamRoom coordination={coordination()} onClose={onClose} />);
  expect(screen.getByRole("heading", { name: "Team room" })).toBeInTheDocument();
  expect(screen.getByText("Live")).toBeInTheDocument();
  expect(screen.getByRole("img", { name: /@review, reviewer, working/ })).toBeInTheDocument();
  expect(screen.getByText("Six points about the draft.")).toBeInTheDocument();
  expect(screen.getByText(/@proof sat out: its Directory record isn't approved/)).toBeInTheDocument();

  const message = screen.getAllByRole("button", { pressed: false }).find(button => button.textContent?.includes("@summary"))!;
  fireEvent.click(message);
  expect(message).toHaveAttribute("aria-pressed", "true");

  fireEvent.click(screen.getByRole("button", { name: "Handoffs" }));
  expect(screen.queryByText("Six points about the draft.")).not.toBeInTheDocument();
  expect(screen.getByText("Delivered over SLIM")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "Close team room" }));
  expect(onClose).toHaveBeenCalled();
});

it("replays a finished turn from stored activity", async () => {
  const loadSlimActivity = jest.fn().mockResolvedValue({
    contributions: [{ handle: "review", role: "reviewer", result: "Stored note", actorCreated: false, receivedFrom: [] }],
    events: [{ type: "started", role: "reviewer" }, { type: "finished", role: "reviewer" }],
    replies: {},
  });
  render(<TeamRoom coordination={coordination({
    slimActivity: [{ turnId: "turn-1", participantCount: 1, deliveries: 0 }], loadSlimActivity,
  })} onClose={() => undefined} />);
  await waitFor(() => expect(screen.getByText("Stored note")).toBeInTheDocument());
  expect(loadSlimActivity).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Live")).not.toBeInTheDocument();
});

it("says where to start when there is no team turn yet", () => {
  render(<TeamRoom coordination={coordination({ slimActivity: [] })} onClose={() => undefined} />);
  expect(screen.getByText(/Start a message with @team/)).toBeInTheDocument();
});
