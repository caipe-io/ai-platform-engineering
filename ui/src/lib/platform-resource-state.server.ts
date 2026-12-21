import { createHash } from "node:crypto";

import { ApiError } from "@/lib/api-error";
import { redactSecrets } from "@/lib/crawl-stream";

export const PLATFORM_RESOURCE_KINDS = [
  "agent", "skill", "workflow", "schedule", "autonomous", "rag_collection", "rag_web_source",
] as const;
export type PlatformResourceKind = (typeof PLATFORM_RESOURCE_KINDS)[number];

export const MUTABLE_PLATFORM_FIELDS: Record<PlatformResourceKind, ReadonlySet<string>> = {
  agent: new Set([
    "name", "description", "system_prompt", "model", "subagents", "skills",
    "datasource_ids", "rag_collection_ids", "ui", "enabled", "builtin_tools",
  ]),
  skill: new Set([
    "name", "description", "category", "tasks", "is_quick_start", "difficulty", "skill_content",
  ]),
  workflow: new Set(["name", "description", "steps"]),
  schedule: new Set(["agent_id", "edit_agent_id", "enabled", "cron", "tz", "message_template", "title"]),
  autonomous: new Set([
    "name", "description", "dynamic_agent_id", "prompt", "trigger", "enabled",
    "misfire_grace_seconds", "retry_limit",
  ]),
  rag_collection: new Set(["name", "description", "source_ids"]),
  rag_web_source: new Set(["name", "url", "crawl_mode", "max_pages", "max_depth"]),
};

export function agentHasKnowledgeBaseSearch(agent: Record<string, unknown>): boolean {
  const selection = (agent.allowed_tools as Record<string, unknown> | undefined)?.["knowledge-base"];
  return selection === true || Array.isArray(selection) && (!selection.length || selection.includes("search"));
}

export function agentBuiltinToolEnabled(agent: Record<string, unknown> | null, toolId: string): boolean {
  const tools = agent?.builtin_tools as Record<string, { enabled?: unknown } | null> | undefined;
  return tools?.[toolId]?.enabled === true;
}

const SECRET_FIELD = /(?:^|_)(?:credentials?|(?:client_?)?secrets?|pass(?:word|phrase)|(?:api|access|private|client)_?key|(?:access|refresh|id|service|auth|private)_?token|authorization|cookie|headers?|webhook_?url)(?:_|$)/i;
const CREDENTIAL_LABEL = String.raw`(?:api[_-]?key|(?:access|refresh|private|service)[_-]?token|client[_-]?secret|password|passphrase|secret|private[_-]?key)`;
const SECRET_ASSIGNMENT = new RegExp(
  String.raw`\b(${CREDENTIAL_LABEL}\s*[:=]\s*)(?:"(?:[^"\\]|\\[\s\S])*"|'(?:[^'\\]|\\[\s\S])*'|[^\s,;]+)`, "gi",
);
const CREDENTIAL_HEADER = /\b((?:authorization|cookie)\s*:\s*)[^\r\n]+/gi;
const AUTHORIZATION_VALUE = /\b(authorization\s*:\s*|bearer\s+)[\w.+/=:-]{20,}/gi;
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g;
const INCOMPLETE_CREDENTIAL = new RegExp(
  String.raw`["']?\b(?:${CREDENTIAL_LABEL}|authorization|cookie|x-auth-token)["']?\s*(?:[:=]\s*(?:bearer\s+|"(?:[^"\\]|\\[\s\S])*|'(?:[^'\\]|\\[\s\S])*)?)?$|\bbearer\s+$`, "i",
);
const PRIVATE_KEY_BOUNDARY = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
const MAX_VIEW_TEXT_LENGTH = 32_000;
const MAX_VIEW_VALUES = 1_000;

const MASKED_VALUE = '"[redacted]"';
const MAX_ENCODING_DEPTH = 4;

/** Find the end of one value without parsing or reformatting the surrounding prompt. */
function serializedValueEnd(text: string, start: number): number | undefined {
  if (start === text.length) return;
  if (!/["'\[{]/.test(text[start])) {
    let end = start;
    while (end < text.length && !/[\s,;}\]]/.test(text[end])) end++;
    return end > start ? end : undefined;
  }
  let quote = "";
  let depth = 0;
  for (let i = start; i < text.length; i++) {
    const char = text[i];
    if (quote) {
      if (char === "\\") i++;
      else if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "{" || char === "[") {
      depth++;
    } else if (char === "}" || char === "]") {
      depth--;
    }
    if (!quote && !depth) return i + 1;
  }
  // Truncation can leave a string or container open. Never emit its suffix.
}

/** A prompt can contain prose, fragments, duplicate keys and multiple JSON documents. */
function* serializedCredentials(text: string) {
  // Start only at unescaped quotes. Escaped keys belong to a nested encoding.
  const fields = /(?<!\\)("(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*')\s*(?::\s*|$)/g;
  for (let match; (match = fields.exec(text));) {
    const key = match[1].slice(1, -1).replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    if (!isSecretField(key)) continue;
    const start = fields.lastIndex;
    const end = serializedValueEnd(text, start);
    yield { keyStart: match.index, start, end };
    if (end === undefined) return;
    fields.lastIndex = end;
  }
}

function redactSerializedFields(text: string, depth = 0): string {
  let result = "";
  let offset = 0;
  for (const { start, end } of serializedCredentials(text)) {
    if (start === text.length) break;
    result += text.slice(offset, start) + MASKED_VALUE;
    offset = end ?? text.length;
  }
  result += text.slice(offset);
  if (!result.includes("\\")) return result;

  // Consume each quoted literal once. An unfinished literal owns the remaining text.
  let screened = "";
  let cursor = 0;
  while (cursor < result.length) {
    const start = result.indexOf('"', cursor);
    if (start === -1) break;
    const end = serializedValueEnd(result, start) ?? result.length;
    screened += result.slice(cursor, start) + redactEncodedLiteral(result.slice(start, end), depth);
    cursor = end;
  }
  return screened + result.slice(cursor);
}

// A log message can contain stringified JSON. Preserve the original spelling of safe literals.
function redactEncodedLiteral(literal: string, depth: number): string {
  if (!/\\["\\u]/.test(literal)) return literal;
  if (depth >= MAX_ENCODING_DEPTH) return MASKED_VALUE;
  let decoded: string;
  try {
    decoded = JSON.parse(literal);
  } catch (error) {
    if (error instanceof SyntaxError) return MASKED_VALUE;
    throw error;
  }
  const screened = redactSerializedFields(decoded, depth + 1);
  return screened === decoded ? literal : JSON.stringify(screened);
}

export function redactPlatformText(value: string): string {
  return redactSecrets(redactSerializedFields(value))
    .replace(SECRET_ASSIGNMENT, "$1[redacted]")
    .replace(CREDENTIAL_HEADER, "$1[redacted]")
    .replace(AUTHORIZATION_VALUE, "$1[redacted]")
    .replace(PRIVATE_KEY_BLOCK, "[redacted private key]");
}

/** Return the prefix that can be screened without splitting a potential multiline credential. */
export function platformSafeTextBoundary(text: string): number {
  const end = text.lastIndexOf("\n") + 1;
  const complete = text.slice(0, end);
  const credentialStart = complete.search(INCOMPLETE_CREDENTIAL);
  let safeEnd = end;
  for (const { keyStart, end: valueEnd } of serializedCredentials(complete)) {
    if (valueEnd === undefined) safeEnd = keyStart;
  }
  let openKeyStart = end;
  for (const match of complete.matchAll(PRIVATE_KEY_BOUNDARY)) {
    openKeyStart = match[1] === "BEGIN" ? match.index : end;
  }
  return Math.min(safeEnd, openKeyStart, credentialStart < 0 ? end : credentialStart);
}

function isSecretField(key: string): boolean {
  const normalizedKey = key.replace(/([a-z\d])([A-Z])/g, "$1_$2").replaceAll("-", "_");
  return SECRET_FIELD.test(normalizedKey) ||
    ["token", "env", "environment", "auth", "__proto__", "constructor", "prototype"].includes(normalizedKey.toLowerCase());
}

export function platformSafeView(value: unknown): unknown {
  let remaining = MAX_VIEW_VALUES;
  function visit(entry: unknown, depth: number): unknown {
    if (--remaining < 0 || depth > 16) return "[truncated]";
    if (typeof entry === "string") {
      const redacted = redactPlatformText(entry);
      return redacted.length > MAX_VIEW_TEXT_LENGTH
        ? `${redacted.slice(0, MAX_VIEW_TEXT_LENGTH)}…[truncated]`
        : redacted;
    }
    if (entry instanceof Date) return entry.toISOString();
    if (Array.isArray(entry)) {
      const elements = entry.slice(0, Math.max(0, remaining)).map(item => visit(item, depth + 1));
      if (elements.length < entry.length) elements.push("[truncated]");
      return elements;
    }
    if (entry && typeof entry === "object") {
      return Object.fromEntries(Object.entries(entry)
        .slice(0, Math.max(0, remaining))
        .map(([key, item]) => [
          redactPlatformText(key),
          isSecretField(key) ? "[redacted]" : visit(item, depth + 1),
        ]));
    }
    return entry;
  }
  return visit(value, 0);
}

export function assertPlatformSecretFree(value: unknown, depth = 0): void {
  if (depth > 16) throw new ApiError("Change payload contains overly nested data", 400);
  if (typeof value === "string" && redactPlatformText(value) !== value) {
    throw new ApiError("Platform changes cannot contain credentials or secrets", 400);
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value)) {
      if (isSecretField(key)) throw new ApiError("Platform changes cannot contain credential fields", 400);
      assertPlatformSecretFree(key, depth + 1);
      assertPlatformSecretFree(entry, depth + 1);
    }
  }
}

export function platformResourceSnapshot(
  kind: PlatformResourceKind,
  resource: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries([...MUTABLE_PLATFORM_FIELDS[kind]]
    .filter(field => field !== "builtin_tools" && resource[field] !== undefined)
    .map(field => [field, resource[field]]));
}

export function platformResourceView(
  kind: PlatformResourceKind,
  resource: Record<string, unknown>,
): Record<string, unknown> {
  return platformSafeView(platformResourceSnapshot(kind, resource)) as Record<string, unknown>;
}

function stableValue(value: unknown): unknown {
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    const input = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(input).sort().map(key => [key, stableValue(input[key])]));
  }
  return value;
}

export function platformResourceRevision(kind: PlatformResourceKind, resource: Record<string, unknown>): string {
  const resourceVersion = kind === "autonomous" ? resource.revision
    : kind === "schedule" ? resource.version
    : kind === "rag_collection" ? resource.updated_at : undefined;
  const canonical = JSON.stringify(stableValue({
    resourceVersion,
    content: platformResourceSnapshot(kind, resource),
    ...(kind === "agent" && { builtinTools: resource.builtin_tools ?? undefined }),
  }));
  return createHash("sha256").update(canonical).digest("hex");
}

const EXPECTED_PLATFORM_REVISION = new WeakMap<Request, { revision: string; enableKnowledgeBaseSearch: boolean }>();

export function setExpectedPlatformRevision(request: Request, revision: string | null, enableKnowledgeBaseSearch = false): void {
  if (revision) EXPECTED_PLATFORM_REVISION.set(request, { revision, enableKnowledgeBaseSearch });
}

export function platformChangeEnablesKnowledgeBaseSearch(request: Request): boolean {
  return EXPECTED_PLATFORM_REVISION.get(request)?.enableKnowledgeBaseSearch === true;
}

export function requireExpectedPlatformRevision(
  request: Request,
  kind: PlatformResourceKind,
  resource: object,
): boolean {
  const expected = EXPECTED_PLATFORM_REVISION.get(request);
  if (!expected) return false;
  if (platformResourceRevision(kind, resource as Record<string, unknown>) !== expected.revision) {
    throw new ApiError("The resource changed after this proposal was created. Create a new proposal.", 409);
  }
  return true;
}
