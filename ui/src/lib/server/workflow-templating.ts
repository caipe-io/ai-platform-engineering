/**
 * Substitute workflow context into step prompts.
 *
 * Template context includes previous step outputs, enabling chained prompts:
 *   "Based on: {{ steps[0].output }}, now write a summary"
 *   "Using {{ previous_output }}, generate the final report"
 */

// ═══════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════

export interface StepContext {
  /** Final text output from the step */
  output: string | null;
  /** Display text from workflow config */
  display_text: string;
  /** Agent ID that ran the step */
  agent_id: string;
  /** Step status */
  status: string;
  /** Step index (0-based) */
  index: number;
  /** Error message if step failed */
  error: string | null;
  /** Files written by write_file tool during this step */
  filesWritten?: string[];
}

export interface TemplateContext {
  /** All completed steps (for indexed access: steps[0].output) */
  steps: StepContext[];
  /** Output of the most recently completed step (convenience shorthand) */
  previous_output: string | null;
  /** User-provided context for the workflow run */
  user_context: string | null;
}

// ═══════════════════════════════════════════════════════════════
// Supported context references
// ═══════════════════════════════════════════════════════════════

const STEP_FIELDS: ReadonlySet<string> = new Set<keyof StepContext>([
  "output",
  "display_text",
  "agent_id",
  "status",
  "index",
  "error",
  "filesWritten",
]);

function isStepField(field: string): field is keyof StepContext {
  return STEP_FIELDS.has(field);
}

function readContextValue(expression: string, context: TemplateContext): unknown {
  switch (expression) {
    case "previous_output":
      return context.previous_output;
    case "user_context":
      return context.user_context;
  }

  const reference = /^steps\s*\[\s*(\d+)\s*\]\s*\.\s*(\w+)$/.exec(expression);
  if (!reference || !isStepField(reference[2])) {
    throw new Error("Unsupported workflow prompt reference");
  }
  const index = Number(reference[1]);
  if (!Number.isSafeInteger(index)) {
    throw new Error("Invalid workflow step index");
  }
  return context.steps[index]?.[reference[2]];
}

function formatContextValue(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === "string").join(",");
  }
  return "";
}

// ═══════════════════════════════════════════════════════════════
// Public API
// ═══════════════════════════════════════════════════════════════

/**
 * Render a prompt template with the given context.
 *
 * @param template - Prompt with optional context references
 * @param context - Template context (steps, previous_output, user_context)
 * @returns Rendered prompt string
 * @throws If the prompt contains unsupported template syntax
 */
export function renderPrompt(template: string, context: TemplateContext): string {
  const openToken = /\{[{%#]/g;
  const chunks: string[] = [];
  let offset = 0;
  for (let token = openToken.exec(template); token; token = openToken.exec(template)) {
    if (token[0] === "{%") {
      throw new Error("Workflow prompts only support context references and comments");
    }
    const isComment = token[0] === "{#";
    const start = openToken.lastIndex;
    const end = template.indexOf(isComment ? "#}" : "}}", start);
    if (end === -1) {
      throw new Error("Unclosed workflow prompt reference or comment");
    }
    chunks.push(template.slice(offset, token.index));
    if (!isComment) {
      const expression = template.slice(start, end).trim();
      chunks.push(formatContextValue(readContextValue(expression, context)));
    }
    offset = end + 2;
    openToken.lastIndex = offset;
  }
  chunks.push(template.slice(offset));
  return chunks.join("");
}

/**
 * Build template context from completed step data.
 *
 * @param completedSteps - Array of step results (in order)
 * @param userContext - User-provided context for the run
 */
export function buildTemplateContext(
  completedSteps: StepContext[],
  userContext?: string | null,
): TemplateContext {
  const lastStep = completedSteps[completedSteps.length - 1];
  return {
    steps: completedSteps,
    previous_output: lastStep?.output ?? null,
    user_context: userContext ?? null,
  };
}
