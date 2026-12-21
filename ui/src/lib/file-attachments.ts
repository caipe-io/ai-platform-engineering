/**
 * File-attachment helpers for multimodal chat input.
 *
 * Pure, framework-free utilities shared by the composer: the MIME allowlist,
 * size caps, browser base64 encoding, and validation. The allowlist and caps
 * MUST mirror the backend (`_SUPPORTED_IMAGE_MIME_TYPES` +
 * `_SUPPORTED_DOC_MIME_TYPES` in the dynamic-agents runtime, and the Slack
 * ingress caps) so the UI rejects the same files the model would silently drop.
 */

/** The multimodal payload shape the backend expects per file. */
export interface InputFile {
  mime_type: string;
  data: string; // base64, no data: URI prefix
  name: string;
}

/** Image MIME types Bedrock's Converse API can ingest as image blocks. */
export const ACCEPTED_IMAGE_MIME_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

/**
 * Document MIME types the backend maps to document blocks. Text-family docs
 * (txt/md/csv/html/xml) are sent to Anthropic models as text document sources;
 * xml is Anthropic-only (Bedrock Converse has no xml format), so a non-Anthropic
 * agent skips it server-side with a warning rather than erroring.
 */
export const ACCEPTED_DOC_MIME_TYPES = [
  "application/pdf",
  "text/csv",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.ms-excel",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "text/html",
  "text/plain",
  "text/markdown",
  "text/xml",
  "application/xml",
] as const;

/** Every MIME type the composer will accept before upload. */
export const ACCEPTED_MIME_TYPES: readonly string[] = [
  ...ACCEPTED_IMAGE_MIME_TYPES,
  ...ACCEPTED_DOC_MIME_TYPES,
];

// Some desktop pickers have no MIME mapping for these extensions. The default
// runtime can read JSON and YAML as plain UTF-8, but has no PowerPoint reader.
const documentTypes = new Map<string, string>([
  ["log", "text/plain"], ["jfif", "image/jpeg"], ["png", "image/png"], ["jpg", "image/jpeg"], ["jpeg", "image/jpeg"],
  ["webp", "image/webp"], ["gif", "image/gif"],
  ["html", "text/html"], ["htm", "text/html"], ["xml", "application/xml"],
  ["pdf", "application/pdf"], ["doc", "application/msword"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["xls", "application/vnd.ms-excel"],
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["md", "text/markdown"], ["markdown", "text/markdown"], ["txt", "text/plain"],
  ["csv", "text/csv"], ["json", "text/plain"], ["yaml", "text/plain"], ["yml", "text/plain"],
]);
export const ACCEPT_ATTRIBUTE = [...ACCEPTED_MIME_TYPES, ...Array.from(documentTypes.keys(), ext => "." + ext)].join(",");

const aliases = new Map<string, string[]>([
  ["md", ["text/markdown", "text/plain", "text/x-markdown"]],
  ["csv", ["text/csv", "text/plain", "application/vnd.ms-excel", "application/csv"]],
  ["json", ["text/plain", "application/json", "text/json"]],
  ["yaml", ["text/plain", "application/yaml", "application/x-yaml", "text/yaml", "text/x-yaml"]],
  ["xml", ["text/xml", "application/xml"]],
]);

export function fileExtension(name: string): string {
  return name.match(/\.([a-z0-9]+)$/i)?.[1].toLowerCase() ?? "";
}

/** Use the same alias rules for the picker, drafts and persisted messages. */
export function matchesDocumentMime(name: string, type: string, mime: string): boolean {
  if (typeof type !== "string") return false;
  const ext = fileExtension(name);
  const key = ext === "yml" ? "yaml" : ext === "markdown" ? "md" : ext;
  return type === mime || !type || type === "application/octet-stream" || aliases.get(key)?.includes(type) === true;
}

export function asDocument(file: File, mime: string): File | undefined {
  if (file.type === mime) return file;
  if (!matchesDocumentMime(file.name, file.type, mime)) return;
  return new File([file], file.name, { type: mime, lastModified: file.lastModified });
}

export function filenameError(name: string): string | undefined {
  if (!name || name.length > 255 || /^[.\s-]|[\\/\p{Cc}\p{Cf}]/u.test(name)) {
    return "Use a simple filename without paths or control characters.";
  }
}

// Catch obvious renames before sending. The receiving runtime still verifies and
// parses the full document. A ZIP header alone cannot establish the Office kind.
function checkDocumentContent(name: string, data: string): void {
  const ext = fileExtension(name);
  if (["pdf", "doc", "xls", "docx", "xlsx", "pptx"].includes(ext)) {
    const start = atob(data.slice(0, 12));
    const signature = ext === "pdf" ? "%PDF-" : ext === "doc" || ext === "xls"
      ? "\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" : "PK\x03\x04";
    if (!start.startsWith(signature)) throw new Error("The document content does not match its extension.");
  }
  if (!["txt", "log", "csv", "md", "markdown", "json", "yaml", "yml"].includes(ext)) return;
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let nonBlank = false;
  // Base64 chunks must end on quartet boundaries. Stream UTF-8 across chunks.
  const step = 64 * 1024;
  try {
    for (let i = 0; i < data.length; i += step) {
      const bytes = Uint8Array.from(atob(data.slice(i, i + step)), c => c.charCodeAt(0));
      const text = decoder.decode(bytes, { stream: i + step < data.length });
      if (text.includes("\0")) throw new Error();
      if (text.trim()) nonBlank = true;
    }
  } catch {
    throw new Error("Choose a UTF-8 text file without null characters.");
  }
  if (!nonBlank) throw new Error("Choose a file containing readable text.");
}

/** Per-file cap (20 MiB) — mirrors the Slack ingress guard. */
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Cumulative cap across all attachments in one turn (40 MiB). */
export const MAX_TOTAL_BYTES = 40 * 1024 * 1024;

export const HELPER_IMAGE_LIMITS = {
  mimeTypes: ACCEPTED_IMAGE_MIME_TYPES,
  maxFiles: 3,
  minFileBytes: 1,
  maxFileBytes: 2 * 1024 * 1024,
  maxTotalBytes: 4 * 1024 * 1024,
};
/**
 * Max attachment size (bytes) whose base64 data we persist inline in Mongo.
 * Above this we keep the name/size but drop the data, so the transcript still
 * shows a document chip on reload without bloating conversation documents.
 * ~1.5 MiB of original bytes ≈ ~2 MiB of base64.
 */
export const MAX_INLINE_PERSIST_BYTES = Math.floor(1.5 * 1024 * 1024);

export function isAcceptedMimeType(mimeType: string): boolean {
  return ACCEPTED_MIME_TYPES.includes(mimeType);
}

/** Human-readable byte size, e.g. "1.2 MB". */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
}

/**
 * Read a File in the browser and produce the backend's InputFile shape.
 *
 * Uses FileReader's data URL and strips the `data:<mime>;base64,` prefix, which
 * is the most widely-supported path to base64 in browsers/jsdom.
 */
export function fileToInputFile(file: File): Promise<InputFile> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () =>
      reject(reader.error ?? new Error(`Failed to read file: ${file.name}`));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== "string") {
        reject(new Error(`Unexpected read result for file: ${file.name}`));
        return;
      }
      // result is `data:<mime>;base64,<payload>` — keep only the payload.
      const comma = result.indexOf(",");
      const data = comma >= 0 ? result.slice(comma + 1) : result;
      try {
        checkDocumentContent(file.name, data);
      } catch (error) {
        reject(error);
        return;
      }
      resolve({
        // Fall back to the browser-reported type; some docs (e.g. .md) may be "".
        mime_type: file.type || "application/octet-stream",
        data,
        name: file.name,
      });
    };
    reader.readAsDataURL(file);
  });
}

export interface RejectedFile {
  name: string;
  reason: string;
}

export interface ValidationResult {
  accepted: File[];
  rejected: RejectedFile[];
}

/**
 * Split incoming files into those that may be attached and those rejected,
 * enforcing MIME allowlist, per-file cap, and the cumulative cap across files
 * already staged plus everything accepted so far in this batch.
 *
 * @param existing Files already staged in the composer (count toward the total cap).
 * @param incoming New files the user is trying to add.
 */
export function validateFiles(
  existing: File[],
  incoming: File[],
  {
    mimeTypes = ACCEPTED_MIME_TYPES,
    maxFiles = Infinity,
    minFileBytes = 1,
    maxFileBytes = MAX_FILE_BYTES,
    maxTotalBytes = MAX_TOTAL_BYTES,
  }: { mimeTypes?: readonly string[]; maxFiles?: number; minFileBytes?: number; maxFileBytes?: number; maxTotalBytes?: number } = {},
): ValidationResult {
  const accepted: File[] = [];
  const rejected: RejectedFile[] = [];

  let runningTotal = existing.reduce((sum, f) => sum + f.size, 0);

  for (const file of incoming) {
    const unsafe = filenameError(file.name);
    if (unsafe) {
      rejected.push({ name: file.name, reason: unsafe });
      continue;
    }
    const ext = fileExtension(file.name);
    const mime = documentTypes.get(ext);
    if (!mime && file.name.includes(".")) {
      rejected.push({ name: file.name, reason: "Unsupported file extension" });
      continue;
    }
    const normalized = mime && !(ext === "xml" && file.type === "text/xml") ? asDocument(file, mime) : file;
    if (!normalized || !mimeTypes.includes(normalized.type)) {
      rejected.push({
        name: file.name,
        reason: `Unsupported file type${file.type ? ` (${file.type})` : ""}`,
      });
      continue;
    }
    if (file.size < minFileBytes) {
      rejected.push({ name: file.name, reason: "Choose a non-empty file." });
      continue;
    }
    if (existing.length + accepted.length >= maxFiles) {
      rejected.push({ name: file.name, reason: "Only " + maxFiles + " images per message" });
      continue;
    }
    if (file.size > maxFileBytes) {
      rejected.push({
        name: file.name,
        reason: `Exceeds ${formatBytes(maxFileBytes)} per-file limit`,
      });
      continue;
    }
    if (runningTotal + file.size > maxTotalBytes) {
      rejected.push({
        name: file.name,
        reason: `Would exceed ${formatBytes(maxTotalBytes)} total attachment limit`,
      });
      continue;
    }
    runningTotal += file.size;
    accepted.push(normalized);
  }

  return { accepted, rejected };
}
