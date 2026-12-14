import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { AddChatAgentDialog } from "../AddChatAgentDialog";
import type { ChatCoordination } from "@/hooks/use-chat-coordination";

jest.mock("@/components/ui/agent-picker", () => ({ AgentPicker: ({ value, onChange, options, ariaLabel }: { value: string; onChange: (id: string) => void; options: { value: string; label: string }[]; ariaLabel: string }) =>
  <select aria-label={ariaLabel} value={value} onChange={event => onChange(event.target.value)}><option value="">Choose</option>{options.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select> }));
it("joins an existing registry participant from chat using its namespaced ID", async () => {
  const addAgent = jest.fn().mockResolvedValue(undefined);
  const coordination = { primaryAgentId: "agent-primary", agents: [], canManage: true, available: true,
    availableAgents: [{ _id: "agent-helper", name: "Local helper" }, { _id: "a2a-remote-example", name: "Example remote", execution_harness_id: "a2a_remote" }], addAgent,
  } as unknown as ChatCoordination;
  render(<AddChatAgentDialog coordination={coordination} />);
  fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
  expect(screen.getByRole("option", { name: "Local helper" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "Example remote" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Agent source" }), { target: { value: "a2a" } });
  expect(screen.queryByRole("option", { name: "Local helper" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Coordination agent" }), { target: { value: "a2a-remote-example" } });
  fireEvent.click(screen.getByRole("button", { name: "Join chat" }));
  await waitFor(() => expect(addAgent).toHaveBeenCalledWith("a2a-remote-example", "example-remote"));
});

it("finds an approved teammate by skill and attaches its registry identity", async () => {
  const addAgent = jest.fn().mockResolvedValue(undefined);
  const listDirectoryAgents = jest.fn().mockResolvedValue([
    { id: "a2a-remote-example", name: "Summary helper", skills: ["natural_language_generation/summarization"] },
    { id: "a2a-remote-secondary", name: "Review helper", skills: ["language/review"] },
  ]);
  const coordination = {
    primaryAgentId: "agent-primary", agents: [], canManage: true, available: true,
    availableAgents: [], addAgent, listDirectoryAgents,
  } as unknown as ChatCoordination;
  render(<AddChatAgentDialog coordination={coordination} />);
  fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Agent source" }), { target: { value: "directory" } });
  fireEvent.click(screen.getByRole("combobox", { name: "Skill", exact: true }));
  await screen.findByRole("option", { name: /summarization/i });
  fireEvent.change(screen.getByRole("searchbox", { name: "Search skills by keyword" }), { target: { value: "summar" } });
  fireEvent.click(screen.getByRole("option", { name: /summarization/i }));
  expect(screen.getByRole("option", { name: "Summary helper" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: "Review helper" })).not.toBeInTheDocument();
  expect(listDirectoryAgents).toHaveBeenCalledTimes(1);
  fireEvent.change(screen.getByRole("combobox", { name: "Coordination agent" }), { target: { value: "a2a-remote-example" } });
  fireEvent.click(screen.getByRole("button", { name: "Join chat" }));
  await waitFor(() => expect(addAgent).toHaveBeenCalledWith("a2a-remote-example", "summary-helper"));
});

it("says when the chosen teammate runs in a sandbox instead of describing remote tools", () => {
  const coordination = { primaryAgentId: "agent-primary", agents: [], canManage: true, available: true,
    availableAgents: [{ _id: "a2a-remote-example", name: "Example remote", execution_harness_id: "a2a_remote" },
      { _id: "a2a-remote-secondary", name: "Second remote", execution_harness_id: "a2a_remote" }],
    runtimes: { "a2a-remote-example": "claude-code" }, addAgent: jest.fn(),
  } as unknown as ChatCoordination;
  render(<AddChatAgentDialog coordination={coordination} />);
  fireEvent.click(screen.getByRole("button", { name: "Add agent" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Agent source" }), { target: { value: "a2a" } });
  fireEvent.change(screen.getByRole("combobox", { name: "Coordination agent" }), { target: { value: "a2a-remote-example" } });
  expect(screen.getByText(/Runs in a Claude Code sandbox with no tools/)).toBeInTheDocument();
  expect(screen.queryByText(/runs its own tools/)).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("combobox", { name: "Coordination agent" }), { target: { value: "a2a-remote-secondary" } });
  expect(screen.queryByText(/sandbox/)).not.toBeInTheDocument();
  expect(screen.getByText(/runs its own tools/)).toBeInTheDocument();
});
