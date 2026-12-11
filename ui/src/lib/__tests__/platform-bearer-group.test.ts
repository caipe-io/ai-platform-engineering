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
      OIDC_GROUP_CLAIM: "groups",
      OIDC_GROUP_INCLUDELIST: "",
      OIDC_GROUP_EXCLUDELIST: "",
    };
    check = (await import("../auth-config")).hasRequiredBearerGroup;
    mockFetch = jest.spyOn(global, "fetch");
  });

  afterEach(() => {
    mockFetch.mockRestore();
    process.env = originalEnv;
  });

  it("uses group claims from the verified bearer when they already establish access", async () => {
    await expect(check("example-token", "example-subject", ["example-users"])).resolves.toBe(true);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("uses the configured provider's UserInfo when the bearer omits groups", async () => {
    mockFetch.mockResolvedValue(Response.json({ sub: "example-subject", groups: ["example-users"] }));
    await expect(check("example-token", "example-subject", [])).resolves.toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "http://identity.example.test/realms/example/protocol/openid-connect/userinfo",
      expect.objectContaining({
        headers: { Authorization: "Bearer example-token" }, cache: "no-store", redirect: "error",
      }),
    );
  });

  it.each([
    { sub: "other-subject", groups: ["example-users"] },
    { sub: "example-subject", groups: ["other-users"] },
  ])("denies UserInfo claims with the wrong subject or group", async (claims) => {
    mockFetch.mockResolvedValue(Response.json(claims));
    await expect(check("example-token", "example-subject", [])).resolves.toBe(false);
  });

  it("reports an identity provider outage separately from denied access", async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 502 }));
    await expect(check("example-token", "example-subject", [])).rejects.toMatchObject({ statusCode: 503 });
  });
});
