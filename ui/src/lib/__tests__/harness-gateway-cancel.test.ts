/** @jest-environment node */
jest.mock("../../native-extensions/manifests.generated", () => ({ installedNativeExtensionManifests: [] }), { virtual: true });

import { cancelHarnessGatewayRun } from "../harness-gateway";

const RUN_RECORD = {
  run_id: "run-example",
  owner_subject: "test-user",
  agent_id: "agent-example",
  conversation_id: "conversation-example",
  status: "running",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status });
}

beforeEach(() => {
  jest.restoreAllMocks();
  process.env.HARNESS_ENGINE_URL = "http://harness-engine:8010";
  process.env.HARNESS_ENGINE_INTERNAL_TOKEN = "test-internal-token";
});

afterEach(() => jest.restoreAllMocks());

it("cancels the named run instead of whatever is active", async () => {
  const fetchMock = jest.spyOn(global, "fetch").mockImplementation(async (url, init) => {
    if (init?.method === "DELETE") {
      return jsonResponse({ success: true, data: { run_id: "run-example", status: "cancelled", cancellation_requested: true } });
    }
    // The lookup that scopes the run to the caller before anything is cancelled.
    return jsonResponse({ success: true, data: RUN_RECORD });
  });

  const response = await cancelHarnessGatewayRun(
    { agent_id: "agent-example", conversation_id: "conversation-example", run_id: "run-example" },
    { subject: "test-user" },
  );

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining("/api/v1/runs/run-example"),
    expect.objectContaining({ method: "GET" }),
  );
  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining("/api/v1/runs/run-example"),
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(await response.json()).toMatchObject({ success: true, cancelled: true, run_id: "run-example" });
});

it("denies a named cancellation for a run outside the authorized scope", async () => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["another user's run", { ...RUN_RECORD, owner_subject: "someone-else" }],
    ["another conversation's run", { ...RUN_RECORD, conversation_id: "conversation-other" }],
    ["another agent's run", { ...RUN_RECORD, agent_id: "agent-other" }],
    ["a run id the Engine does not confirm", { ...RUN_RECORD, run_id: "run-different" }],
  ];

  for (const [label, run] of cases) {
    const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(jsonResponse({ success: true, data: run }));
    fetchMock.mockClear();

    const response = await cancelHarnessGatewayRun(
      { agent_id: "agent-example", conversation_id: "conversation-example", run_id: "run-example" },
      { subject: "test-user" },
    );

    expect({ label, status: response.status }).toEqual({ label, status: 404 });
    expect({ label, body: await response.json() }).toEqual({ label, body: { success: false, error: "Run not found" } });
    // Nothing may reach the cancel itself: the DELETE is the side effect.
    expect({ label, deletes: fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE") }).toEqual({ label, deletes: [] });
    fetchMock.mockRestore();
  }
});

it("refuses to cancel when the run lookup is rejected", async () => {
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(
    jsonResponse({ success: false, error: "nope" }, 403),
  );

  const response = await cancelHarnessGatewayRun(
    { agent_id: "agent-example", conversation_id: "conversation-example", run_id: "run-example" },
    { subject: "test-user" },
  );

  expect(response.status).toBe(403);
  expect(fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(0);
});

it("refuses a named cancellation from a caller with no subject", async () => {
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(jsonResponse({ success: true, data: RUN_RECORD }));
  fetchMock.mockClear();

  const response = await cancelHarnessGatewayRun(
    { agent_id: "agent-example", conversation_id: "conversation-example", run_id: "run-example" },
    {},
  );

  // The gateway refuses before it can look the run up at all: no caller, no cancel.
  expect(response.status).toBe(401);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("falls back to the active run when no run id is known", async () => {
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(new Response(
    JSON.stringify({ success: true, data: { cancelled: true, run_id: "run-example", cancellation_requested: false } }),
    { status: 200 },
  ));

  const response = await cancelHarnessGatewayRun(
    { agent_id: "agent-example", conversation_id: "conversation-example" },
    { subject: "test-user" },
  );

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining("/api/v1/runs/cancel-active"),
    expect.objectContaining({ method: "POST" }),
  );
  expect(await response.json()).toMatchObject({ success: true, cancelled: true });
});

it.each(["", ".", "..", "a/b", "%2f", "  ", "x".repeat(257), {}, null])(
  "rejects malformed named cancellation %p without any engine operation", async (run_id) => {
    const fetchMock = jest.spyOn(global, "fetch").mockClear();
    const response = await cancelHarnessGatewayRun(
      { agent_id: "agent-example", conversation_id: "conversation-example", run_id },
      { subject: "test-user" },
    );
    expect(response.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  },
);
