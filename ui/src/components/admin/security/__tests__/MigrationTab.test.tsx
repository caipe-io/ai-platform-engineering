import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { MigrationTab } from "../MigrationTab";

function jsonResponse(payload: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as Response;
}

// Per-migration controls (individual cards, select-all, completed toggle) now live
// behind a collapsed "Advanced controls" disclosure. Tests that assert on that
// content must expand it first.
async function openAdvancedControls(): Promise<void> {
  fireEvent.click(await screen.findByRole("button", { name: /^Advanced controls$/i }));
}

describe("MigrationTab", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === "/api/admin/rebac/migrations/rag-storage") {
        return jsonResponse({ success: true, data: { state: "not_needed", writes_paused: false } });
      }
      if (href === "/api/admin/rebac/migrations") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 6 },
            schema_versions: [
              { schema_area: "conversations", current_version: 1, target_version: 2, status: "behind" },
              { schema_area: "team_resources", current_version: 1, target_version: 2, status: "behind" },
            ],
            migrations: [
              {
                id: "conversation_owner_identity_v1",
                title: "Conversation owner identity v2",
                description: "Normalize conversations",
                kind: "implicit",
                schema_area: "conversations",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE conversations TO v2",
                required: true,
              },
              {
                id: "universal_rebac_relationship_backfill_v1",
                title: "Universal ReBAC team resources",
                description: "Expose existing grants",
                kind: "explicit",
                schema_area: "team_resources",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE team_resources TO v2",
                required: true,
              },
              {
                id: "slack_channel_rebac_backfill_v1",
                title: "Slack channel ReBAC grants",
                description: "Backfill Slack channel grants",
                kind: "explicit",
                schema_area: "slack_channel_rebac",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE slack_channel_rebac TO v2",
                required: true,
              },
              {
                id: "webex_space_rebac_backfill_v1",
                title: "Webex space ReBAC grants",
                description: "Backfill Webex space grants",
                kind: "explicit",
                schema_area: "webex_space_rebac",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE webex_space_rebac TO v2",
                required: true,
              },
              {
                id: "messaging_team_mapping_reconciliation_v1",
                title: "Messaging team mapping reconciliation",
                description: "Repair denormalized messaging team assignments",
                kind: "explicit",
                schema_area: "messaging_team_mappings",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE messaging_team_mappings TO v2",
                required: true,
              },
              {
                id: "messaging_rebac_indexes_v1",
                title: "Messaging ReBAC indexes",
                description: "Create messaging lookup indexes",
                kind: "index",
                schema_area: "messaging_rebac_indexes",
                current_version: 1,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE messaging_rebac_indexes TO v2",
                required: true,
              },
            ],
            completed_migrations: [],
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/status") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 6 },
            schema_versions: [
              { schema_area: "conversations", current_version: 1, target_version: 2, status: "behind" },
            ],
            pending_required_count: 6,
            blocking_required_count: 6,
            is_blocking: true,
            override_active: false,
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/override") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 6 },
            schema_versions: [],
            pending_required_count: 6,
            blocking_required_count: 6,
            is_blocking: false,
            override_active: true,
            override_reason: "Emergency production verification",
          },
        });
      }
      if (href.endsWith("/plan")) {
        const migrationId = href.split("/").at(-2);
        return jsonResponse({
          success: true,
          data: {
            migration_id: migrationId,
            confirmation:
              migrationId === "universal_rebac_relationship_backfill_v1"
                ? "MIGRATE team_resources TO v2"
                : "MIGRATE conversations TO v2",
            counts: {
              total_conversations: 12,
              resolvable: 10,
              unresolved: 2,
              tuple_writes_planned: 0,
            },
            warnings: ["2 conversation owner email(s) could not be resolved to Keycloak subjects."],
            sample_diffs: [
              {
                collection: "conversations",
                id: "c1",
                before: { owner_id: "alice@example.com", owner_subject: null },
                after: { owner_id: "alice@example.com", owner_subject: "alice-sub", owner_identity_version: 2 },
              },
            ],
          },
        });
      }
      if (href.endsWith("/apply")) {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({
          success: true,
          data: {
            applied_counts: { conversations_updated: body.confirmation ? 10 : 0, tuple_writes_applied: 0 },
          },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    }) as jest.Mock;
  });

  it("loads release migrations and previews a dry run", async () => {
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect(await screen.findByText("Platform Data Updates")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /0\.5\.1/i })).not.toBeInTheDocument();
    expect(screen.queryByText(/0\.5\.1 Schema Migrations/i)).not.toBeInTheDocument();
    expect(await screen.findByText("Update Status")).toBeInTheDocument();
    expect(await screen.findByText("conversations")).toBeInTheDocument();
    const conversationsCard = screen.getByText("conversations").parentElement;
    expect(conversationsCard).not.toHaveClass("bg-amber-50");
    expect(conversationsCard).not.toHaveClass("bg-emerald-50");
    expect(conversationsCard?.querySelector("svg")).toHaveClass("text-amber-600");
    expect(screen.getAllByText(/v1 -> v2/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText("behind")[0]).toHaveClass("text-amber-700");
    expect((await screen.findAllByText("Conversation owner identity v2")).length).toBeGreaterThan(0);
    expect(screen.getByText("Slack channel ReBAC grants")).toBeInTheDocument();
    expect(screen.getByText("Webex space ReBAC grants")).toBeInTheDocument();
    expect(screen.getByText("Messaging team mapping reconciliation")).toBeInTheDocument();
    expect(screen.getByText("Messaging ReBAC indexes")).toBeInTheDocument();
    expect(screen.queryByText("Keycloak Reconciliation Health")).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole("button", { name: /^Dry run$/i })[0]);

    expect(await screen.findByText("total_conversations")).toBeInTheDocument();
    expect(screen.getByText("12")).toBeInTheDocument();
    expect(screen.getByText(/tuple_writes_planned/i)).toBeInTheDocument();
    expect(screen.getByText("MIGRATE conversations TO v2")).toBeInTheDocument();
  });

  function ragEntry(state: "ready" | "live", onlyRag = false) {
    const fetchMock = jest.mocked(global.fetch);
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, options) => {
      if (String(request) === "/api/admin/rebac/migrations/rag-storage") {
        return jsonResponse({ success: true, data: { state, writes_paused: state === "ready", verified_records: 3768 } });
      }
      const result = await original(request, options);
      if (String(request) !== "/api/admin/rebac/migrations") return result;
      const payload = await result.json();
      if (onlyRag) payload.data.migrations = [];
      const field = state === "ready" ? "migrations" : "completed_migrations";
      payload.data[field] = [
        { id: "redis-to-mongo", kind: "guided", rag_state: state, implemented: true },
        ...(payload.data[field] ?? []),
      ];
      return jsonResponse(payload);
    });
  }

  it("keeps schema updates available without claiming success when RAG is unavailable", async () => {
    const fetchMock = jest.mocked(global.fetch);
    const original = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (request, options) => {
      const result = await original(request, options);
      if (String(request).endsWith("/rag-storage")) return jsonResponse({}, false, 503);
      if (String(request) !== "/api/admin/rebac/migrations") return result;
      return jsonResponse({ success: true, data: { ...(await result.json()).data, migrations: [] } });
    });
    render(<MigrationTab isAdmin />);
    expect(await screen.findByText(/Could not check the RAG migration status/)).toBeInTheDocument();
    expect(screen.queryByText("Everything is up to date.")).not.toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "No automatic updates" })).toBeDisabled();
  });

  it("keeps the active run and stop control available when the schema registry fails", async () => {
    jest.mocked(global.fetch).mockImplementation(async (url) => {
      if (String(url).endsWith("/rag-storage")) {
        return jsonResponse({ data: { state: "running", stage: "import", run_id: "a".repeat(32), writes_paused: true } });
      }
      return jsonResponse({ error: "Schema registry unavailable" }, false, 503);
    });
    render(<MigrationTab isAdmin />);
    expect(await screen.findByText("Schema registry unavailable")).toBeInTheDocument();
    fireEvent.click(await screen.findByRole("button", { name: "Review RAG migration" }));
    expect(await screen.findByRole("button", { name: "Stop migration" })).toBeEnabled();
    expect(screen.queryByText("Everything is up to date.")).not.toBeInTheDocument();
    expect(screen.queryByText("No pending updates.")).not.toBeInTheDocument();
  });

  it("polls a running import behind collapsed controls and distinguishes verified from live", async () => {
    jest.useFakeTimers();
    try {
      let checks = 0;
      jest.mocked(global.fetch).mockImplementation(async (url) => {
        if (String(url).endsWith("/rag-storage")) {
          checks++;
          return jsonResponse({ data: { state: checks === 1 ? "running" : "verified", writes_paused: true } });
        }
        // A 1.5 list has no guided fields.
        return jsonResponse({ data: { migrations: [], completed_migrations: [], schema_versions: [] } });
      });
      render(<MigrationTab isAdmin />);
      expect(await screen.findByText(/RAG migration in progress/)).toBeInTheDocument();
      await act(async () => { await jest.advanceTimersByTimeAsync(2100); });
      expect(screen.getByText(/Review the steps to resume writes/)).toBeInTheDocument();
      expect(screen.queryByText("Everything is up to date.")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Up to date" })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Review next steps" }));
      expect(screen.getByText("global.rag.writesPaused=false")).toBeInTheDocument();
      await act(async () => { await jest.advanceTimersByTimeAsync(5000); });
      expect(checks).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it("opens the guided RAG row without adding it to bulk execution", async () => {
    ragEntry("ready");
    render(<MigrationTab isAdmin />);
    fireEvent.click(await screen.findByRole("button", { name: "Review RAG migration" }));
    expect(await screen.findByText("RAG storage migration")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply all (6)" })).toBeEnabled();
    expect(screen.getByRole("checkbox", { name: "Select all automatic updates (6)" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Start migration" })).toBeDisabled();
    expect(screen.getByText("Manual")).toBeInTheDocument();
  });

  it("keeps the manual action visible when there are no automatic updates", async () => {
    ragEntry("ready", true);
    render(<MigrationTab isAdmin />);
    expect(await screen.findByText(/Redis to MongoDB migration pending.*manually.*Apply all skips/i)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "No automatic updates" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Review RAG migration" }));
    expect(await screen.findByRole("button", { name: "Drain legacy RAG" })).toBeEnabled();
    expect(screen.queryByText("No pending updates.")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Select all automatic updates (0)" })).toBeDisabled();
  });

  it("shows the verified record count in completed updates without offering another import", async () => {
    ragEntry("live");
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();
    expect(screen.queryByText("RAG storage migration")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /Show completed updates/i }));
    expect(await screen.findByText(/3,768 records verified/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Start migration" })).not.toBeInTheDocument();
  });

  it("shows only collections needing migration by default and marks unknown targeted areas amber", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL) => {
      if (String(url) === "/api/admin/rebac/migrations") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [
              { schema_area: "conversations", current_version: 1, target_version: 2, status: "behind" },
              { schema_area: "messaging_rebac_indexes", current_version: null, target_version: 2, status: "unknown" },
              { schema_area: "conversation_bookmarks", current_version: 2, target_version: 2, status: "current" },
              { schema_area: "rbac_indexes", current_version: null, target_version: null, status: "unknown" },
            ],
            migrations: [],
            completed_migrations: [],
          },
        });
      }
      if (String(url) === "/api/admin/rebac/migrations/status") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [],
            pending_required_count: 0,
            blocking_required_count: 0,
            is_blocking: false,
            override_active: false,
          },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    });

    render(<MigrationTab isAdmin />);

    expect(await screen.findByText("conversations")).toBeInTheDocument();
    const messagingCard = screen.getByText("messaging_rebac_indexes").closest(".rounded-lg");
    expect(messagingCard?.querySelector("svg")).toHaveClass("text-amber-600");
    expect(screen.queryByText("conversation_bookmarks")).not.toBeInTheDocument();
    expect(screen.queryByText("rbac_indexes")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Show areas already up to date/i));

    expect(await screen.findByText("conversation_bookmarks")).toBeInTheDocument();
    expect(screen.getByText("rbac_indexes")).toBeInTheDocument();
  });

  it("lets admins initialize all version-only schema areas to v1", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === "/api/admin/rebac/migrations") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [
              { schema_area: "messages", current_version: null, target_version: null, status: "unknown" },
              { schema_area: "feedback", current_version: null, target_version: null, status: "unknown" },
              { schema_area: "dynamic_agents", current_version: null, target_version: 1, status: "unknown" },
              { schema_area: "conversations", current_version: 1, target_version: 2, status: "behind" },
            ],
            migrations: [],
            completed_migrations: [],
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/status") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [],
            pending_required_count: 0,
            blocking_required_count: 0,
            is_blocking: false,
            override_active: false,
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/version-bootstrap/apply") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({
          success: true,
          data: {
            migration_id: "schema_version_bootstrap_v1",
            schema_areas: body.schema_areas,
            applied_counts: { schema_versions_initialized: body.schema_areas.length, collection_documents_touched: 0 },
          },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    });

    render(<MigrationTab isAdmin />);

    expect(await screen.findByText(/1 data area\(s\) need update status/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Prepare all/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/version-bootstrap/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            schema_areas: ["dynamic_agents"],
            confirmation: "INITIALIZE SCHEMA VERSIONS TO v1",
          }),
        }),
      );
    });
    expect(await screen.findByText(/schema_versions_initialized: 1/i)).toBeInTheDocument();
  });

  it("allows registered migrations to be selected and dry-run", async () => {
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    fireEvent.click(await screen.findByText("Universal ReBAC team resources"));
    expect(screen.getByText("Selected update:")).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole("button", { name: /^Dry run$/i })[1]);

    expect(await screen.findByText("MIGRATE team_resources TO v2")).toBeInTheDocument();
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/universal_rebac_relationship_backfill_v1/plan",
        { method: "POST" },
      );
    });
  });

  it("requires the typed confirmation before applying", async () => {
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    fireEvent.click((await screen.findAllByRole("button", { name: /^Dry run$/i }))[0]);
    await screen.findByText("MIGRATE conversations TO v2");

    expect(screen.getByRole("button", { name: /^Apply$/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Type confirmation/i), {
      target: { value: "MIGRATE conversations TO v2" },
    });
    fireEvent.click(screen.getByRole("button", { name: /^Apply$/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/conversation_owner_identity_v1/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ confirmation: "MIGRATE conversations TO v2" }),
        }),
      );
    });
    expect(await screen.findByText(/conversations_updated: 10/i)).toBeInTheDocument();
  });

  it("selects all pending migrations and applies them after bulk confirmation", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect(await screen.findByText("Platform Data Updates")).toBeInTheDocument();
    fireEvent.click(await screen.findByLabelText(/Select all pending updates/i));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/conversation_owner_identity_v1/plan",
        { method: "POST" },
      );
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/messaging_rebac_indexes_v1/plan",
        { method: "POST" },
      );
    });
    expect(await screen.findByText(/Selected updates preview/i)).toBeInTheDocument();
    expect(screen.getAllByText(/6 updates selected/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /Preview selected/i })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Copy bulk confirmation/i }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("APPLY SELECTED MIGRATIONS");
    });
    expect(screen.getByRole("button", { name: /Apply selected/i })).toBeDisabled();

    fireEvent.change(screen.getByLabelText(/Type bulk confirmation/i), {
      target: { value: "APPLY SELECTED MIGRATIONS" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Apply selected/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/conversation_owner_identity_v1/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ confirmation: "MIGRATE conversations TO v2" }),
        }),
      );
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/messaging_rebac_indexes_v1/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ confirmation: "MIGRATE messaging_rebac_indexes TO v2" }),
        }),
      );
    });
    expect(await screen.findByText(/Applied 6 selected update/i)).toBeInTheDocument();
  });

  it("initializes missing schema metadata before applying selected migrations", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
      const href = String(url);
      if (href === "/api/admin/rebac/migrations") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [
              { schema_area: "admin_surfaces", current_version: null, target_version: 2, status: "unknown" },
            ],
            migrations: [
              {
                id: "admin_surface_rag_datasources_admin_grant_v1",
                title: "rag_datasources admin-surface manager grant",
                description: "Backfill admin surface grants",
                kind: "explicit",
                schema_area: "admin_surfaces",
                current_version: null,
                target_version: 2,
                status: "not_started",
                implemented: true,
                confirmation: "MIGRATE admin_surfaces TO v2",
                required: true,
              },
            ],
            completed_migrations: [],
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/status") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [],
            pending_required_count: 1,
            blocking_required_count: 1,
            is_blocking: true,
            override_active: false,
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/admin_surface_rag_datasources_admin_grant_v1/plan") {
        return jsonResponse({
          success: true,
          data: {
            migration_id: "admin_surface_rag_datasources_admin_grant_v1",
            confirmation: "MIGRATE admin_surfaces TO v2",
            counts: { admins_scanned: 1, tuples_planned: 1 },
            warnings: [],
            sample_diffs: [],
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/version-bootstrap/apply") {
        const body = JSON.parse(String(init?.body ?? "{}"));
        return jsonResponse({
          success: true,
          data: {
            migration_id: "schema_version_bootstrap_v1",
            schema_areas: body.schema_areas,
            applied_counts: { schema_versions_initialized: body.schema_areas.length, collection_documents_touched: 0 },
          },
        });
      }
      if (href === "/api/admin/rebac/migrations/admin_surface_rag_datasources_admin_grant_v1/apply") {
        return jsonResponse({
          success: true,
          data: { applied_counts: { tuple_writes_applied: 1 } },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    });

    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect(await screen.findByText(/1 data area\(s\) need update status/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByLabelText(/Select all pending updates/i));
    await screen.findByText(/Selected updates preview/i);
    fireEvent.change(screen.getByLabelText(/Type bulk confirmation/i), {
      target: { value: "APPLY SELECTED MIGRATIONS" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Apply selected/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/version-bootstrap/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({
            schema_areas: ["admin_surfaces"],
            confirmation: "INITIALIZE SCHEMA VERSIONS TO v1",
          }),
        }),
      );
      expect(global.fetch).toHaveBeenCalledWith(
        "/api/admin/rebac/migrations/admin_surface_rag_datasources_admin_grant_v1/apply",
        expect.objectContaining({
          method: "POST",
          body: JSON.stringify({ confirmation: "MIGRATE admin_surfaces TO v2" }),
        }),
      );
    });
    const calls = (global.fetch as jest.Mock).mock.calls.map(([url]) => String(url));
    expect(calls.indexOf("/api/admin/rebac/migrations/version-bootstrap/apply")).toBeLessThan(
      calls.indexOf("/api/admin/rebac/migrations/admin_surface_rag_datasources_admin_grant_v1/apply"),
    );
  });

  it("copies the required confirmation text", async () => {
    const writeText = jest.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });

    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    fireEvent.click((await screen.findAllByRole("button", { name: /^Dry run$/i }))[0]);
    await screen.findByText("MIGRATE conversations TO v2");

    fireEvent.click(screen.getByRole("button", { name: /Copy confirmation text/i }));

    await waitFor(() => {
      expect(writeText).toHaveBeenCalledWith("MIGRATE conversations TO v2");
    });
    expect(
      await screen.findByRole("button", { name: /Copied confirmation text/i }),
    ).toBeInTheDocument();
  });

  it("refreshes the migration manifest in-page", async () => {
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect((await screen.findAllByText("Conversation owner identity v2")).length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: /Refresh updates/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith("/api/admin/rebac/migrations");
      expect((global.fetch as jest.Mock).mock.calls.filter(([url]) => String(url) === "/api/admin/rebac/migrations")).toHaveLength(2);
    });
  });

  it("hides completed migrations by default and reveals them on request", async () => {
    (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/rag-storage")) {
        return jsonResponse({ success: true, data: { state: "not_needed", writes_paused: false } });
      }
      if (String(url) === "/api/admin/rebac/migrations") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [
              { schema_area: "conversations", current_version: 2, target_version: 2, status: "current" },
            ],
            migrations: [],
            completed_migrations: [
              {
                id: "conversation_owner_identity_v1",
                title: "Conversation owner identity v2",
                description: "Normalize conversations",
                kind: "implicit",
                schema_area: "conversations",
                current_version: 2,
                target_version: 2,
                status: "completed",
                implemented: true,
                confirmation: "MIGRATE conversations TO v2",
                required: true,
              },
            ],
          },
        });
      }
      if (String(url) === "/api/admin/rebac/migrations/status") {
        return jsonResponse({
          success: true,
          data: {
            release: "0.5.1",
            runtime: { migration_release: "0.5.1", manifest_count: 1 },
            schema_versions: [],
            pending_required_count: 0,
            blocking_required_count: 0,
            is_blocking: false,
            override_active: false,
          },
        });
      }
      return jsonResponse({ success: false }, false, 404);
    });

    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect(await screen.findByText(/No pending updates/i)).toBeInTheDocument();
    expect(screen.queryByText("Conversation owner identity v2")).not.toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(/Show completed updates/i));

    const completeCheckbox = await screen.findByRole("checkbox", { name: /Update complete/i });
    expect(completeCheckbox).toBeChecked();
    expect(screen.getAllByText("Conversation owner identity v2").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByLabelText(/Show areas already up to date/i));

    expect(screen.getByText(/v2 -> v2/i)).toBeInTheDocument();
    expect(screen.getByText("current")).toHaveClass("text-emerald-700");
  });

  it("does not render the redundant in-tab migration override warning", async () => {
    render(<MigrationTab isAdmin />);
    await openAdvancedControls();

    expect((await screen.findAllByText(/Conversation owner identity v2/i)).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Migration required before using this version/i)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Override reason/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Record super-admin override/i })).not.toBeInTheDocument();
  });

  it("does not allow read-only users to run migrations", async () => {
    render(<MigrationTab isAdmin={false} />);

    expect(await screen.findByText(/Admin access required/i)).toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });
});
