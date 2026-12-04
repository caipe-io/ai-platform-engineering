/** @jest-environment node */
import { NextResponse } from "next/server";
import { resolveHarnessNativeNamespace } from "../harness-native-state";

const authorize = jest.fn();
const workflow = jest.fn();
const workflowAccess = jest.fn();
const pinned = jest.fn();
jest.mock("@/app/api/v1/chat/_conversation-authz", () => ({ authorizeConversationFileAccess: (...args: unknown[]) => authorize(...args) }));
jest.mock("@/lib/mongodb", () => ({ getCollection: async () => ({ findOne: (...args: unknown[]) => workflow(...args) }) }));
jest.mock("@/lib/server/workflow-cas-authz", () => ({ requireWorkflowRunAccess: (...args: unknown[]) => workflowAccess(...args) }));
jest.mock("@/lib/harness-gateway", () => ({ getPinnedHarnessGatewayTarget: (...args: unknown[]) => pinned(...args), getHarnessGatewayNativeThread: async () => "example-thread" }));
const raw = JSON.stringify(["example-agent", "example-thread", "filesystem"]);

beforeEach(() => { jest.resetAllMocks(); workflow.mockResolvedValue(null); authorize.mockResolvedValue({ denial: null }); pinned.mockResolvedValue(null); });

it("authorizes unbound native namespaces before forwarding them", async () => {
  authorize.mockResolvedValue({ denial: NextResponse.json({ error: "denied" }, { status: 403 }) });
  expect((await resolveHarnessNativeNamespace(raw, { subject: "other-user" }) as NextResponse).status).toBe(403);
  expect(pinned).not.toHaveBeenCalled();
});

it("preserves an authorized workflow namespace through the existing workflow adapter", async () => {
  workflow.mockResolvedValue({ _id: "example-thread", workflow_config_id: "example-agent" });
  expect(await resolveHarnessNativeNamespace(raw, { subject: "test-user" }, "write")).toBe(raw);
  expect(workflow).toHaveBeenCalledWith({ _id: { $eq: "example-thread" } });
  expect(workflowAccess).toHaveBeenCalledWith({ sub: "test-user", isServiceAccount: undefined }, expect.anything(), "write");
  expect(authorize).not.toHaveBeenCalled();
});

it("requires workflow delete permission for whole-namespace deletion", async () => {
  workflow.mockResolvedValue({ _id: "example-thread", workflow_config_id: "example-agent" });
  expect(await resolveHarnessNativeNamespace(raw, { subject: "test-user" }, "delete")).toBe(raw);
  expect(workflowAccess).toHaveBeenCalledWith(expect.objectContaining({ sub: "test-user" }), expect.anything(), "delete");
});

it("rejects non-string thread IDs before querying workflows", async () => {
  const invalidNamespace = JSON.stringify(["example-agent", { id: "example-thread" }, "filesystem"]);
  const response = await resolveHarnessNativeNamespace(invalidNamespace, { subject: "test-user" });
  expect((response as NextResponse).status).toBe(400);
  expect(workflow).not.toHaveBeenCalled();
});

it("rejects file operations during a handoff", async () => {
  pinned.mockResolvedValue(NextResponse.json({ error: "handoff" }, { status: 409 }));
  expect((await resolveHarnessNativeNamespace(raw, { subject: "test-user" }) as NextResponse).status).toBe(409);
});

it("keeps private skill snapshots outside the public file namespace", async () => {
  const privateNamespace = JSON.stringify(["example-agent", "example-thread", "skills-example"]);
  expect((await resolveHarnessNativeNamespace(privateNamespace, { subject: "test-user" }, "write") as NextResponse).status).toBe(403);
  expect(authorize).not.toHaveBeenCalled();
});
