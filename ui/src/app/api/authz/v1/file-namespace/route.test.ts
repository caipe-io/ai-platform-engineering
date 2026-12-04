/** @jest-environment node */
import { NextRequest, NextResponse } from "next/server";

import { POST } from "./route";

const authenticate = jest.fn();
const authorize = jest.fn();
jest.mock("@/lib/da-proxy", () => ({ authenticateRequest: (...args: unknown[]) => authenticate(...args) }));
jest.mock("@/lib/harness-native-state", () => ({ resolveHarnessNativeNamespace: (...args: unknown[]) => authorize(...args) }));

const namespace = ["example-agent", "example-thread", "filesystem"];
const storageNamespace = ["example-agent", "example-storage-thread", "filesystem"];
const auth = { subject: "example-user" };

beforeEach(() => {
  jest.resetAllMocks();
  authenticate.mockResolvedValue(auth);
  authorize.mockResolvedValue(JSON.stringify(storageNamespace));
});

function request(action: string, bearer = true): NextRequest {
  return new NextRequest("https://example.test/api/authz/v1/file-namespace", {
    method: "POST",
    headers: bearer ? { Authorization: "Bearer example-token" } : {},
    body: JSON.stringify({ namespace, action }),
  });
}

it("returns only the authorized storage namespace", async () => {
  const result = await POST(request("read"));
  expect(await result.json()).toEqual({ namespace: storageNamespace });
  expect(authorize).toHaveBeenCalledWith(JSON.stringify(namespace), auth, "read");
});

it("requires bearer authentication before checking a namespace", async () => {
  expect((await POST(request("read", false))).status).toBe(401);
  expect(authenticate).not.toHaveBeenCalled();
  expect(authorize).not.toHaveBeenCalled();
});

it("preserves a resource-specific denial", async () => {
  authorize.mockResolvedValue(NextResponse.json({ error: "Denied" }, { status: 403 }));
  expect((await POST(request("delete"))).status).toBe(403);
  expect(authorize).toHaveBeenCalledWith(JSON.stringify(namespace), auth, "delete");
});
