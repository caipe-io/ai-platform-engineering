// assisted-by Codex Codex-sonnet-4-6

import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { AgentTimeline } from "../DynamicAgentTimeline";
import type { TimelineData } from "@/types/dynamic-agent-timeline";

jest.mock("@/components/shared/timeline", () => ({
  CollapsibleSection: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div>,
  TaskList: () => null,
}));

jest.mock("@/components/dynamic-agents/AgentAvatar", () => ({
  AgentAvatar: () => <span data-testid="agent-avatar" />,
}));

jest.mock("@/components/dynamic-agents/FileTree", () => ({
  FileTree: () => null,
}));

jest.mock("../WorkflowRunCard", () => ({
  WorkflowRunCard: () => null,
}));

function renderTimeline(data: TimelineData) {
  return render(
    <AgentTimeline
      data={data}
      files={[]}
      tasks={[]}
      isLatestMessage={true}
    />,
  );
}

describe("AgentTimeline", () => {
  it("keeps completed turns with warnings expanded until the user collapses them", async () => {
    const data: TimelineData = {
      isStreaming: false,
      hasTools: true,
      finalAnswer: "Ready now.",
      segments: [
        {
          type: "warning",
          id: "warning-1",
          message: "MCP server is starting up and not ready yet.",
        },
        {
          type: "status",
          id: "status-1",
          status: "done",
        },
      ],
    };

    renderTimeline(data);

    const toggle = screen.getByRole("button", { name: /view execution details/i });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(/MCP server is starting up/i)).toBeInTheDocument();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(toggle).toHaveAttribute("aria-expanded", "false");
    });
  });

  it.each([
    ["completed", false],
    ["streaming", true],
  ])("shows a long %s Agent Team answer in full", (_state, isStreaming) => {
    const height = jest.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(2000);
    const finalAnswer = "Summary\n\nFindings\n\nRisk: low\n\nRecommendation: approve";
    render(
      <AgentTimeline
        data={{ isStreaming, hasTools: false, finalAnswer, segments: [] }}
        files={[]}
        tasks={[]}
        isLatestMessage={true}
        teamActivity={true}
      />,
    );

    const answer = screen.getByText(/Recommendation: approve/);
    expect(answer).toBeVisible();
    expect(screen.queryByRole("button", { name: /show more/i })).not.toBeInTheDocument();
    for (let node: HTMLElement | null = answer; node; node = node.parentElement) {
      expect(node.style.maxHeight).toBe("");
    }
    height.mockRestore();
  });
});
