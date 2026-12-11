import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";

import { PlatformChangeReview } from "../PlatformChangeReview";

const id = "chg_00112233-4455-4677-8899-aabbccddeeff";
const endpoint = `/api/platform/changes/${id}`;
const proposal = {
  change_id: id,
  kind: "agent",
  operation: "update",
  resource_id: "example-agent",
  reason: "Describe the expected response format.",
  status: "pending",
  diff: {
    name: { before: "Original name", after: "Updated name" },
    system_prompt: { before: "Summarize the request.", after: "Summarize the request in two sentences." },
  },
};
const fetchSpy = jest.spyOn(globalThis, "fetch");

function response(data: unknown) {
  return { ok: true, json: async () => ({ data }) } as Response;
}

afterEach(() => fetchSpy.mockReset());

it("shows the reviewed fields and sends explicit approval on Apply", async () => {
  let finishApply: (value: Response) => void = () => {};
  fetchSpy.mockResolvedValueOnce(response(proposal)).mockImplementationOnce(() => new Promise(resolve => {
    finishApply = resolve;
  }));
  render(<PlatformChangeReview id={id} />);

  const apply = await screen.findByRole("button", { name: "Apply change" });
  const table = screen.getByRole("table", { name: "Proposed field changes" });
  expect(within(table).getByRole("rowheader", { name: "name" })).toBeInTheDocument();
  expect(within(table).getByRole("cell", { name: "Original name" })).toBeInTheDocument();
  expect(within(table).getByRole("cell", { name: "Updated name" })).toBeInTheDocument();
  expect(screen.getByRole("region", { name: "System prompt changes" }))
    .toHaveTextContent("−Removed Summarize the request.+Added Summarize the request in two sentences.");
  expect(fetchSpy).toHaveBeenCalledTimes(1);
  expect(fetchSpy).toHaveBeenNthCalledWith(1, endpoint, expect.objectContaining({ cache: "no-store" }));

  fireEvent.click(apply);
  expect(screen.getByRole("button", { name: "Show changes" })).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  await act(async () => { finishApply(response({
    ...proposal, status: "applied", result: { resource_id: "example-agent" },
  })); });
  expect(await screen.findByText("Applied")).toBeInTheDocument();
  expect(screen.getByRole("status").querySelector(".lucide-check")).toHaveClass("text-emerald-600");
  expect(fetchSpy).toHaveBeenNthCalledWith(2, `${endpoint}/apply`, expect.objectContaining({
    method: "POST",
    body: JSON.stringify({ confirmed: true }),
  }));
  expect(screen.queryByRole("button", { name: "Apply change" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Discard proposal" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Continue conversation" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Show changes" }));
  expect(screen.getByRole("table", { name: "Proposed field changes" })).toBeInTheDocument();
});

it("discards the displayed proposal in place", async () => {
  fetchSpy.mockResolvedValueOnce(response(proposal)).mockResolvedValueOnce(response({
    change_id: id, status: "cancelled",
  }));
  render(<PlatformChangeReview id={id} />);

  fireEvent.click(await screen.findByRole("button", { name: "Discard proposal" }));
  expect(screen.queryByRole("region", { name: "System prompt changes" })).not.toBeInTheDocument();
  expect(await screen.findByText("Discarded")).toBeInTheDocument();
  expect(screen.getByRole("status").querySelector(".lucide-x")).toHaveClass("text-destructive");
  expect(fetchSpy).toHaveBeenNthCalledWith(2, `${endpoint}/cancel`, expect.objectContaining({ method: "POST", body: "{}" }));
  fireEvent.click(screen.getByRole("button", { name: "Show changes" }));
  expect(screen.getByRole("region", { name: "System prompt changes" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Apply change" })).not.toBeInTheDocument();
});

it("refreshes a conflicted proposal without posting another action", async () => {
  fetchSpy.mockResolvedValueOnce(response(proposal))
    .mockResolvedValueOnce({ ok: false, status: 409 } as Response)
    .mockResolvedValueOnce(response({ ...proposal, status: "expired" }));
  render(<PlatformChangeReview id={id} />);

  const apply = await screen.findByRole("button", { name: "Apply change" });
  fireEvent.click(apply);
  expect(await screen.findByRole("alert")).toHaveTextContent("has changed");
  expect(apply).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Check proposal status" }));
  expect(await screen.findByText("Expired")).toBeInTheDocument();
  expect(fetchSpy).toHaveBeenCalledTimes(3);
  expect(fetchSpy).toHaveBeenNthCalledWith(3, endpoint, expect.objectContaining({ cache: "no-store" }));
});

it("uses Before and After for a large prompt", async () => {
  fetchSpy.mockResolvedValueOnce(response({
    ...proposal,
    diff: { system_prompt: { before: "Previous line\n".repeat(501), after: "Updated prompt." } },
  }));
  render(<PlatformChangeReview id={id} />);
  expect(await screen.findByText("Updated prompt.")).toBeInTheDocument();
  expect(screen.getByText("Before")).toBeInTheDocument();
  expect(screen.queryByRole("region", { name: "System prompt changes" })).not.toBeInTheDocument();
});

it("hides approval controls when the review payload refers to another proposal", async () => {
  fetchSpy.mockResolvedValueOnce(response({ ...proposal, change_id: "chg_10112233-4455-4677-8899-aabbccddeeff" }));
  render(<PlatformChangeReview id={id} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("This proposal is unavailable.");
  expect(screen.queryByRole("button", { name: "Apply change" })).not.toBeInTheDocument();
});

it.each(["applied", "cancelled", "expired"])("can continue a paused turn after its proposal is %s without posting a mutation", async status => {
  const onContinue = jest.fn().mockRejectedValueOnce(new Error("Unavailable")).mockResolvedValueOnce(undefined);
  fetchSpy.mockResolvedValueOnce(response({ ...proposal, status }));
  render(<PlatformChangeReview id={id} onContinue={onContinue} />);

  const button = await screen.findByRole("button", { name: "Continue conversation" });
  expect(onContinue).not.toHaveBeenCalled();
  fireEvent.click(button);
  expect(await screen.findByRole("alert")).toHaveTextContent("The conversation could not continue");
  fireEvent.click(button);
  expect(onContinue).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(button).toBeEnabled());
  expect(fetchSpy).toHaveBeenCalledTimes(1);
});
