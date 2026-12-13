/**
 * @jest-environment jsdom
 */

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import React from "react";

type Subject = { kind: "team" | "user"; id: string };

jest.mock("@/components/ui/access-subject-picker", () => ({
  AccessSubjectPicker: ({
    teams,
    value,
    onChange,
    ariaLabel,
  }: {
    teams: { slug: string; name: string }[];
    value: Subject | null;
    onChange: (ref: Subject | null) => void;
    ariaLabel?: string;
  }) => (
    <select
      aria-label={ariaLabel}
      value={value?.id ?? ""}
      onChange={(event) =>
        onChange(
          event.target.value === "example-user"
            ? { kind: "user", id: "example-user" }
            : event.target.value
              ? { kind: "team", id: event.target.value }
              : null,
        )
      }
    >
      <option value="">Select a person or team</option>
      <option value="example-user">Example user</option>
      {teams.map((team) => (
        <option key={team.slug} value={team.slug}>
          {team.name}
        </option>
      ))}
    </select>
  ),
  AccessSubjectMultiPicker: ({
    teams,
    selected,
    onChange,
    ariaLabel,
  }: {
    teams: { slug: string; name: string }[];
    selected: Subject[];
    onChange: (next: Subject[]) => void;
    ariaLabel?: string;
  }) => (
    <fieldset aria-label={ariaLabel}>
      <label>
        <input
          type="checkbox"
          checked={selected.some((ref) => ref.id === "example-user")}
          onChange={(event) =>
            onChange(
              event.target.checked
                ? [...selected, { kind: "user", id: "example-user" }]
                : selected.filter((ref) => ref.id !== "example-user"),
            )
          }
        />
        Example user
      </label>
      {teams.map((team) => (
        <label key={team.slug}>
          <input
            type="checkbox"
            checked={selected.some((ref) => ref.id === team.slug)}
            onChange={() => {
              const exists = selected.some((ref) => ref.id === team.slug);
              onChange(
                exists
                  ? selected.filter((ref) => ref.id !== team.slug)
                  : [...selected, { kind: "team", id: team.slug }],
              );
            }}
          />
          {team.name}
        </label>
      ))}
    </fieldset>
  ),
}));

import { BulkEditSourcesModal } from "../BulkEditSourcesModal";

const TEAMS = [
  { slug: "owner-team", name: "Owner Team" },
  { slug: "search-team", name: "Search Team" },
];

function mockFetch({
  bulkUpdate = {
    success: true,
    data: {
      results: [
        { source_id: "source-a", status: "updated" },
        { source_id: "source-b", status: "pending_approval" },
      ],
      updated_count: 1,
      pending_approval_count: 1,
      skipped_count: 0,
    },
  },
}: { bulkUpdate?: object } = {}): void {
  global.fetch = jest.fn((url: RequestInfo | URL, init?: RequestInit) => {
    const href = String(url);
    if (href === "/api/dynamic-agents/teams") {
      return Promise.resolve({
        ok: true,
        json: () => Promise.resolve({ success: true, data: TEAMS }),
      } as Response);
    }
    if (href === "/api/rag/sources/bulk-update" && init?.method === "POST") {
      return Promise.resolve({
        json: () => Promise.resolve(bulkUpdate),
      } as Response);
    }
    return Promise.reject(new Error(`Unexpected fetch: ${href}`));
  });
}

describe("BulkEditSourcesModal", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetch();
  });

  it.each([
    ["a network failure", () => Promise.reject(new Error("Network unavailable"))],
    ["an HTTP failure", () => Promise.resolve({ ok: false })],
    ["an API failure", () => Promise.resolve({
      ok: true,
      json: async () => ({ success: false }),
    })],
    ["an invalid JSON response", () => Promise.resolve({
      ok: true,
      json: async () => { throw new SyntaxError("Invalid JSON"); },
    })],
    ["an invalid team list", () => Promise.resolve({
      ok: true,
      json: async () => ({ success: true, data: null }),
    })],
  ])("retries team loading after %s and preserves edits", async (_failure, request) => {
    (global.fetch as jest.Mock).mockImplementationOnce(request);

    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a", "source-b"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    expect(await screen.findByRole("alert")).toHaveTextContent("Could not load teams");
    fireEvent.click(screen.getByRole("checkbox", { name: "Set Owner" }));
    fireEvent.change(screen.getByLabelText("Owner"), {
      target: { value: "example-user" },
    });
    fireEvent.click(screen.getByRole("checkbox", { name: "Set Search Access" }));
    fireEvent.click(screen.getByRole("radio", { name: /Replace/i }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Example user" }));
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    await screen.findByRole("option", { name: "Owner Team" });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Owner")).toHaveValue("example-user");
    expect(screen.getByRole("checkbox", { name: "Example user" })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Replace/i })).toBeChecked();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Search Team" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));

    await screen.findByTestId("bulk-edit-result");
    expect((global.fetch as jest.Mock).mock.calls.slice(0, 2).map(([url]) => url))
      .toEqual(["/api/dynamic-agents/teams", "/api/dynamic-agents/teams"]);
    const [, options] = (global.fetch as jest.Mock).mock.lastCall;
    expect(JSON.parse(options.body)).toEqual({
      source_ids: ["source-a", "source-b"],
      owner: { subject: "example-user" },
      search: { mode: "replace", team_slugs: ["search-team"], user_subjects: ["example-user"] },
    });
  });

  it("allows another retry after failure and treats an empty result as success", async () => {
    const failed = { ok: false };
    (global.fetch as jest.Mock)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: [] }) });

    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));

    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    expect(global.fetch).toHaveBeenCalledTimes(3);
  });

  it("ignores a pending lookup from a previous dialog opening", async () => {
    const previousLookup = Promise.withResolvers<Response>();
    const fetchMock = global.fetch as jest.Mock;
    fetchMock.mockReturnValueOnce(previousLookup.promise);
    const props = { sourceIds: ["source-a"], onClose: jest.fn(), onApplied: jest.fn() };
    const { rerender } = render(<BulkEditSourcesModal open {...props} />);
    const signal = fetchMock.mock.calls[0][1].signal as AbortSignal;

    rerender(<BulkEditSourcesModal open={false} {...props} />);
    expect(signal.aborted).toBe(true);
    rerender(<BulkEditSourcesModal open {...props} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Set Owner" }));
    await screen.findByRole("option", { name: "Owner Team" });

    await act(async () => {
      previousLookup.resolve({ ok: false } as Response);
    });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Owner Team" })).toBeInTheDocument();
  });

  it("disables Retry while applying other edits", async () => {
    const apply = Promise.withResolvers<Response>();
    const fetchMock = global.fetch as jest.Mock;
    fetchMock.mockResolvedValueOnce({ ok: false }).mockReturnValueOnce(apply.promise);

    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    const retry = await screen.findByRole("button", { name: "Retry" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Set Search Access" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Example user" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(retry).toBeDisabled();

    apply.resolve({ json: async () => ({ success: true, data: { results: [] } }) } as Response);
    await screen.findByTestId("bulk-edit-result");
    expect(retry).toBeEnabled();
  });

  it("renders the selected source count and disables Apply until Owner or Search Access is set", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a", "source-b"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    expect(
      screen.getByText("Bulk edit 2 datasources"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("bulk-edit-submit")).toBeDisabled();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });

  it("disables Apply when Set Owner is checked but no Owner is picked yet", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Owner"));
    expect(screen.getByTestId("bulk-edit-submit")).toBeDisabled();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });

  it("applies an Owner across every selected source", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a", "source-b"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Owner"));
    await screen.findByRole("option", { name: "Owner Team" });
    fireEvent.change(screen.getByLabelText("Owner"), {
      target: { value: "owner-team" },
    });
    expect(screen.getByTestId("bulk-edit-submit")).not.toBeDisabled();
    fireEvent.click(screen.getByTestId("bulk-edit-submit"));

    await waitFor(() => {
      expect(screen.getByTestId("bulk-edit-result")).toHaveTextContent(
        "Updated 1, pending approval 1, skipped 0.",
      );
    });
    const call = (global.fetch as jest.Mock).mock.calls.find(
      ([href]) => href === "/api/rag/sources/bulk-update",
    );
    expect(JSON.parse(String(call?.[1]?.body))).toEqual({
      source_ids: ["source-a", "source-b"],
      owner: { team_slug: "owner-team", subject: undefined },
    });
  });

  it("applies Search Access alone, without requiring an Owner, defaulting to additive mode", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Search Access"));
    expect(screen.getByTestId("bulk-edit-submit")).not.toBeDisabled();
    fireEvent.click(await screen.findByLabelText("Owner Team"));
    fireEvent.click(screen.getByTestId("bulk-edit-submit"));

    await waitFor(() => {
      const call = (global.fetch as jest.Mock).mock.calls.find(
        ([href]) => href === "/api/rag/sources/bulk-update",
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        source_ids: ["source-a"],
        search: {
          mode: "additive",
          team_slugs: ["owner-team"],
          user_subjects: [],
        },
      });
    });
  });

  it("switches Search Access apply mode to Replace when selected", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Search Access"));
    fireEvent.click(screen.getByRole("radio", { name: /Replace/i }));
    fireEvent.click(await screen.findByLabelText("Owner Team"));
    fireEvent.click(screen.getByTestId("bulk-edit-submit"));

    await waitFor(() => {
      const call = (global.fetch as jest.Mock).mock.calls.find(
        ([href]) => href === "/api/rag/sources/bulk-update",
      );
      expect(JSON.parse(String(call?.[1]?.body))).toEqual(
        expect.objectContaining({
          search: expect.objectContaining({ mode: "replace" }),
        }),
      );
    });
  });

  it("disables Apply for Replace mode with an empty Search Access list, since that would silently revoke everyone", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Search Access"));
    fireEvent.click(screen.getByRole("radio", { name: /Replace/i }));
    expect(screen.getByTestId("bulk-edit-submit")).toBeDisabled();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });

  it("allows Apply for Additive mode with an empty Search Access list, since that is a harmless no-op", async () => {
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Search Access"));
    // Additive is already the default mode.
    expect(screen.getByTestId("bulk-edit-submit")).not.toBeDisabled();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  });

  it("lists skipped sources with a human-readable reason", async () => {
    mockFetch({
      bulkUpdate: {
        success: true,
        data: {
          results: [
            { source_id: "source-a", status: "skipped", reason: "FORBIDDEN_MANAGE" },
          ],
          updated_count: 0,
          pending_approval_count: 0,
          skipped_count: 1,
        },
      },
    });
    render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );

    fireEvent.click(screen.getByText("Set Owner"));
    await screen.findByRole("option", { name: "Owner Team" });
    fireEvent.change(screen.getByLabelText("Owner"), {
      target: { value: "owner-team" },
    });
    fireEvent.click(screen.getByTestId("bulk-edit-submit"));

    expect(
      await screen.findByText("source-a: you do not manage this source"),
    ).toBeInTheDocument();
  });

  it("resets all fields when reopened", async () => {
    const { rerender } = render(
      <BulkEditSourcesModal
        open
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );
    fireEvent.click(screen.getByText("Set Owner"));
    await screen.findByRole("option", { name: "Owner Team" });
    fireEvent.change(screen.getByLabelText("Owner"), {
      target: { value: "owner-team" },
    });

    rerender(
      <BulkEditSourcesModal
        open={false}
        sourceIds={["source-a"]}
        onClose={jest.fn()}
        onApplied={jest.fn()}
      />,
    );
    await act(async () => {
      rerender(
        <BulkEditSourcesModal
          open
          sourceIds={["source-b"]}
          onClose={jest.fn()}
          onApplied={jest.fn()}
        />,
      );
    });

    expect(screen.queryByLabelText("Owner")).not.toBeInTheDocument();
    expect(screen.getByTestId("bulk-edit-submit")).toBeDisabled();
  });
});
