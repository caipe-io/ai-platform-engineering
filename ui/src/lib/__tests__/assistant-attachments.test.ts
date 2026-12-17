import { acceptedExtensions, encodedFileError, normalizeAssistantFile, parseAttachmentPolicy, validateAssistantFiles } from "../assistant-attachments";

const policy = parseAttachmentPolicy({ maxFiles: 1, formats: [
  { extensions: ["txt"], mimeType: "text/plain", maxBytes: 3 },
  { extensions: ["pdf"], mimeType: "application/pdf", maxBytes: 8 },
] });
const text = new File(["abc"], "example.TXT");

it("uses the declared extensions, normalizes missing MIME and counts staged files", () => {
  expect(acceptedExtensions(policy)).toBe(".txt,.pdf");
  const result = validateAssistantFiles(policy, [], [text, text]);
  expect(result.accepted[0].type).toBe("text/plain");
  expect(result.rejected).toHaveLength(1);
  expect(validateAssistantFiles(policy, [text], [text]).accepted).toHaveLength(0);
});

it("rejects empty, unsupported and oversized files, including encoded input", () => {
  expect(validateAssistantFiles(policy, [], [new File([], "x.txt"), new File(["abc"], "x.exe"),
    new File(["abcd"], "x.txt")]).rejected).toHaveLength(3);
  const file = { name: "a.txt", mime_type: "text/plain", data: "YWJj" };
  expect(encodedFileError(policy, [file])).toBeUndefined();
  expect(encodedFileError(policy, [{ ...file, data: "YWJjZA==" }])).toBeDefined();
  expect(encodedFileError(policy, [file, file])).toBeDefined();
});

it("rejects malformed or overbroad discovery data", () => {
  for (const change of [{ extensions: ["*"] }, { mimeType: "image/svg+xml" }, { maxBytes: 1e12 }]) {
    expect(() => parseAttachmentPolicy({ maxFiles: 1, formats: [{ ...policy.formats[0], ...change }] })).toThrow();
  }
});

it("normalizes known aliases without retyping arbitrary data and rechecks the wire format", () => {
  const yaml = parseAttachmentPolicy({ maxFiles: 1, formats: [
    { extensions: ["yaml", "yml"], mimeType: "application/yaml", maxBytes: 4 },
  ] });
  const staged = validateAssistantFiles(yaml, [], [new File(["a: 1"], "case.YML", { type: "application/x-yaml" })]);
  expect(staged.accepted[0].type).toBe("application/yaml");
  for (const file of [new File(["a"], "../a.yml"), new File(["a"], "a.yml", { type: "image/png" })]) {
    expect(validateAssistantFiles(yaml, [], [file]).rejected).toHaveLength(1);
  }
  const file = { name: "x.yml", mime_type: "application/yaml", data: "YTogMQ==" };
  expect(encodedFileError(yaml, [file])).toBeUndefined();
  for (const change of [{ data: "!!!!" }, { data: "a" }, { data: "ab=c" }, { name: "../x.yml" },
    { mime_type: "text/html" }, { data: "YWJjZGU=" }]) {
    expect(encodedFileError(yaml, [{ ...file, ...change }])).toBeDefined();
  }
});

it.each([
  ["md", "text/markdown"], ["markdown", "text/x-markdown"], ["csv", "text/csv"], ["csv", "application/csv"],
])("normalizes %s (%s) on selection and replay without rewriting history", (extension, type) => {
  const app = parseAttachmentPolicy({ maxFiles: 1, formats: [
    { extensions: [extension], mimeType: "text/plain", maxBytes: 10 },
  ] });
  const name = "draft." + extension;
  const stored = { name, mime_type: type, data: "YQ==" };
  expect(validateAssistantFiles(app, [], [new File(["a"], name, { type })]).accepted[0].type).toBe("text/plain");
  expect(encodedFileError(app, [stored])).toBeUndefined();
  expect(normalizeAssistantFile(app, stored).mime_type).toBe("text/plain");
  expect(stored.mime_type).toBe(type);
  expect(encodedFileError(app, [{ ...stored, mime_type: "image/jpeg" }])).toBeDefined();
});

it.each([undefined, null, 42, {}])("rejects a malformed stored name on Retry without throwing (%p)", name => {
  const stored = Object.freeze({ name, mime_type: "text/plain", data: "YQ==" });
  const file = normalizeAssistantFile(policy, stored as unknown as Parameters<typeof normalizeAssistantFile>[1]);
  expect(file).toBe(stored);
  expect(encodedFileError(policy, [file])).toContain("Choose the file again");
});
