import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TeamGraph } from "../TeamGraph";
import { buildTeamView } from "@/lib/coordination/team-view";
import { finishedActivity, liveActivity, receipt } from "@/lib/coordination/__test-utils__/team-run";

describe("TeamGraph", () => {
  it("names the graph and gives every node a non-color status cue", () => {
    const { container } = render(<TeamGraph view={buildTeamView(liveActivity)} size="compact" />);
    expect(screen.getByRole("img", { name: "6 teammates: 2 finished, 2 working. 5 messages, 4 received." })).toBeInTheDocument();
    expect(container.querySelectorAll('[data-cue="finished"]')).toHaveLength(2);
    expect(container.querySelectorAll(".team-ring")).toHaveLength(2);
    expect(container.querySelector("svg")).not.toHaveAttribute("preserveAspectRatio", "none");
  });

  it("draws sending links dashed and received links solid", () => {
    const { container } = render(<TeamGraph view={buildTeamView(liveActivity)} size="compact" />);
    expect(container.querySelector('[data-link="risk:editor"]')).toHaveAttribute("data-state", "sending");
    expect(container.querySelector('[data-link="summarizer:reviewer"]')).toHaveAttribute("data-state", "received");
  });

  it("keeps each teammate in its place as events arrive", () => {
    const { container, rerender } = render(<TeamGraph view={buildTeamView(liveActivity)} size="full" />);
    const before = container.querySelector('[data-handle="risk"]')!.getAttribute("transform");
    rerender(<TeamGraph view={buildTeamView({ ...liveActivity, live: { ...liveActivity.live!, events: receipt.events! } })} size="full" />);
    expect(container.querySelector('[data-handle="risk"]')!.getAttribute("transform")).toBe(before);
  });

  it("offers Pause only while the team is working", async () => {
    const { container, rerender } = render(<TeamGraph view={buildTeamView(liveActivity)} size="compact" />);
    const button = screen.getByRole("button", { name: "Pause" });
    expect(button).not.toHaveAttribute("aria-pressed");
    await userEvent.click(button);
    expect(container.querySelector(".team-graph")).toHaveAttribute("data-paused");
    expect(screen.getByRole("button", { name: "Play" })).toBeInTheDocument();
    rerender(<TeamGraph view={buildTeamView(finishedActivity, receipt)} size="compact" />);
    expect(screen.queryByRole("button", { name: /Pause|Play/ })).not.toBeInTheDocument();
  });
});
