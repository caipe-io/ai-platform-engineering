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
