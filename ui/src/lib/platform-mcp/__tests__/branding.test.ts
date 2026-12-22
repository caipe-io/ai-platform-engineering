import { platformMcpName } from "../branding";

describe("platformMcpName", () => {
  it.each([
    ["Example App", "example-app"],
    ["--Éxample\n$(test) \"&", "example-test"],
    ["例", "platform"],
    [" ", "platform"],
    ["x".repeat(49) + " more", "x".repeat(49)],
  ])("provides a shell-safe server name for %j", (input, expected) => {
    expect(platformMcpName(input)).toBe(expected);
  });
});
