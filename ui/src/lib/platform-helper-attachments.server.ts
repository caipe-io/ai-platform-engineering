import { ApiError } from "@/lib/api-middleware";
import { HELPER_IMAGE_LIMITS, type InputFile } from "@/lib/file-attachments";

export const MAX_HELPER_JSON_BYTES = 6 * 1024 * 1024;

type HelperImageMime = (typeof HELPER_IMAGE_LIMITS.mimeTypes)[number];
type HelperImage = InputFile & { mime_type: HelperImageMime; size: number };
export type HelperImageMetadata = Omit<HelperImage, "data">;

function imageMime(bytes: Buffer): HelperImageMime | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex")) &&
      bytes.toString("latin1", 12, 16) === "IHDR") return "image/png";
  if (bytes.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"))) return "image/jpeg";
  const header = bytes.toString("latin1", 0, 6);
  if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  if (bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 12) === "WEBP") return "image/webp";
}

export function parseHelperImages(input: unknown, screenText: (value: string) => string): HelperImage[] {
  if (input === undefined) return [];
  if (!Array.isArray(input) || input.length > HELPER_IMAGE_LIMITS.maxFiles) {
    throw new ApiError("Attach up to 3 images per message.", 400);
  }
  let total = 0;
  return input.map((file: unknown) => {
    if (!file || typeof file !== "object" || Array.isArray(file)) {
      throw new ApiError("Attachments must be inline images.", 400);
    }
    const { mime_type, data, name, uri } = file as Record<string, unknown>;
    if (uri !== undefined || typeof mime_type !== "string" || typeof data !== "string" ||
        !data || data.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data)) {
      throw new ApiError("Attachments must be inline images.", 400);
    }
    const size = Buffer.byteLength(data, "base64");
    total += size;
    if (size > HELPER_IMAGE_LIMITS.maxFileBytes || total > HELPER_IMAGE_LIMITS.maxTotalBytes) {
      throw new ApiError("Images must be at most 2 MiB each and 4 MiB total.", 413);
    }
    const bytes = Buffer.from(data, "base64");
    const actualMime = imageMime(bytes);
    if (!actualMime || actualMime !== mime_type || bytes.toString("base64") !== data) {
      throw new ApiError("Attach a valid PNG, JPEG, GIF or WebP image.", 400);
    }
    const filename = typeof name === "string"
      ? screenText(name.split(/[\\/]/).at(-1) ?? "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, 120)
      : "";
    return { mime_type: actualMime, data, name: filename || "Attached image", size };
  });
}
