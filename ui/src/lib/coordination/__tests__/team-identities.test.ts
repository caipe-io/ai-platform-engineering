/** @jest-environment node */
import { readTeamIdentities, TEAM_IDENTITY_CONFIG_INVALID, teammateRuntime } from "../team-identities.server";

// Placeholder Ed25519 did:key values: valid format, not real identities.
const exampleDid = (digit: string) => `did:key:z6Mk${digit.repeat(44)}`;

const didA = exampleDid("1");
const didB = exampleDid("2");
const cid = "baeareiexampleexampleexample";

it("reads bindings keyed by chat agent id", () => {
  const identities = readTeamIdentities(JSON.stringify({
    "a2a-remote-review": { did: didA, cid },
    "a2a-remote-risk": { did: didB, cid },
  }));
  expect(identities.get("a2a-remote-review")).toEqual({ did: didA, cid });
  expect(identities.size).toBe(2);
});

it("reads a sandbox runtime and defaults the rest to actors", () => {
  const sandbox = { tool: "codex", listener: "example-editor" };
  const identities = readTeamIdentities(JSON.stringify({
    "a2a-remote-editor": { did: didA, cid, sandbox },
    "a2a-remote-risk": { did: didB, cid },
  }));
  expect(identities.get("a2a-remote-editor")?.sandbox).toEqual(sandbox);
  expect(teammateRuntime(identities.get("a2a-remote-editor"))).toBe("codex");
  expect(teammateRuntime(identities.get("a2a-remote-risk"))).toBe("actor");
});

it("treats missing config as no identities", () => {
  expect(readTeamIdentities(undefined).size).toBe(0);
});

it.each([
  ["not JSON", "{"],
  ["a non-Ed25519 DID", JSON.stringify({ "a2a-remote-review": { did: "did:key:zQ3sExample", cid } })],
  ["a non-key DID method", JSON.stringify({ "a2a-remote-review": { did: "did:web:example.test", cid } })],
  ["a malformed CID", JSON.stringify({ "a2a-remote-review": { did: didA, cid: "short" } })],
  ["an unknown agent id shape", JSON.stringify({ "dynamic-agent": { did: didA, cid } })],
  ["an extra field such as a private key", JSON.stringify({ "a2a-remote-review": { did: didA, cid, key: "secret" } })],
  ["an unsupported sandbox tool", JSON.stringify({ "a2a-remote-review": { did: didA, cid, sandbox: { tool: "shell", listener: "example" } } })],
  ["a sandbox listener with unsafe characters", JSON.stringify({ "a2a-remote-review": { did: didA, cid, sandbox: { tool: "codex", listener: "a b" } } })],
  ["one DID bound to two agents", JSON.stringify({ "a2a-remote-review": { did: didA, cid }, "a2a-remote-risk": { did: didA, cid } })],
])("fails closed on %s", (_case, raw) => {
  expect(() => readTeamIdentities(raw)).toThrow(expect.objectContaining({ statusCode: 503, code: TEAM_IDENTITY_CONFIG_INVALID }));
});
