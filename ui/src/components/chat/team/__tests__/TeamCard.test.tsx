import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TeamCard, TeamStatus } from "../TeamCard";
import { finishedActivity, liveActivity } from "@/lib/coordination/__test-utils__/team-run";

const TRANSPORT_NOISE = /A2A|SLIM|Substrate|started a task|finished a task/;

describe("TeamCard", () => {
  it("shows live progress, a compact graph, and at most three ticker rows", () => {
    render(<TeamCard activity={liveActivity} roomOpen={false} onOpenRoom={jest.fn()} />);
    const section = screen.getByRole("region", { name: "Team activity" });
    expect(within(section).getByText("Team is working")).toBeInTheDocument();
    expect(within(section).getByText(/2 of 6 teammates finished/)).toBeInTheDocument();
    expect(within(section).getByRole("img", { name: /6 teammates: 2 finished, 2 working/ })).toBeInTheDocument();
    const rows = within(screen.getByRole("list", { name: "Latest teammate messages" })).getAllByRole("listitem");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent("@risk");
    expect(rows[1]).toHaveTextContent("One risk: the canary has no alert.");
    expect(rows[2]).toHaveTextContent("@reviewer");
    expect(section.textContent).not.toMatch(TRANSPORT_NOISE);
  });

  it("collapses to one summary line once the team finishes", () => {
    render(<TeamCard activity={finishedActivity} roomOpen={false} onOpenRoom={jest.fn()} />);
    const section = screen.getByRole("region", { name: "Team activity" });
    expect(within(section).getByText("6 teammates · 7 messages")).toBeInTheDocument();
    expect(within(section).queryByRole("img")).not.toBeInTheDocument();
    expect(within(section).queryByRole("list")).not.toBeInTheDocument();
    expect(section.textContent).not.toMatch(TRANSPORT_NOISE);
  });

  it("opens the room from an accessible button", async () => {
    const onOpenRoom = jest.fn();
    const { rerender } = render(<TeamCard activity={finishedActivity} roomOpen={false} onOpenRoom={onOpenRoom} />);
    const button = screen.getByRole("button", { name: "Open room" });
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(button).toHaveAttribute("aria-controls", "team-room");
    await userEvent.click(button);
    expect(onOpenRoom).toHaveBeenCalledWith("turn-1", button);
    rerender(<TeamCard activity={finishedActivity} roomOpen onOpenRoom={onOpenRoom} />);
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

});

describe("TeamStatus", () => {
  it("announces progress at most once per five seconds, then once when the team finishes", () => {
    jest.useFakeTimers();
    try {
      const { rerender } = render(<TeamStatus activity={[liveActivity]} />);
      const status = screen.getByRole("status");
      expect(status).toHaveTextContent("");
      act(() => { jest.advanceTimersByTime(4999); });
      expect(status).toHaveTextContent("");
      act(() => { jest.advanceTimersByTime(1); });
      expect(status).toHaveTextContent("2 of 6 teammates finished");
      // Frequent refreshes still announce within five seconds.
      const later = { ...liveActivity, live: { ...liveActivity.live!, events: [...liveActivity.live!.events, { type: "handoff" as const, role: "risk" as const, recipient: "editor" as const }, { type: "finished" as const, role: "risk" as const }] } };
      rerender(<TeamStatus activity={[later]} />);
      act(() => { jest.advanceTimersByTime(2000); });
      rerender(<TeamStatus activity={[{ ...later }]} />);
      act(() => { jest.advanceTimersByTime(3000); });
      expect(status).toHaveTextContent("3 of 6 teammates finished");
      rerender(<TeamStatus activity={[finishedActivity]} />);
      act(() => { jest.advanceTimersByTime(0); });
      expect(status).toHaveTextContent("Team finished. 6 of 6 teammates finished.");
    } finally {
      jest.useRealTimers();
    }
  });

  it("stays quiet for runs that were already finished", () => {
    render(<TeamStatus activity={[finishedActivity]} />);
    expect(screen.getByRole("status")).toHaveTextContent("");
  });
});
