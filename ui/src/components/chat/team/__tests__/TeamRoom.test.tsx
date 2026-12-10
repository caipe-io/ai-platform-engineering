import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TeamRoom, TeamRoomSheet } from "../TeamRoom";
import { finishedActivity, legacyReceipt, liveActivity, partialReceipt, receipt } from "@/lib/coordination/__test-utils__/team-run";

describe("TeamRoom", () => {
  it("opens as a region with members, a deduplicated thread, and transport details", async () => {
    const load = jest.fn().mockResolvedValue(receipt);
    render(<TeamRoom activity={finishedActivity} load={load} onClose={jest.fn()} />);
    expect(screen.getByRole("region", { name: "Team room" })).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Team room" })).toHaveFocus();
    const members = await screen.findByRole("list", { name: "Teammates" });
    expect(within(members).getAllByRole("listitem")).toHaveLength(6);
    const thread = screen.getByRole("list", { name: "Team thread" });
    expect(thread.textContent).not.toMatch(/started a task|finished a task/);
    expect(within(thread).getAllByText("@summarizer")).toHaveLength(1);
    expect(within(thread).getByText(/final result/)).toBeInTheDocument();
    const details = screen.getByText("Transport details").closest("details")!;
    expect(details).not.toHaveAttribute("open");
    expect(details).toHaveTextContent("actor created");
    expect(details).toHaveTextContent("Substrate broker");
  });

  it("closes from the close button and Escape", async () => {
    const onClose = jest.fn();
    render(<TeamRoom activity={liveActivity} load={jest.fn()} onClose={onClose} />);
    await userEvent.click(screen.getByRole("button", { name: "Close team room" }));
    screen.getByRole("heading", { name: "Team room" }).focus();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("shows what each teammate is doing while live", () => {
    render(<TeamRoom activity={liveActivity} load={jest.fn()} onClose={jest.fn()} />);
    expect(within(screen.getByRole("list", { name: "Teammates" })).getByText("Working · Checking risks")).toBeInTheDocument();
  });

  it("retries a failed load without closing", async () => {
    const load = jest.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(receipt);
    render(<TeamRoom activity={finishedActivity} load={load} onClose={jest.fn()} />);
    expect(await screen.findByText("Couldn't load team activity.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("list", { name: "Teammates" })).toBeInTheDocument());
  });

  it("explains legacy and partial receipts", async () => {
    const { unmount } = render(<TeamRoom activity={finishedActivity} load={jest.fn().mockResolvedValue(legacyReceipt)} onClose={jest.fn()} />);
    expect(await screen.findByText("Timing isn't available for this run.")).toBeInTheDocument();
    unmount();
    render(<TeamRoom activity={finishedActivity} load={jest.fn().mockResolvedValue(partialReceipt)} onClose={jest.fn()} />);
    expect(await screen.findByText("1 teammate didn't finish")).toBeInTheDocument();
  });
});

describe("TeamRoomSheet", () => {
  beforeAll(() => {
    // jsdom implements <dialog> without showModal().
    // Like browsers, move focus to the first button so the test checks the room overrides it.
    HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) {
      this.setAttribute("open", "");
      this.querySelector("button")?.focus();
    };
  });

  it("covers the screen as a modal dialog and closes on Escape", async () => {
    const onClose = jest.fn();
    render(<TeamRoomSheet activity={liveActivity} load={jest.fn()} onClose={onClose} />);
    const sheet = screen.getByRole("dialog", { name: "Team room" });
    expect(sheet).toHaveAttribute("open");
    expect(within(sheet).getByRole("region", { name: "Team room" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Team room" })).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
