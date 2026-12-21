import { fireEvent, render, screen, within } from "@testing-library/react";

import { AgentSuggestions } from "@/components/dynamic-agents/AgentSuggestions";
import type { AgentSuggestion } from "@/types/agent-suggestion";
import { SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH } from "@/types/slack-rebac";

jest.mock("@/lib/config", () => ({
  ...jest.requireActual("@/lib/config"),
  getConfig: (key: string) => key === "appName" ? "Example App" : jest.requireActual("@/lib/config").getConfig(key),
}));

const endpoint = "/api/dynamic-agents/suggestions";
const changeId = "chg_00112233-4455-4677-8899-aabbccddeeff";
const pendingSuggestion: AgentSuggestion = {
  id: "suggestion-1",
  agentId: "example-agent",
  agentName: "Example Agent",
  channelId: "CEXAMPLE",
  createdAt: "2026-01-01T10:00:00Z",
  correction: "Please use the date in the request.",
  instruction: "Read the date from the request.",
  channelInstructions: "Use plain language.",
  revision: "revision-1",
  status: "pending",
  globalAvailable: true,
};

const fetchSpy = jest.spyOn(globalThis, "fetch");

function response(data: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: async () => data } as Response;
}

function loaded(suggestion = pendingSuggestion) {
  return response({ success: true, data: [suggestion] });
}

function expectAction(action: string, fields?: object) {
  expect(fetchSpy).toHaveBeenLastCalledWith(endpoint, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({
      id: pendingSuggestion.id,
      revision: pendingSuggestion.revision,
      action,
      ...fields,
    }),
  }));
}

afterEach(() => fetchSpy.mockReset());

it("lists pending suggestions in the agent queue", async () => {
  fetchSpy.mockResolvedValueOnce(loaded());
  render(<AgentSuggestions agentId="example-agent" />);

  expect(await screen.findByRole("link", { name: /Example Agent.*Review suggestion/ }))
    .toHaveAttribute("href", "/dynamic-agents/suggestions?agentId=example-agent&id=suggestion-1");
  expect(fetchSpy).toHaveBeenCalledWith(`${endpoint}?agentId=example-agent`, expect.objectContaining({ cache: "no-store" }));
  expect(screen.queryByText(pendingSuggestion.correction)).not.toBeInTheDocument();
});

it("shows the current instructions and requires confirmation before appending an edit", async () => {
  fetchSpy.mockResolvedValueOnce(loaded()).mockResolvedValueOnce(response({ success: true, data: {} }));
  render(<AgentSuggestions agentId="example-agent" id="suggestion-1" />);

  expect(await screen.findByText("Use plain language.")).toBeInTheDocument();
  expect(screen.getByText(pendingSuggestion.correction)).toBeInTheDocument();
  const instruction = screen.getByRole("textbox", { name: "Instruction to append" });
  expect(instruction).toHaveValue("Read the date from the request.");
  fireEvent.change(instruction, { target: { value: "  Use the date supplied in the request.  " } });
  fireEvent.click(screen.getByRole("button", { name: "Apply to Slack channel" }));

  const dialog = screen.getByRole("dialog", { name: "Append to this Slack channel?" });
  expect(within(dialog).getByText("Use the date supplied in the request.")).toBeInTheDocument();
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm channel change" }));

  expect(await screen.findByText("Applied")).toBeInTheDocument();
  expectAction("apply_channel", { instruction: "Use the date supplied in the request." });
  expect(screen.queryByRole("button", { name: "Apply to Slack channel" })).not.toBeInTheDocument();
});

it.each([["web", "Example App chat"], ["webex", "Webex direct message"]] as const)(
  "shows %s feedback without a channel action", async (source, label) => {
    fetchSpy.mockResolvedValueOnce(loaded({ ...pendingSuggestion, source, channelId: undefined, channelInstructions: "" }));
    render(<AgentSuggestions agentId="example-agent" id="suggestion-1" />);
    expect(screen.getByText(/Review written feedback from Example App, Slack and Webex/)).toBeInTheDocument();
    expect(await screen.findByText(new RegExp(label))).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Apply to/ })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Propose global change" })).toBeEnabled();
  },
);

it("links to the editor when global proposals are disabled", async () => {
  fetchSpy.mockResolvedValueOnce(loaded({ ...pendingSuggestion, source: "web", channelId: undefined, globalAvailable: false }));
  render(<AgentSuggestions agentId="example-agent" id="suggestion-1" />);
  expect(await screen.findByRole("link", { name: "Agent Builder" })).toHaveAttribute("href", "/dynamic-agents?agent=example-agent");
  expect(screen.queryByRole("button", { name: "Propose global change" })).not.toBeInTheDocument();
});

it("confirms the exact Webex space for an owner edit", async () => {
  fetchSpy.mockResolvedValueOnce(loaded({ ...pendingSuggestion, source: "webex", channelId: "example-space" }));
  render(<AgentSuggestions agentId="example-agent" id="suggestion-1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Apply to Webex space" }));
  const dialog = screen.getByRole("dialog", { name: "Append to this Webex space?" });
  expect(dialog).toHaveTextContent("example-space");
  expect(within(dialog).getByRole("button", { name: "Confirm space change" })).toBeEnabled();
});

it("renders a global proposal for a separate approval", async () => {
  fetchSpy.mockResolvedValueOnce(loaded())
    .mockResolvedValueOnce(response({ success: true, data: { changeId } }))
    .mockResolvedValueOnce(response({ data: {
      change_id: changeId,
      kind: "agent",
      operation: "update",
      resource_id: "example-agent",
      reason: "Reviewed feedback",
      status: "pending",
      diff: { system_prompt: { before: "Answer the question.", after: "Answer the question. Read the date from the request." } },
    } }));
  render(<AgentSuggestions id="suggestion-1" />);

  fireEvent.click(await screen.findByRole("button", { name: "Propose global change" }));

  expect(await screen.findByRole("button", { name: "Apply change" })).toBeInTheDocument();
  expect(fetchSpy).toHaveBeenNthCalledWith(2, endpoint, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({
      id: pendingSuggestion.id,
      revision: pendingSuggestion.revision,
      action: "propose_global",
      instruction: pendingSuggestion.instruction,
    }),
  }));
  expect(fetchSpy).toHaveBeenNthCalledWith(3, `/api/platform/changes/${changeId}`, expect.objectContaining({ cache: "no-store" }));
});

it("leaves dismissal available when generation produced no draft", async () => {
  fetchSpy.mockResolvedValueOnce(loaded({ ...pendingSuggestion, instruction: "" }))
    .mockResolvedValueOnce(response({ success: true, data: {} }));
  render(<AgentSuggestions id="suggestion-1" />);

  expect(await screen.findByRole("button", { name: "Apply to Slack channel" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Propose global change" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss suggestion" }));

  expect(await screen.findByText("The suggestion was dismissed.")).toBeInTheDocument();
  expectAction("dismiss");
});

it("blocks a channel append that would exceed the channel instruction limit", async () => {
  fetchSpy.mockResolvedValueOnce(loaded({
    ...pendingSuggestion,
    channelInstructions: "x".repeat(SLACK_CHANNEL_INSTRUCTIONS_MAX_LENGTH),
  }));
  render(<AgentSuggestions id="suggestion-1" />);

  expect(await screen.findByRole("button", { name: "Apply to Slack channel" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Propose global change" })).toBeEnabled();
  expect(screen.getByText(/character limit for this channel/)).toBeInTheDocument();
});

it("reloads a stale suggestion before allowing another update", async () => {
  fetchSpy.mockResolvedValueOnce(loaded()).mockResolvedValueOnce(response({ success: false }, 409))
    .mockResolvedValueOnce(loaded({ ...pendingSuggestion, revision: "revision-2", channelInstructions: "Use sentences." }));
  render(<AgentSuggestions id="suggestion-1" />);

  fireEvent.click(await screen.findByRole("button", { name: "Apply to Slack channel" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm channel change" }));

  expect(await screen.findByRole("alert")).toHaveTextContent("This suggestion or its target changed.");
  expect(screen.getByRole("button", { name: "Dismiss suggestion" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Reload suggestion" }));

  expect(await screen.findByText("Use sentences.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Apply to Slack channel" })).toBeEnabled();
});

it("shows an unavailable notice and no review controls for a suggestion without access", async () => {
  fetchSpy.mockResolvedValueOnce(response({ success: false }, 404));
  render(<AgentSuggestions id="suggestion-1" />);

  expect(await screen.findByRole("alert")).toHaveTextContent("This suggestion is unavailable.");
  expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Dismiss suggestion" })).not.toBeInTheDocument();
});
