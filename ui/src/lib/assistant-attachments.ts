import { asDocument, matchesDocumentMime, fileExtension, filenameError, formatBytes, MAX_FILE_BYTES, MAX_TOTAL_BYTES, type InputFile, type ValidationResult } from "./file-attachments";

interface AttachmentFormat {
  extensions: string[];
  mimeType: string;
  maxBytes: number;
}

export interface AttachmentPolicy {
  maxFiles: number;
  formats: AttachmentFormat[];
}

export function parseAttachmentPolicy(value: unknown): AttachmentPolicy {
  const policy = value as AttachmentPolicy;
  if (!Number.isInteger(policy?.maxFiles) || policy.maxFiles < 1 || policy.maxFiles > 20 ||
      !Array.isArray(policy.formats) || !policy.formats.length || policy.formats.length > 32) {
    throw new Error("Invalid attachment limits");
  }
  const seen = new Set<string>();
  for (const format of policy.formats) {
    if (!Number.isInteger(format?.maxBytes) || format.maxBytes < 1 || format.maxBytes > MAX_FILE_BYTES ||
        typeof format.mimeType !== "string" || !/^(application|text)\/[a-z0-9.+-]{1,100}$/.test(format.mimeType) ||
        !Array.isArray(format.extensions) || !format.extensions.length || format.extensions.length > 8) {
      throw new Error("Invalid attachment format");
    }
    for (const ext of format.extensions) {
      if (typeof ext !== "string" || !/^[a-z0-9]{1,12}$/.test(ext) || seen.has(ext)) throw new Error("Invalid file extension");
      seen.add(ext);
    }
  }
  return policy;
}

export function acceptedExtensions(policy: AttachmentPolicy): string {
  return policy.formats.flatMap(format => format.extensions.map(ext => "." + ext)).join(",");
}

function fileFormat(policy: AttachmentPolicy, name: string) {
  const ext = fileExtension(name);
  return ext ? policy.formats.find(format => format.extensions.includes(ext)) : undefined;
}

function countError(policy: AttachmentPolicy): string {
  return policy.maxFiles === 1 ? "Attach one file per message." : `Attach up to ${policy.maxFiles} files per message.`;
}

/** Browser MIME tables vary (notably Markdown, YAML and CSV). The app validates the bytes. */
export function validateAssistantFiles(policy: AttachmentPolicy, existing: File[], incoming: File[]): ValidationResult {
  const accepted: File[] = [];
  const rejected: ValidationResult["rejected"] = [];
  let total = existing.reduce((sum, file) => sum + file.size, 0);
  for (const file of incoming) {
    const unsafe = filenameError(file.name);
    if (unsafe) {
      rejected.push({ name: file.name, reason: unsafe });
      continue;
    }
    const format = fileFormat(policy, file.name);
    if (!format) {
      rejected.push({ name: file.name, reason: "Choose a supported file (" + acceptedExtensions(policy).split(",").join(", ") + ")." });
      continue;
    }
    if (existing.length + accepted.length >= policy.maxFiles) {
      rejected.push({ name: file.name, reason: countError(policy) });
      continue;
    }
    if (!file.size || file.size > format.maxBytes || total + file.size > MAX_TOTAL_BYTES) {
      rejected.push({ name: file.name, reason: !file.size ? "Choose a non-empty file."
        : file.size > format.maxBytes ? `Choose a file up to ${formatBytes(format.maxBytes)}.`
        : `Keep attachments under ${formatBytes(MAX_TOTAL_BYTES)} in total.` });
      continue;
    }
    const normalized = asDocument(file, format.mimeType);
    if (!normalized) {
      rejected.push({ name: file.name, reason: "The file type does not match its extension." });
      continue;
    }
    total += file.size;
    accepted.push(normalized);
  }
  return { accepted, rejected };
}

/** Recheck already encoded first turns, queued messages and regenerated prompts. */
export function encodedFileError(policy: AttachmentPolicy, files: InputFile[]): string | undefined {
  if (files.length > policy.maxFiles) return countError(policy);
  let total = 0;
  for (const file of files) {
    if (!file || typeof file.name !== "string" || filenameError(file.name) ||
        typeof file.data !== "string" || file.data.length > Math.ceil(MAX_FILE_BYTES / 3) * 4 ||
        file.data.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(file.data)) {
      return "The attachment is invalid. Choose the file again.";
    }
    const format = fileFormat(policy, file.name);
    const size = file.data.length * 3 / 4 - (file.data.endsWith("==") ? 2 : file.data.endsWith("=") ? 1 : 0);
    total += size;
    if (total > MAX_TOTAL_BYTES || !format || !matchesDocumentMime(file.name, file.mime_type, format.mimeType) || size < 1 || size > format.maxBytes) {
      return "Choose a supported file within the agent’s size limit and send a new message.";
    }
  }
}

/** Return a copy for transmission. Never mutate a shared history entry. */
export function normalizeAssistantFile(policy: AttachmentPolicy, file: InputFile): InputFile {
  // Leave malformed history intact for encodedFileError to reject before sending.
  if (typeof file?.name !== "string") return file;
  const format = fileFormat(policy, file.name);
  return format && matchesDocumentMime(file.name, file.mime_type, format.mimeType)
    ? { ...file, mime_type: format.mimeType } : file;
}
