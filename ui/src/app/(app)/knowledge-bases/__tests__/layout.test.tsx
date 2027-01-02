import React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { RAG_COLLECTIONS_TITLE_ID } from "@/lib/product-tour-catalog";
import KnowledgeBasesLayout from "../layout";

let mockRagEnabled = true;
let mockPathname = "/knowledge-bases/search";
jest.mock("@/lib/config", () => ({
  config: { get ragEnabled() { return mockRagEnabled; } },
}));
jest.mock("@/components/auth-guard", () => ({
  AuthGuard: ({ children }: { children: React.ReactNode }) => children,
}));
jest.mock("next/navigation", () => ({ usePathname: () => mockPathname }));
jest.mock("@/components/layout/WorkspacePageHeader", () => ({
  WorkspacePageHeader: ({ title, titleId }: { title: string; titleId?: string }) => <h1 id={titleId}>{title}</h1>,
}));
jest.mock("@/components/layout/WorkspaceShell", () => ({
  WorkspaceShell: ({ children, header }: { children: React.ReactNode; header: React.ReactNode }) => <>{header}{children}</>,
}));

function probeResponse(status: number, data: unknown) {
  return { status, ok: status === 200, json: async () => data };
}

describe("Knowledge Bases readiness", () => {
  let mockFetch: jest.Mock;
  let originalFetch: typeof fetch;

  beforeEach(() => {
    mockRagEnabled = true;
    mockPathname = "/knowledge-bases/search";
    originalFetch = globalThis.fetch;
    mockFetch = jest.fn();
    globalThis.fetch = mockFetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it("gates content during the probe, shows an outage quietly and opens content after retry", async () => {
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce(probeResponse(503, {
      status: "unhealthy",
      code: "RAG_SERVER_UNAVAILABLE",
    }));
    mockFetch.mockResolvedValueOnce(probeResponse(200, { status: "healthy" }));

    render(<KnowledgeBasesLayout><p>Knowledge search content</p></KnowledgeBasesLayout>);

    expect(screen.getByRole("status")).toHaveTextContent("Connecting to RAG server");
    expect(screen.queryByText("Knowledge search content")).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", { name: "RAG Server Unavailable" })).toBeVisible();
    expect(screen.queryByText("Knowledge search content")).not.toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledWith("/api/rag/healthz");
    expect(logError).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry Connection" }));
    expect(await screen.findByText("Knowledge search content")).toBeVisible();
  });

  it("clears the Collections spotlight target and content when a probe reports an outage", async () => {
    mockPathname = "/knowledge-bases/collections";
    jest.useFakeTimers();
    try {
      mockFetch.mockResolvedValueOnce(probeResponse(200, { status: "healthy" }));
      mockFetch.mockResolvedValueOnce(probeResponse(503, { status: "unhealthy" }));

      render(<KnowledgeBasesLayout><p>Collections content</p></KnowledgeBasesLayout>);
      expect(await screen.findByText("Collections content")).toBeVisible();
      expect(screen.getByRole("heading", { name: "Collections" })).toHaveAttribute("id", RAG_COLLECTIONS_TITLE_ID);

      await act(() => jest.advanceTimersByTimeAsync(30_000));

      expect(screen.getByRole("heading", { name: "RAG Server Unavailable" })).toBeVisible();
      expect(screen.queryByText("Collections content")).not.toBeInTheDocument();
      expect(screen.getByRole("heading", { name: "Collections" })).not.toHaveAttribute("id");
    } finally {
      jest.useRealTimers();
    }
  });

  it("renders disabled status without probing or mounting content", () => {
    mockRagEnabled = false;

    render(<KnowledgeBasesLayout><p>Knowledge search content</p></KnowledgeBasesLayout>);

    expect(screen.getByText("Knowledge Bases are disabled for this deployment.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Retry Connection" })).not.toBeInTheDocument();
    expect(screen.queryByText("Knowledge search content")).not.toBeInTheDocument();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("logs unexpected authorization failures from the probe", async () => {
    const logError = jest.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockResolvedValue(probeResponse(403, { detail: "Forbidden" }));

    render(<KnowledgeBasesLayout><p>Knowledge search content</p></KnowledgeBasesLayout>);

    await waitFor(() => expect(logError).toHaveBeenCalledWith(
      "[RAG] Error checking health:",
      new Error("Forbidden"),
    ));
    expect(screen.queryByText("Knowledge search content")).not.toBeInTheDocument();
  });
});
