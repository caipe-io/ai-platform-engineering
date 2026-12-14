/**
 * Server-side API route for submitting user feedback.
 *
 * Single entry-point for ALL feedback (web UI + Slack). Every submission:
 *   1. Writes to the unified `feedback` MongoDB collection (always)
 *   2. Sends scores to Langfuse (when configured)
 *
 * @see https://langfuse.com/docs/observability/features/user-feedback
 */

import { ApiError, requireRbacPermission } from "@/lib/api-middleware";
import { DEV_AUTH_SUBJECT } from "@/lib/auth/dev-auth-provider";
import { getCollection,isMongoDBConfigured } from "@/lib/mongodb";
import { queueSlackSuggestion, resolveSlackCorrection } from "@/lib/slack-feedback-suggestions.server";
import { Langfuse } from "langfuse";
import { NextRequest,NextResponse } from "next/server";

import { authenticateChatStreamRequest } from "../v1/chat/_stream-auth";

// Langfuse configuration from environment variables (server-side only)
const LANGFUSE_SECRET_KEY = process.env.LANGFUSE_SECRET_KEY;
const LANGFUSE_PUBLIC_KEY = process.env.LANGFUSE_PUBLIC_KEY;
const LANGFUSE_HOST = process.env.LANGFUSE_HOST;

// Check if Langfuse is configured
const isLangfuseConfigured = (): boolean => {
  return !!(LANGFUSE_SECRET_KEY && LANGFUSE_PUBLIC_KEY && LANGFUSE_HOST);
};

// Singleton Langfuse client instance
let langfuseClient: Langfuse | null = null;

const getLangfuseClient = (): Langfuse | null => {
  if (!isLangfuseConfigured()) {
    return null;
  }

  if (!langfuseClient) {
    langfuseClient = new Langfuse({
      secretKey: LANGFUSE_SECRET_KEY!,
      publicKey: LANGFUSE_PUBLIC_KEY!,
      baseUrl: LANGFUSE_HOST!,
    });
  }

  return langfuseClient;
};

// Valid feedback values (superset of web + Slack)
const VALID_FEEDBACK_VALUES = [
  "thumbs_up", "thumbs_down",
  "wrong_answer", "needs_detail", "too_verbose", "retry", "other", "thread_correction",
];

// Request body interface
interface FeedbackRequest {
  traceId?: string;
  messageId?: string;
  feedbackType: "like" | "dislike";
  /** Granular feedback value. Defaults to thumbs_up/thumbs_down from feedbackType. */
  value?: string;
  reason?: string;
  additionalFeedback?: string;
  conversationId?: string;
  /** Source client: "web" (default) or "slack" */
  source?: "web" | "slack";
  // Slack-specific context (optional)
  workspaceId?: string;
  agentId?: string;
  channelId?: string;
  channelName?: string;
  threadTs?: string;
  slackPermalink?: string;
  userId?: string;
  /** Caller-provided email (e.g. resolved from Slack user profile) */
  userEmail?: string;
}

// Response interface
interface FeedbackResponse {
  success: boolean;
  message: string;
  langfuseEnabled?: boolean;
  suggestionQueued?: boolean;
}

async function authenticateFeedbackRequest(request: NextRequest) {
  const auth = await authenticateChatStreamRequest(request);
  if (auth instanceof NextResponse) return auth;

  const session = auth.authenticatedUser?.session;
  if (!session || !auth.subject || auth.subject === DEV_AUTH_SUBJECT) {
    return NextResponse.json({ success: false, message: "Sign in to submit feedback" }, { status: 401 });
  }

  const slackClientId = process.env.KEYCLOAK_BOT_CLIENT_ID?.trim() || "caipe-slack-bot";
  const slack = session.authMethod === "bearer" &&
    session.isServiceAccount === true && session.serviceAccountClientId === slackClientId;
  if (auth.isServiceAccount && !slack) {
    return NextResponse.json({ success: false, message: "This service cannot submit feedback" }, { status: 403 });
  }
  return { auth, session, slack };
}

function allowsLegacySlackRequest(request: NextRequest, rejection: NextResponse): boolean {
  const requireAuth = process.env.FEEDBACK_REQUIRE_SLACK_AUTH;
  return (requireAuth === undefined || requireAuth === "false")
    && rejection.status === 401
    && !request.headers.has("authorization")
    && !request.headers.has("cookie")
    && !request.headers.has("origin")
    && !request.headers.has("sec-fetch-site");
}

/**
 * POST /api/feedback
 * Submit user feedback for a message — writes to MongoDB + Langfuse
 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const authentication = await authenticateFeedbackRequest(request);
    if (authentication instanceof NextResponse && !allowsLegacySlackRequest(request, authentication)) {
      return authentication;
    }
    const caller = authentication instanceof NextResponse ? null : authentication;
    if (caller && !caller.slack) await requireRbacPermission(caller.session, "feedback", "submit");

    const body: FeedbackRequest = await request.json();
    if (authentication instanceof NextResponse && body?.source !== "slack") return authentication;
    const slack = caller?.slack ?? true;
    const source = slack ? "slack" : "web";
    if ((body.source ?? "web") !== source) {
      return NextResponse.json({ success: false, message: "Feedback source is not allowed for this caller" }, { status: 403 });
    }
    // Browser attribution always comes from the authenticated user.
    const userEmail = (slack ? body.userEmail : caller?.auth.email) || null;

    // Validate required fields
    if (!body.conversationId && !body.traceId && !body.messageId) {
      return NextResponse.json(
        { success: false, message: "conversationId, traceId, or messageId is required" },
        { status: 400 }
      );
    }

    if (!body.feedbackType || !["like", "dislike"].includes(body.feedbackType)) {
      return NextResponse.json(
        { success: false, message: "feedbackType must be 'like' or 'dislike'" },
        { status: 400 }
      );
    }

    const rating = body.feedbackType === "like" ? "positive" : "negative";
    // Granular value: use explicit value if valid, else derive from feedbackType
    const scoreValue =
      body.value && VALID_FEEDBACK_VALUES.includes(body.value)
        ? body.value
        : body.feedbackType === "like" ? "thumbs_up" : "thumbs_down";

    // Combine reason + additional feedback into a single comment
    const commentParts: string[] = [];
    if (body.reason) commentParts.push(body.reason);
    if (body.additionalFeedback) commentParts.push(body.additionalFeedback);
    const comment = commentParts.length > 0 ? commentParts.join(": ") : null;

    let correction = null;
    let suggestionQueued = false;
    let feedbackSaved = false;
    if (caller?.slack && isMongoDBConfigured && body.workspaceId && body.agentId) {
      try {
        correction = await resolveSlackCorrection(body);
        if (correction) body.conversationId = correction.conversationId;
      } catch {
        console.warn("[Feedback API] Could not verify the Slack suggestion route");
      }
    }

    // A conversation is a Langfuse session: the agent runtime uses the
    // conversation ID as the session ID, while trace IDs are generated by the
    // tracer. Score the session when it is known, otherwise the given trace.
    const langfuseTraceId = body.traceId || body.messageId;
    const langfuseScoreTarget: { sessionId: string } | { traceId: string } | null =
      body.conversationId
        ? { sessionId: body.conversationId }
        : langfuseTraceId
          ? { traceId: langfuseTraceId }
          : null;

    console.log("[Feedback API] Received feedback:", {
      langfuseScoreTarget,
      messageId: body.messageId,
      feedbackType: body.feedbackType,
      value: scoreValue,
      source,
      hasComment: Boolean(comment),
      conversationId: body.conversationId,
      timestamp: new Date().toISOString(),
    });

    // ── 1. Write to MongoDB feedback collection ─────────────────────
    if (isMongoDBConfigured) {
      try {
        const feedbackColl = await getCollection("feedback");
        const now = new Date();

        // For Slack: upsert on (messageId, userId, source) so refinement
        // actions update the initial thumbs_down rather than duplicating,
        // while still allowing different users (or the same user on different
        // bot replies in the same thread) to each have their own feedback doc.
        if (source === "slack" && body.threadTs && body.userId) {
          await feedbackColl.updateOne(
            {
              message_id: body.messageId || body.threadTs,
              user_id: body.userId,
              source: "slack",
            },
            {
              $set: {
                trace_id: body.traceId || null,
                rating,
                value: scoreValue,
                comment,
                user_email: userEmail,
                conversation_id: body.conversationId || `slack-${body.threadTs}`,
                channel_id: body.channelId || null,
                channel_name: body.channelName || null,
                thread_ts: body.threadTs,
                slack_permalink: body.slackPermalink || null,
                updated_at: now,
              },
              $setOnInsert: {
                created_at: now,
              },
            },
            { upsert: true },
          );
        } else {
          await feedbackColl.insertOne({
            trace_id: body.traceId || null,
            source,
            rating,
            value: scoreValue,
            comment,
            user_email: userEmail,
            user_id: slack ? body.userId || null : caller?.auth.subject,
            message_id: body.messageId || null,
            conversation_id: body.conversationId || null,
            channel_id: null,
            channel_name: null,
            thread_ts: null,
            slack_permalink: null,
            created_at: now,
          });
        }
        feedbackSaved = true;
      } catch (err) {
        console.warn("[Feedback API] Failed to write to MongoDB feedback collection:", err);
      }
    }

    if (feedbackSaved && correction && caller?.slack) {
      try {
        suggestionQueued = await queueSlackSuggestion(correction, caller.auth);
      } catch {
        console.warn("[Feedback API] Could not queue a suggestion for saved feedback");
      }
    }

    // ── 2. Send to Langfuse ─────────────────────────────────────────
    const langfuse = getLangfuseClient();
    let langfuseEnabled = false;

    if (langfuse && langfuseScoreTarget) {
      const metadata: Record<string, string> = {
        source,
      };
      if (userEmail) metadata.user_email = userEmail;
      if (body.messageId) metadata.message_id = body.messageId;
      if (body.conversationId) metadata.session_id = body.conversationId;

      // Score 1: Source-specific score ("all web" or channel-specific for Slack)
      const sourceScopeName = source === "slack"
        ? (body.channelName || "all slack channels")
        : "all web";
      langfuse.score({
        ...langfuseScoreTarget,
        name: sourceScopeName,
        value: scoreValue,
        dataType: "CATEGORICAL",
        comment: comment || undefined,
        metadata,
      });

      // Score 2 (Slack only): Aggregated score for all Slack channels
      if (source === "slack" && sourceScopeName !== "all slack channels") {
        langfuse.score({
          ...langfuseScoreTarget,
          name: "all slack channels",
          value: scoreValue,
          dataType: "CATEGORICAL",
          comment: comment || undefined,
          metadata,
        });
      }

      // Score 3: Aggregated score across all clients (Slack + Web)
      langfuse.score({
        ...langfuseScoreTarget,
        name: "all",
        value: scoreValue,
        dataType: "CATEGORICAL",
        comment: comment || undefined,
        metadata,
      });

      try {
        await langfuse.flushAsync();
        langfuseEnabled = true;
        console.log("[Feedback API] Feedback sent to Langfuse:", {
          ...langfuseScoreTarget,
          scoreValue,
          hasComment: Boolean(comment),
        });
      } catch (flushErr) {
        console.error("[Feedback API] Langfuse flush failed:", flushErr);
        // langfuseEnabled stays false — caller sees the failure
      }
    }

    if (caller?.slack && body.workspaceId && !feedbackSaved && !langfuseEnabled) {
      return NextResponse.json({ success: false, message: "Could not save feedback" }, { status: 503 });
    }
    return NextResponse.json<FeedbackResponse>({
      success: true,
      ...(caller?.slack && body.workspaceId && { suggestionQueued }),
      message: "Feedback submitted successfully",
      langfuseEnabled,
    });
  } catch (error) {
    if (error instanceof ApiError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.statusCode });
    }
    console.error("[Feedback API] Error processing feedback:", error);

    return NextResponse.json(
      {
        success: false,
        message: error instanceof Error ? error.message : "Failed to submit feedback",
      },
      { status: 500 }
    );
  }
}

/**
 * GET /api/feedback
 * Check if Langfuse feedback is enabled
 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  const caller = await authenticateFeedbackRequest(request);
  if (caller instanceof NextResponse) return caller;

  return NextResponse.json({
    enabled: isLangfuseConfigured(),
    host: LANGFUSE_HOST ? new URL(LANGFUSE_HOST).hostname : null,
  }, { headers: { "Cache-Control": "private, no-store" } });
}
