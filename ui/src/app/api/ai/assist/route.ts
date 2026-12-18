/**
 * POST /api/ai/assist
 *
 * Generic AI Assist endpoint. Streams text via Server-Sent Events for any
 * registered task (description, SKILL.md, system prompt, code snippet, ...).
 *
 * Request body:
 *   {
 *     "task": "describe-skill" | "skill-md" | ...,
 *     "context": { instruction?, current_value?, name?, ... }
 *   }
 *
 * Response: text/event-stream
 *   data: { "type": "start", "task": "..." }
 *   data: { "type": "content", "text": "<chunk>" }
 *   ...
 *   data: { "type": "done" }
 *
 * On error:
 *   data: { "type": "error", "message": "..." }
 *
 * On rate-limit: HTTP 429 (no SSE body) with Retry-After header.
 */

import { authenticateRequest } from "@/lib/da-proxy";
import { consume } from "@/lib/server/ai-assist-rate-limit";
import { readPlatformLlm, resolveLlmModel } from "@/lib/server/platform-llm.server";
import {
getAiAssistTask,
type AiAssistContext,
} from "@/lib/server/ai-assist-tasks";
import { fetchAssistantSuggest } from "@/lib/server/assistant-suggest-da";
import { loadRubricGuidance } from "@/lib/server/ai-review/rubric-guidance";
import { NextRequest } from "next/server";

/**
 * Pull a stable per-user key from the base64-encoded X-User-Context header
 * that `authenticateRequest` builds. Using the header avoids a second JWT/JWKS
 * round-trip (which can time out if the SSO IdP is slow), and keeps the
 * rate-limit bucket consistent with the identity used downstream.
 */
function userKeyFromUserContext(header: string | undefined): string | undefined {
  if (!header) return undefined;
  try {
    const json = Buffer.from(header, "base64").toString("utf8");
    const ctx = JSON.parse(json) as { email?: string };
    return ctx.email || undefined;
  } catch {
    return undefined;
  }
}

export const dynamic = "force-dynamic";

interface AssistRequestBody {
  task?: string;
  context?: AiAssistContext;
}

function sseEvent(type: string, payload: Record<string, unknown> = {}): string {
  return `data: ${JSON.stringify({ type, ...payload })}\n\n`;
}

/** Hard upper bound on input size to avoid pathological prompts. */
const MAX_CONTEXT_BYTES = 64 * 1024;

export async function POST(request: NextRequest) {
  // ---- Parse + validate ---------------------------------------------------
  let body: AssistRequestBody;
  try {
    body = (await request.json()) as AssistRequestBody;
  } catch {
    return jsonError(400, "Invalid JSON body");
  }

  const taskId = (body.task ?? "").trim();
  if (!taskId) return jsonError(400, "`task` is required");

  const task = getAiAssistTask(taskId);
  if (!task) return jsonError(400, `Unknown task: ${taskId}`);

  const context: AiAssistContext = body.context ?? {};
  const approxSize = JSON.stringify(context).length;
  if (approxSize > MAX_CONTEXT_BYTES) {
    return jsonError(
      413,
      `Context too large (${approxSize} bytes; max ${MAX_CONTEXT_BYTES})`,
    );
  }

  // ---- Auth ---------------------------------------------------------------
  const auth = await authenticateRequest(request);
  if (auth instanceof Response) return auth; // 401

  // Resolve a stable per-user key for rate limiting from the X-User-Context
  // header `authenticateRequest` already built — avoids re-running JWKS
  // validation (which can take seconds and previously caused a request-time
  // timeout when the IdP was slow).
  const userKey = userKeyFromUserContext(auth.userContextHeader);

  // ---- Rate limit ---------------------------------------------------------
  const decision = consume(userKey, task.id);
  if (!decision.allowed) {
    return new Response(
      JSON.stringify({
        success: false,
        error: `Rate limit exceeded for task "${task.id}". Try again in ${decision.retryAfterSec}s.`,
      }),
      {
        status: 429,
        headers: {
          "Content-Type": "application/json",
          "Retry-After": String(decision.retryAfterSec),
          "X-RateLimit-Limit": String(decision.limit),
          "X-RateLimit-Remaining": "0",
        },
      },
    );
  }

  // ---- Build prompt + call backend ---------------------------------------
  const userMessage = task.buildUserMessage(context, auth.bearerToken);
  if (!userMessage) return jsonError(400, "Enter text to generate a suggestion.");
  const model = task.id === "conversation-title"
    ? await readPlatformLlm()
    : await resolveLlmModel(undefined, task.defaultModel(process.env));

  // When the task feeds a graded surface, append the live AI Review rubric to
  // the system prompt so generated content clears the grader on the first try.
  // A failed rubric load is non-fatal: fall back to the base system prompt.
  let systemPrompt = task.systemPrompt;
  if (task.reviewTarget) {
    try {
      const guidance = await loadRubricGuidance(task.reviewTarget);
      if (guidance) systemPrompt = `${systemPrompt}\n\n${guidance}`;
    } catch {
      // Rubric unavailable — generate against the base prompt unchanged.
    }
  }

  // Forward bearer + trace headers in addition to X-User-Context so the
  // dynamic-agents `JwtAuthMiddleware` accepts the call. Without this the
  // backend returns 401 ("Backend error: Unauthorized") even for signed-in
  // admins whenever SSO is enabled.
  const headers: Record<string, string> = {};
  if (auth.userContextHeader) {
    headers["X-User-Context"] = auth.userContextHeader;
  }
  if (auth.bearerToken) {
    headers["Authorization"] = `Bearer ${auth.bearerToken}`;
  }
  if (auth.traceparent) {
    headers.traceparent = auth.traceparent;
  }

  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (type: string, payload: Record<string, unknown> = {}) =>
        controller.enqueue(encoder.encode(sseEvent(type, payload)));

      try {
        if (!model) {
          send("done");
          return;
        }
        send("start", {
          task: task.id,
          model: model.id,
          rate_limit: {
            limit: decision.limit,
            remaining: decision.remaining,
            window_ms: decision.windowMs,
          },
        });

        const result = await fetchAssistantSuggest(headers, {
          system_prompt: systemPrompt,
          user_message: userMessage,
          model,
        }, task.timeoutMs);

        if (result.ok !== true) {
          send("error", { message: result.detail });
          return;
        }

        const content = task.postProcess
          ? task.postProcess(result.content, auth.bearerToken)
          : result.content;

        const CHUNK = 200;
        for (let i = 0; i < content.length; i += CHUNK) {
          send("content", { text: content.slice(i, i + CHUNK) });
        }
        send("done");
      } catch (err: unknown) {
        send("error", {
          message: err instanceof Error ? err.message : "Unknown error",
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      "X-RateLimit-Limit": String(decision.limit),
      "X-RateLimit-Remaining": String(decision.remaining),
    },
  });
}

function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ success: false, error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
