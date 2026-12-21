import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import IngestView from "../IngestView";

const mockFetch = jest.fn();
const originalFetch = global.fetch;
const endpoint = "/api/admin/rag/maintenance";
let mockRole: string;

jest.mock("@/hooks/useRagPermissions", () => ({
  Permission: { INGEST: "ingest", DELETE: "delete" },
  useRagPermissions: () => ({ hasPermission: () => true, userInfo: { role: mockRole } }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn() }),
  usePathname: () => "/knowledge-bases/ingest",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/components/ui/toast", () => ({ useToast: () => ({ toast: jest.fn() }) }));
jest.mock("@/components/layout/WorkspacePageActions", () => ({ WorkspacePageActions: () => null }));
jest.mock("react-syntax-highlighter", () => ({ Prism: () => null }));
jest.mock("react-syntax-highlighter/dist/esm/styles/prism", () => ({ vscDarkPlus: {} }));
jest.mock("../api/index", () => ({
  getDataSources: async () => ({ datasources: [] }),
  getIngestors: async () => [{ ingestor_id: "worker", ingestor_type: "web", ingestor_name: "Example worker" }],
}));

beforeEach(() => { jest.spyOn(window, "scrollTo").mockImplementation(() => {}); });
afterEach(() => {
  jest.restoreAllMocks();
  global.fetch = originalFetch;
});

it.each([
  { who: "RAG user", role: "OPENFGA", maintenance: false },
  { who: "organization administrator", role: "ADMIN", maintenance: false },
  { who: "super administrator", role: "ADMIN", maintenance: true },
])("keeps the ingestors list accessible to a $who and restricts bulk maintenance", async ({ role, maintenance }) => {
  mockRole = role;
  global.fetch = mockFetch.mockReset().mockImplementation(async (path: string) => ({
    ok: path !== endpoint || maintenance, status: path === endpoint && !maintenance ? 403 : 200,
    json: async () => ({
      success: true,
      data: path === endpoint ? { paused: false } : [],
    }),
  }));
  render(<IngestView />);
  fireEvent.click(screen.getByRole("heading", { name: "Ingestors" }));
  await waitFor(() => expect(screen.getByText("Example worker")).toBeVisible());
  await waitFor(() => expect(mockFetch.mock.calls.some(([url]) => url === endpoint)).toBe(role === "ADMIN"));
  if (maintenance) {
    expect(await screen.findByRole("button", { name: "Pause and drain RAG" })).toBeVisible();
  } else {
    expect(screen.queryByText("RAG maintenance")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Pause and drain RAG|Resume RAG writes/ })).not.toBeInTheDocument();
  }
});
