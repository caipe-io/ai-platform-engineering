import { diffLines } from "@/components/ai-assist/diff-lines";

export const PRIVATE_REVIEW_MESSAGE = "Use a direct message or the app's chat to review changes to private settings.";
export const BOT_CONFIRMATION_CODE = /^[a-f0-9]{12}$/;
export const BOT_DIFF_MAX_BYTES = 2_500;

// Escape backslashes and invisible formatting characters so the review shows the exact text.
const botDiffEscape = new RegExp("[\\\\\\x00-\\x08\\x0b-\\x1f\\x7f-\\x9f\\u061c\\u200e\\u200f\\u2028-\\u202e\\u2066-\\u2069]", "gu");

export function formatBotPromptDiff(before: string, after: string, contextLines = 1): string | null {
  const oldLines = before.split("\n").length;
  const newLines = after.split("\n").length;
  if (oldLines > 500 || newLines > 500 || before === after) return null;
  // Retain a terminal empty line so changes to the final newline remain reviewable.
  const lines = diffLines(before + "\n", after + "\n");
  const visible = new Set<number>();
  lines.forEach((line, i) => {
    if (line.op !== "equal") {
      for (let context = Math.max(0, i - contextLines); context <= Math.min(lines.length - 1, i + contextLines); context++) {
        visible.add(context);
      }
    }
  });
  const output: string[] = [];
  let previous = -2;
  for (let i = 0; i < lines.length; i++) {
    if (!visible.has(i)) continue;
    const line = lines[i];
    if (i !== previous + 1) {
      const oldLine = line.oldIndex >= 0 ? line.oldIndex + 1 : "-";
      const newLine = line.newIndex >= 0 ? line.newIndex + 1 : "-";
      output.push(`@@ old ${oldLine}, new ${newLine} @@`);
    }
    const literal = line.text.replace(botDiffEscape, char => {
      if (char === "\\") return "\\\\";
      return "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0");
    });
    output.push((line.op === "add" ? "+" : line.op === "remove" ? "-" : " ") + literal);
    previous = i;
  }
  const formatted = output.join("\n");
  return formatted && Buffer.byteLength(formatted, "utf8") <= BOT_DIFF_MAX_BYTES ? formatted : null;
}

export function formatBotChangeDiff(
  diff: Record<string, { before: unknown; after: unknown }>,
  target: { kind: string; operation: string; resourceId: string | null },
  contextLines = 1,
): string | null {
  const entries = Object.entries(diff).filter(([, { before, after }]) => JSON.stringify(before) !== JSON.stringify(after));
  const sections: string[] = [];
  for (const [field, { before, after }] of entries) {
    const format = (value: unknown) => typeof value === "string" ? value : JSON.stringify(value, null, 2);
    const section = formatBotPromptDiff(format(before), format(after), contextLines);
    if (!section) return null;
    sections.push(entries.length === 1 && field === "system_prompt" ? section : `${field}\n${section}`);
  }
  if (!sections.length) return null;
  const header = [target.operation, target.kind, target.resourceId].filter(Boolean).join(" ");
  const combined = [header, ...sections].join("\n\n");
  return Buffer.byteLength(combined, "utf8") <= BOT_DIFF_MAX_BYTES ? combined : null;
}
