/** @jest-environment node */

jest.mock("../mongodb", () => ({ isMongoDBConfigured: true }));

describe("group admission for verified platform bearers", () => {
  const originalEnv = process.env;
  let check: typeof import("../auth-config").hasRequiredBearerGroup;
  let mockFetch: jest.SpyInstance;

  beforeEach(async () => {
    jest.resetModules();
    process.env = {
      ...originalEnv,
      OIDC_ISSUER: "https://example.test/realms/example",
      OIDC_DISCOVERY_URL: "http://identity.example.test/realms/example/.well-known/openid-configuration",
      OIDC_REQUIRED_GROUP: "example-users",
      OIDC_GROUP_CLAIM: "example_membership",
      OIDC_GROUP_INCLUDELIST: "^example-",
      OIDC_GROUP_EXCLUDELIST: "^example-suspended",
    };
    check = (await import("../auth-config")).hasRequiredBearerGroup;
    mockFetch = jest.spyOn(global, "fetch");
  });

  afterEach(() => {
    mockFetch.mockRestore();
    process.env = originalEnv;
  });

  it("uses group claims from the verified bearer when they already establish access", async () => {
    await expect(check("example-token", "example-subject", { example_membership: ["example-users"] })).resolves.toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses the configured provider's UserInfo when the bearer omits groups", async () => {
    mockFetch.mockResolvedValue(Response.json({ sub: "example-subject", example_membership: ["example-users"] }));
    await expect(check("example-token", "example-subject", { groups: ["example-users"] })).resolves.toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://identity.example.test/realms/example/protocol/openid-connect/userinfo",
      expect.objectContaining({
        headers: { Authorization: "Bearer example-token" }, cache: "no-store", redirect: "error",
      }),
    );
  });

  it.each([
    { sub: "other-subject", example_membership: ["example-users"] },
    { sub: "example-subject", groups: ["other-users"] },
    { sub: "example-subject", groups: ["example-users"] },
  ])("denies UserInfo claims with the wrong subject or group", async (claims) => {
    mockFetch.mockResolvedValue(Response.json(claims));
    await expect(check("example-token", "example-subject", { groups: ["example-users"] })).resolves.toBe(false);
  });

  it("applies the browser group filters to both verified JWT and UserInfo claims", async () => {
    jest.resetModules();
    process.env.OIDC_REQUIRED_GROUP = "example-suspended";
    check = (await import("../auth-config")).hasRequiredBearerGroup;
    const claims = { sub: "example-subject", example_membership: ["example-suspended"] };
    mockFetch.mockResolvedValue(Response.json(claims));
    await expect(check("example-token", "example-subject", claims)).resolves.toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("reports an identity provider outage separately from denied access", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 502 }));
    await expect(check("example-token", "example-subject")).rejects.toMatchObject({ statusCode: 503 });
  });
});
