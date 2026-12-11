/** @jest-environment node */
import { readTeamIdentities, TEAM_IDENTITY_CONFIG_INVALID } from "../team-identities.server";

const didA = "did:key:z6MkeXBLjYiSvqnhFb6D7sHm8yKm4jV45wwBFRaatf1cfZ76";
const didB = "did:key:z6Mkeb6dsrBTX95vPgLiZAcgRr6XJthFm1czoqFEx34DQtRo";
const cid = "baeareiexampleexampleexample";

it("reads bindings keyed by chat agent id", () => {
  const identities = readTeamIdentities(JSON.stringify({
    "a2a-remote-review": { did: didA, cid },
    "a2a-remote-risk": { did: didB, cid },
  }));
  expect(identities.get("a2a-remote-review")).toEqual({ did: didA, cid });
  expect(identities.size).toBe(2);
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
  ["one DID bound to two agents", JSON.stringify({ "a2a-remote-review": { did: didA, cid }, "a2a-remote-risk": { did: didA, cid } })],
])("fails closed on %s", (_case, raw) => {
  expect(() => readTeamIdentities(raw)).toThrow(expect.objectContaining({ statusCode: 503, code: TEAM_IDENTITY_CONFIG_INVALID }));
});
