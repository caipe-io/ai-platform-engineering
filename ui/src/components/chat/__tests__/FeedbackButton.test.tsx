import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { FeedbackButton } from "../FeedbackButton";

const mockSubmitFeedback = jest.fn();
let mockStorageMode: "mongodb" | "localStorage";

jest.mock("@/lib/langfuse", () => ({
  submitFeedback: (...args: unknown[]) => mockSubmitFeedback(...args),
}));

jest.mock("@/lib/config", () => ({
  getConfig: (key: string) => {
    if (key === "appName") return "Example";
    if (key === "storageMode") return mockStorageMode;
    return key === "reportProblemEnabled";
  },
}));

type Props = ComponentProps<typeof FeedbackButton>;

function ChatFeedback(props: Partial<Props>) {
  const [feedback, setFeedback] = useState<Props["feedback"]>(props.feedback);
  return (
    <FeedbackButton
      messageId="message-1"
      conversationId="conversation-1"
      {...props}
      feedback={feedback}
      onFeedbackChange={(value) => {
        setFeedback(value);
        props.onFeedbackChange?.(value);
      }}
    />
  );
}

const openNegative = () => fireEvent.click(screen.getByRole("button", { name: "Not helpful" }));
const openPositive = () => fireEvent.click(screen.getByRole("button", { name: "Helpful" }));
const sendFeedback = () => fireEvent.click(screen.getByRole("button", { name: "Submit Feedback" }));
const correctionInput = () => screen.getByRole("textbox", { name: /What should be corrected/ });

beforeEach(() => {
  mockStorageMode = "mongodb";
  mockSubmitFeedback.mockReset().mockResolvedValue({ success: true });
});

it("shows response rating actions and prevents feedback when disabled", () => {
  render(<ChatFeedback disabled />);
  expect(screen.getByRole("button", { name: "Helpful" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Not helpful" })).toBeDisabled();
  openNegative();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("keeps positive feedback categories and records the selected reason with its trace ID", async () => {
  const onFeedbackChange = jest.fn();
  const onFeedbackSubmit = jest.fn();
  render(<ChatFeedback onFeedbackChange={onFeedbackChange} onFeedbackSubmit={onFeedbackSubmit} traceId="trace-1" />);
  openPositive();
  expect(screen.getByRole("dialog", { name: "Positive Feedback" })).toBeInTheDocument();
  expect(screen.getByText("Feedback is shared with the Example team to help improve the experience.")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Very Helpful" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Simplified My Task" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Submit Feedback" })).toBeDisabled();
  expect(onFeedbackChange).toHaveBeenCalledWith(expect.objectContaining({ type: "like", showFeedbackOptions: true }));

  fireEvent.click(screen.getByRole("button", { name: "Accurate" }));
  sendFeedback();

  await waitFor(() => expect(onFeedbackSubmit).toHaveBeenCalledWith(expect.objectContaining({
    type: "like",
    reason: "Accurate",
    submitted: true,
    showFeedbackOptions: false,
  })));
  expect(mockSubmitFeedback).toHaveBeenCalledWith({
    feedbackType: "like",
    messageId: "message-1",
    traceId: "trace-1",
    reason: "Accurate",
    conversationId: "conversation-1",
    additionalFeedback: undefined,
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  const thumb = screen.getByRole("button", { name: "Helpful" });
  expect(thumb).toHaveAttribute("aria-pressed", "true");
  expect(thumb).toHaveClass("text-green-500");
  fireEvent.click(thumb);
  expect(thumb).toHaveAttribute("aria-pressed", "false");
});

it("exposes feedback reasons as a labelled group with pressed state", () => {
  render(<ChatFeedback />);
  openPositive();
  const group = screen.getByRole("group", { name: "Feedback reason" });
  const options = within(group).getAllByRole("button");
  expect(options).toHaveLength(4);
  for (const option of options) {
    expect(option).toHaveAttribute("aria-pressed", "false");
  }

  fireEvent.click(screen.getByRole("button", { name: "Accurate" }));
  expect(screen.getByRole("button", { name: "Accurate" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Very Helpful" })).toHaveAttribute("aria-pressed", "false");

  fireEvent.click(screen.getByRole("button", { name: "Very Helpful" }));
  expect(screen.getByRole("button", { name: "Very Helpful" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Accurate" })).toHaveAttribute("aria-pressed", "false");
});

it("reports the selected dislike reason with pressed state", () => {
  render(<ChatFeedback />);
  openNegative();
  const group = screen.getByRole("group", { name: "Feedback reason" });
  const options = within(group).getAllByRole("button");
  expect(options).toHaveLength(5);
  for (const option of options) {
    expect(option).toHaveAttribute("aria-pressed", "false");
  }

  fireEvent.click(screen.getByRole("button", { name: "Incomplete" }));
  expect(screen.getByRole("button", { name: "Incomplete" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Inaccurate" })).toHaveAttribute("aria-pressed", "false");

  fireEvent.click(screen.getByRole("button", { name: "Inaccurate" }));
  expect(screen.getByRole("button", { name: "Inaccurate" })).toHaveAttribute("aria-pressed", "true");
  expect(screen.getByRole("button", { name: "Incomplete" })).toHaveAttribute("aria-pressed", "false");
});

it("keeps positive comments on Other and sends them with the rating", async () => {
  render(<ChatFeedback />);
  openPositive();
  fireEvent.click(screen.getByRole("button", { name: "Other" }));
  fireEvent.change(screen.getByPlaceholderText("Provide additional feedback"), { target: { value: "Clear next steps" } });
  sendFeedback();

  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(mockSubmitFeedback).toHaveBeenCalledWith(expect.objectContaining({
    feedbackType: "like",
    reason: "Other",
    additionalFeedback: "Clear next steps",
  }));
  expect(mockSubmitFeedback.mock.calls[0][0]).not.toHaveProperty("correctionText");
});

it("uses the lightweight response form even when problem reporting is enabled", async () => {
  render(<ChatFeedback />);
  openNegative();
  expect(screen.getByRole("dialog", { name: "What went wrong?" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Poorly Formatted" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Off-topic" })).toBeInTheDocument();
  expect(correctionInput()).toHaveAccessibleDescription("A written correction goes to the agent owner for private review.");
  expect(screen.getByRole("button", { name: "Submit Feedback" })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "Report a problem" })).toBeNull();
  expect(screen.queryByRole("heading", { name: "Provide Feedback" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Incomplete" }));
  sendFeedback();
  expect(await screen.findByRole("status")).toHaveTextContent("Feedback saved.");
  expect(mockSubmitFeedback).toHaveBeenCalledWith({
    feedbackType: "dislike",
    messageId: "message-1",
    traceId: "message-1",
    reason: "Incomplete",
    conversationId: "conversation-1",
    additionalFeedback: undefined,
  });
  const thumb = screen.getByRole("button", { name: "Not helpful" });
  expect(thumb).toHaveAttribute("aria-pressed", "true");
  expect(thumb).toHaveClass("text-red-500");
  fireEvent.click(thumb);
  expect(thumb).toHaveAttribute("aria-pressed", "false");
});

it("queues a written correction without requiring a reason", async () => {
  mockSubmitFeedback.mockResolvedValueOnce({ success: true, suggestionQueued: true });
  render(<ChatFeedback />);
  openNegative();
  fireEvent.change(correctionInput(), { target: { value: "  Use the default region.  " } });
  sendFeedback();

  expect(await screen.findByRole("status")).toHaveTextContent("Feedback sent. We’ll draft a suggestion for the agent owner.");
  expect(mockSubmitFeedback).toHaveBeenCalledWith({
    traceId: "message-1",
    messageId: "message-1",
    feedbackType: "dislike",
    reason: "Other",
    conversationId: "conversation-1",
    additionalFeedback: undefined,
    correctionText: "Use the default region.",
  });
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("uses ordinary written feedback for a locally stored conversation", async () => {
  mockStorageMode = "localStorage";
  render(<ChatFeedback />);
  openNegative();
  expect(correctionInput()).toHaveAccessibleDescription("Written feedback is shared with the Example team.");
  fireEvent.change(correctionInput(), { target: { value: "Use the default region." } });
  sendFeedback();

  expect(await screen.findByRole("status")).toHaveTextContent("Feedback saved.");
  expect(mockSubmitFeedback).toHaveBeenCalledWith(expect.objectContaining({
    reason: "Other",
    additionalFeedback: "Use the default region.",
  }));
  expect(mockSubmitFeedback.mock.calls[0][0]).not.toHaveProperty("correctionText");
});

it("keeps the correction when changing categories and retries queueing without losing the draft", async () => {
  mockSubmitFeedback.mockResolvedValueOnce({ success: true, suggestionQueued: false })
    .mockResolvedValueOnce({ success: true, suggestionQueued: true });
  render(<ChatFeedback />);
  openNegative();
  fireEvent.change(correctionInput(), { target: { value: "Add the missing step." } });
  fireEvent.click(screen.getByRole("button", { name: "Inaccurate" }));
  fireEvent.click(screen.getByRole("button", { name: "Incomplete" }));
  sendFeedback();

  expect(await screen.findByRole("status")).toHaveTextContent("Feedback saved. The correction couldn’t be queued for review.");
  expect(mockSubmitFeedback).toHaveBeenCalledWith(expect.objectContaining({
    reason: "Incomplete",
    additionalFeedback: undefined,
    correctionText: "Add the missing step.",
  }));
  fireEvent.keyDown(correctionInput(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  openNegative();
  expect(correctionInput()).toHaveValue("Add the missing step.");
  const retry = screen.getByRole("button", { name: "Retry correction" });
  fireEvent.click(retry);
  expect(await screen.findByRole("status")).toHaveTextContent("Feedback sent. We’ll draft a suggestion for the agent owner.");
  expect(mockSubmitFeedback.mock.calls[1]).toEqual(mockSubmitFeedback.mock.calls[0]);
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("does not offer endless retries for replies that cannot receive suggestions", async () => {
  mockSubmitFeedback.mockResolvedValueOnce({ success: true, suggestionQueued: false, suggestionRetryable: false });
  render(<ChatFeedback />);
  openNegative();
  fireEvent.change(correctionInput(), { target: { value: "Add the missing step." } });
  sendFeedback();

  expect(await screen.findByRole("status")).toHaveTextContent("Feedback saved. No new suggestion was queued for this reply.");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("preserves a correction for retry when saving fails", async () => {
  mockSubmitFeedback.mockResolvedValueOnce({ success: false, message: "The reply hasn’t been saved yet. Please try again." })
    .mockResolvedValueOnce({ success: true, suggestionQueued: true });
  render(<ChatFeedback />);
  openNegative();
  fireEvent.change(correctionInput(), { target: { value: "Use the default region." } });
  sendFeedback();

  expect(await screen.findByRole("alert")).toHaveTextContent("The reply hasn’t been saved yet. Please try again.");
  expect(correctionInput()).toHaveValue("Use the default region.");
  expect(screen.queryByRole("status")).toBeNull();
  sendFeedback();
  expect(await screen.findByRole("status")).toHaveTextContent("Feedback sent. We’ll draft a suggestion for the agent owner.");
  expect(mockSubmitFeedback).toHaveBeenCalledTimes(2);
});

it("dismisses a draft without saving when Escape is pressed", () => {
  render(<ChatFeedback />);
  openNegative();
  fireEvent.change(correctionInput(), { target: { value: "Use the default region." } });
  fireEvent.keyDown(correctionInput(), { key: "Escape" });
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(mockSubmitFeedback).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Not helpful" })).toHaveFocus();
});
