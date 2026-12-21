import { helperPageContext, helperPageLabel } from "@/lib/platform-helper-page-context";

it.each([
  ["/", "Home"],
  ["/settings/chat-and-agents", "Settings / Chat & agents"],
  ["/admin/people/teams", "Admin / Teams"],
  ["/credentials/connections", "Credentials / Connected Apps"],
  ["/knowledge-bases/search", "Knowledge Bases / Search"],
  ["/workflows", "Workflows"],
])("identifies the current %s page independently of query text", (pathname, label) => {
  const context = helperPageContext(pathname, "?token=example-secret");
  expect(context).toEqual({ page_id: pathname });
  expect(helperPageLabel(context.page_id)).toBe(label);
});

it.each([
  ["/dynamic-agents", "?agent=example-agent&token=example-secret", "agent", "example-agent"],
  ["/workflows", "?workflow=example-workflow&token=example-secret", "workflow", "example-workflow"],
  ["/skills/workspace/example%3Askill", "?token=example-secret", "skill", "example:skill"],
])("preserves only the selected resource ID for %s", (pathname, query, kind, resourceId) => {
  const context = helperPageContext(pathname, query);
  expect(context.focused_resource).toEqual({ kind, resource_id: resourceId });
  expect(helperPageLabel(context.page_id)).toBeDefined();
  expect(JSON.stringify(context)).not.toContain("example-secret");
});

it("reduces known dynamic paths to a fixed page ID", () => {
  expect(helperPageContext("/chat/example-private-conversation", "?token=example-secret")).toEqual({
    page_id: "/chat/[uuid]",
  });
  expect(helperPageLabel("/chat/[uuid]")).toBe("Chat conversation");
  expect(helperPageLabel("/chat/example-private-conversation")).toBeUndefined();
});

it("omits unknown pages and ignores suspicious or malformed focused resource values", () => {
  expect(helperPageContext("/unrecognized/secret", "?agent=example-agent")).toEqual({});
  expect(helperPageLabel("__proto__")).toBeUndefined();
  expect(helperPageLabel({ title: "Example injected title" })).toBeUndefined();
  expect(helperPageContext("/dynamic-agents", "?agent=ghp_example01234567890123456789")).toEqual({
    page_id: "/dynamic-agents",
  });
  expect(helperPageContext("/skills/workspace/%FF", "?token=example-secret")).toEqual({
    page_id: "/skills/workspace/[id]",
  });
});
