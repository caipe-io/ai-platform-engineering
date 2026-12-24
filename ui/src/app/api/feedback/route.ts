/**
 * Server-side API route for submitting user feedback.
 *
 * Feedback from browser chat, Slack, and Webex.
 *   1. Writes to the unified `feedback` MongoDB collection (always)
 *   2. Sends scores to Langfuse (when configured)
 *
 * @see https://langfuse.com/docs/observability/features/user-feedback
 */

import { ApiError, requireRbacPermission } from "@/lib/api-middleware";
import { DEV_AUTH_SUBJECT } from "@/lib/auth/dev-auth-provider";
import { opaqueSecretDigest } from "@/lib/auth/opaque-secret";
import { getCollection, isMongoDBConfigured } from "@/lib/mongodb";
import { queueFeedbackSuggestion, resolveSlackFeedback, resolveWebCorrection, resolveWebexFeedback } from "@/lib/feedback-suggestions.server";
import { redactPlatformText } from "@/lib/platform-resource-state.server";
import { DISLIKE_REASONS } from "@/types/agent-suggestion";
import { isSlackConnector } from "@/lib/slack-connector.server";
import { Langfuse } from "langfuse";
import { ObjectId } from "mongodb";
import { NextRequest, NextResponse } from "next/server";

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

// The bot and browser clients share the rating vocabulary.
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
  category?: string;
  additionalFeedback?: string;
  conversationId?: string;
  /** Private review text stays separate from general rating comments. */
  correctionText?: string;
  source?: "web" | "slack" | "webex";
  botId?: string;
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
  feedbackSaved?: boolean;
  suggestionQueued?: boolean;
  suggestionRetryable?: boolean;
}

async function authenticateFeedbackRequest(request: NextRequest) {
  const auth = await authenticateChatStreamRequest(request);
  if (auth instanceof NextResponse) return auth;

  const session = auth.authenticatedUser?.session;
  if (!session || !auth.subject || auth.subject === DEV_AUTH_SUBJECT) {
    return NextResponse.json({ success: false, message: "Sign in to submit feedback" }, { status: 401 });
  }

  const slack = isSlackConnector(session);
  if (auth.isServiceAccount && !slack) {
    return NextResponse.json({ success: false, message: "This service cannot submit feedback" }, { status: 403 });
  }
  const webex = session.authMethod === "bearer" && !session.isServiceAccount && session.isAuthorized === true &&
    session.authorizedParty === (process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID?.trim() || "caipe-webex-bot");
  return { auth, session, slack, webex };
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

// Older browser clients also copy the correction into additionalFeedback.
// Keep free text out of ratings even when no suggestion can be queued.
function ratingComment(body: FeedbackRequest, source: FeedbackRequest["source"]): string | null {
  if (source === "web" && body.correctionText) {
    return body.reason && DISLIKE_REASONS.includes(body.reason) ? body.reason : null;
  }
  if (source === "webex" || (source === "slack" && (body.workspaceId || body.value === "thread_correction"))) {
    return null;
  }
  const text = [body.reason, body.additionalFeedback].filter(Boolean).join(": ");
  return text ? redactPlatformText(text) : null;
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

    // Keep the original byte stream for the signed Webex context verifier.
    const body: FeedbackRequest = await (caller?.webex ? request.clone() : request).json().catch(() => null);
    // Clients send a flat record of strings and nullable optional fields.
    // MongoDB selectors must never contain user-supplied objects or arrays.
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        Object.values(body).some(value => value !== null && typeof value !== "string")) {
      return NextResponse.json({ success: false, message: "Invalid feedback fields" }, { status: 400 });
    }
    if (authentication instanceof NextResponse && body?.source !== "slack") return authentication;
    const slack = caller?.slack ?? true;
    const source = slack ? "slack" : caller?.webex ? "webex" : "web";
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

    const comment = ratingComment(body, source);
    const webCorrectionText = isMongoDBConfigured && source === "web" && body.feedbackType === "dislike" &&
      body.conversationId && body.messageId && typeof body.correctionText === "string"
      ? body.correctionText.trim()
      : "";

    let correction = null;
    let suggestionQueued = false;
    let suggestionRetryable = false;
    let feedbackSaved = false;
    let feedbackAlreadySaved = false;
    let webexDirect: boolean | undefined;
    let voteId: string | undefined;
    if (caller?.webex) {
      if (!isMongoDBConfigured) throw new ApiError("Webex feedback requires stored conversations", 503);
      const verified = await resolveWebexFeedback(request, body, caller.auth);
      body.conversationId = verified.conversationId;
      body.userId = caller.auth.subject;
      webexDirect = verified.direct;
      if (verified.answerId) {
        body.messageId = verified.answerId;
        voteId = opaqueSecretDigest(JSON.stringify(["webex", body.conversationId, body.messageId, body.userId]));
      }
      correction = verified.suggestion;
    } else if (caller && !caller.slack && isMongoDBConfigured && body.correctionText) {
      correction = await resolveWebCorrection(body, caller.auth);
    } else if (caller?.slack && isMongoDBConfigured && body.workspaceId && body.agentId) {
      try {
        const verified = await resolveSlackFeedback(body);
        if (verified) body.conversationId = verified.conversationId;
        correction = verified?.suggestion ?? null;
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
        if (source !== "web" && body.threadTs && body.userId) {
          await feedbackColl.updateOne(
            {
              ...(voteId && { _id: new ObjectId(voteId.slice(0, 24)) }),
              message_id: body.messageId || body.threadTs,
              user_id: body.userId,
              source,
              // Legacy callers can choose both IDs. Keep their upserts separate
              // from authenticated ratings and all unmarked historical rows.
              ...(slack && { legacy_slack: caller ? { $ne: true } : true }),
              ...(source === "webex" && { conversation_id: body.conversationId }),
            },
            {
              $set: {
                trace_id: body.traceId || null,
                rating,
                value: scoreValue,
                comment,
                user_email: userEmail,
                ...(body.conversationId && { conversation_id: body.conversationId }),
                channel_id: body.channelId || null,
                ...(source === "webex" && { webex_is_direct: webexDirect }),
                ...(voteId && { category: body.category ?? null }),
                channel_name: slack ? body.channelName || null : null,
                thread_ts: body.threadTs,
                slack_permalink: caller?.slack ? body.slackPermalink || null : null,
                updated_at: now,
              },
              $setOnInsert: {
                ...(!body.conversationId && { conversation_id: `slack-${body.threadTs}` }),
                created_at: now,
              },
            },
            { upsert: true },
          );
        } else {
          const feedback = {
            trace_id: body.traceId || null,
            source,
            ...(slack && !caller && { legacy_slack: true }),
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
          };
          if (webCorrectionText) {
            // Identical retries share a rating, including concurrent attempts after a queue failure.
            const digest = opaqueSecretDigest(JSON.stringify([
              source, caller?.auth.subject, body.conversationId, body.messageId, scoreValue, comment, webCorrectionText,
            ]));
            const result = await feedbackColl.updateOne(
              { _id: new ObjectId(digest.slice(0, 24)) },
              { $setOnInsert: feedback },
              { upsert: true },
            );
            feedbackAlreadySaved = result.upsertedCount === 0;
          } else {
            await feedbackColl.insertOne(feedback);
          }
        }
        feedbackSaved = true;
      } catch (err) {
        console.warn("[Feedback API] Failed to write to MongoDB feedback collection", err instanceof Error ? err.name : "unknown");
      }
    }

    if (feedbackSaved && correction && caller) {
      try {
        suggestionQueued = await queueFeedbackSuggestion(correction, caller.auth);
      } catch {
        suggestionRetryable = true;
        console.warn("[Feedback API] Could not queue a suggestion for saved feedback");
      }
    }

    // ── 2. Send to Langfuse ─────────────────────────────────────────
    // A scoped Slack thumb can be scored on its own. A written correction
    // needs a durable feedback record before we acknowledge or score it.
    const reviewContext = Boolean(caller && (caller.webex || (caller.slack ? body.workspaceId : body.correctionText)));
    const needsStorage = reviewContext && (!caller?.slack || Boolean(body.reason?.trim()));
    const langfuse = getLangfuseClient();
    let langfuseEnabled = false;

    if (langfuse && langfuseScoreTarget && !feedbackAlreadySaved && (!needsStorage || feedbackSaved)) {
      const metadata: Record<string, string> = {
        source,
      };
      if (userEmail) metadata.user_email = userEmail;
      if (body.messageId) metadata.message_id = body.messageId;
      if (body.conversationId) metadata.session_id = body.conversationId;

      // Web and Webex each have a separate aggregate. Slack can also score a channel.
      const sourceScopeName = source === "slack"
        ? (body.channelName || "all slack channels")
        : source === "webex" ? "all webex" : "all web";
      langfuse.score({
        ...langfuseScoreTarget,
        ...(voteId && { id: `webex-${voteId}` }),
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

      // Aggregate across all clients.
      langfuse.score({
        ...langfuseScoreTarget,
        ...(voteId && { id: `all-${voteId}` }),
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
        console.error("[Feedback API] Langfuse flush failed", flushErr instanceof Error ? flushErr.name : "unknown");
        // langfuseEnabled stays false — caller sees the failure
      }
    }

    if (reviewContext && !feedbackSaved && !langfuseEnabled) {
      return NextResponse.json({ success: false, message: "Could not save feedback" }, { status: 503 });
    }
    return NextResponse.json<FeedbackResponse>({
      success: true,
      ...(reviewContext && { suggestionQueued }),
      ...(source === "web" && reviewContext && !suggestionQueued && { suggestionRetryable }),
      message: "Feedback submitted successfully",
      langfuseEnabled,
      ...(voteId && { feedbackSaved }),
    });
  } catch (error) {
    if (error instanceof ApiError) {
      return NextResponse.json({ success: false, message: error.message }, { status: error.statusCode });
    }
    console.error("[Feedback API] Error processing feedback:", error instanceof Error ? error.name : "unknown");

    return NextResponse.json(
      {
        success: false,
        message: "Failed to submit feedback",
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
