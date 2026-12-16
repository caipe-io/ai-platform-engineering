/** @jest-environment node */

import {
  assertPlatformSecretFree,
  platformResourceView,
  redactPlatformText,
} from "@/lib/platform-resource-state.server";

it("masks serialized credentials inside a prompt and rejects them in change payloads", () => {
  const systemPrompt = JSON.stringify({
    password: 'example"password',
    "x-auth-token": "example-auth-token",
    note: "preserve this text",
  });

  expect(platformResourceView("agent", { system_prompt: systemPrompt })).toEqual({
    system_prompt: '{"password":"[redacted]","x-auth-token":"[redacted]","note":"preserve this text"}',
  });
  expect(() => assertPlatformSecretFree({ system_prompt: systemPrompt }))
    .toThrow("Platform changes cannot contain credentials or secrets");
});

it("masks an unfinished quoted value at the end of a prompt", () => {
  expect(redactPlatformText('{"passphrase":"example phrase'))
    .toBe('{"passphrase":"[redacted]"');
});

it("uses the same field policy in structured data and JSON embedded in prose", () => {
  const values = {
    authToken: "example", "x-api-key": "example", id_token: "example", privateToken: "example",
    clientsecret: "example", headers: { nested: ['a } and an escaped "'] }, credentials: ["example"],
    "example region_access_key": "example", token_count: 42, note: "keep this",
  };
  const expected = platformResourceView("agent", { ui: values }).ui;
  expect(redactPlatformText(`Request: ${JSON.stringify(values)}.`)).toBe(`Request: ${JSON.stringify(expected)}.`);
});

it("screens duplicate, escaped and single-quoted keys without reformatting their neighbors", () => {
  const text = String.raw`{"to\u006ben": "first", "token": 123, "token":"second", 'auth-token': 'third', "count": 2}`;
  const masked = String.raw`{"to\u006ben": "[redacted]", "token": "[redacted]", "token":"[redacted]", 'auth-token': "[redacted]", "count": 2}`;
  expect(redactPlatformText(text)).toBe(masked);
  expect(redactPlatformText(masked)).toBe(masked);
});

it("screens nested log strings in prose while leaving safe JSON byte-for-byte intact", () => {
  const message = (password: string) => JSON.stringify({
    message: JSON.stringify({ detail: JSON.stringify({ password, note: "keep this" }) }),
    count: 1,
  });
  expect(redactPlatformText(`Prefix ${message('example"value')} suffix`)).toBe(`Prefix ${message("[redacted]")} suffix`);
  const safe = String.raw`Example: { "message": "{\"count\": 42}", "title": "token usage", "name": "\u0061" }`;
  expect(redactPlatformText(safe)).toBe(safe);
  expect(() => assertPlatformSecretFree({ system_prompt: safe })).not.toThrow();
});

it("screens separate encoded records in prose and preserves the spelling of safe literals", () => {
  const first = (token: string) => JSON.stringify(`{ "token": "${token}", "count": 1 }`);
  const safe = String.raw`"{\"note\":\"say \\\"hello\\\" in folder\\\\sample\",\"count\":\u0031}"`;
  const second = (password: string) => JSON.stringify({ password });

  const text = `First ${first("example-token")}, then ${safe}, and finally ${second("example-password")}.`;
  expect(redactPlatformText(text)).toBe(`First ${first("[redacted]")}, then ${safe}, and finally ${second("[redacted]")}.`);
});

it("masks a truncated encoded record ending in a dangling backslash", () => {
  const truncated = String.raw`Prefix "{\"token\":\"example-token` + "\\";
  expect(redactPlatformText(truncated)).toBe('Prefix "[redacted]"');
});

it("fails closed on excessive encoding depth and truncated encoded values", () => {
  let text = JSON.stringify({ token: "synthetic-marker" });
  for (let i = 0; i < 8; i++) text = JSON.stringify({ message: text });
  expect(redactPlatformText(text)).not.toContain("synthetic-marker");
  expect(redactPlatformText(String.raw`{"message":"{\"token\":\"synthetic-marker`)).not.toContain("synthetic-marker");
});
