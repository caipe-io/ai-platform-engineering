/** @jest-environment node */
jest.mock("../../native-extensions/manifests.generated", () => ({ installedNativeExtensionManifests: [] }), { virtual: true });

import { cancelHarnessGatewayRun } from "../harness-gateway";

beforeEach(() => {
  process.env.HARNESS_ENGINE_URL = "http://harness-engine:8010";
  process.env.HARNESS_ENGINE_INTERNAL_TOKEN = "test-internal-token";
});

afterEach(() => jest.restoreAllMocks());

it("cancels the named run instead of whatever is active", async () => {
  const fetchMock = jest.spyOn(global, "fetch").mockResolvedValue(new Response(
    JSON.stringify({ success: true, data: { run_id: "run-example", status: "cancelled", cancellation_requested: true } }),
    { status: 200 },
  ));

  const response = await cancelHarnessGatewayRun(
    { agent_id: "agent-example", conversation_id: "conversation-example", run_id: "run-example" },
    { subject: "test-user" },
  );

  expect(fetchMock).toHaveBeenCalledWith(
    expect.stringContaining("/api/v1/runs/run-example"),
    expect.objectContaining({ method: "DELETE" }),
  );
  expect(await response.json()).toMatchObject({ success: true, cancelled: true, run_id: "run-example" });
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
