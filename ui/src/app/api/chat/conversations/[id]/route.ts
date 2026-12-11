// GET /api/chat/conversations/[id] - Get conversation details
// PUT /api/chat/conversations/[id] - Update conversation
// DELETE /api/chat/conversations/[id] - Delete conversation

import {
ApiError,
requireConversationAccess,
successResponse,
validateConversationId,
withAuth,
withErrorHandler,
} from '@/lib/api-middleware';
import { getCollection,isMongoDBConfigured } from '@/lib/mongodb';
import { requireHelperBrowserActor } from '@/lib/platform-helper-history.server';
import { HELPER_TRASH_KIND, mutateHelperTrash } from '@/lib/platform-helper-lifecycle.server';
import { isImplicitConversationOwner, requireConversationResourcePermission } from '@/lib/rbac/conversation-implicit-authz';
import type { Conversation,UpdateConversationRequest } from '@/types/mongodb';
import { getAgentId } from '@/types/a2a';
import { NextRequest,NextResponse } from 'next/server';
import { deleteConversationsPermanently } from '../delete-permanently';

// GET /api/chat/conversations/[id]
export const GET = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => {
  // Check if MongoDB is configured
  if (!isMongoDBConfigured) {
    return NextResponse.json(
      {
        success: false,
        error: 'MongoDB not configured - use localStorage mode',
        code: 'MONGODB_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  return withAuth(request, async (req, user, session) => {
    const params = await context.params;
    const conversationId = params.id;

    if (!validateConversationId(conversationId)) {
      throw new ApiError('Invalid conversation ID format', 400);
    }

    const { conversation, access_level } = await requireConversationAccess(
      conversationId,
      user.email,
      getCollection,
      session
    );
    await requireConversationResourcePermission(session, user.email, conversation, 'read');

    return successResponse({ ...conversation, access_level });
  });
});

// PUT /api/chat/conversations/[id]
export const PUT = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => {
  // Check if MongoDB is configured
  if (!isMongoDBConfigured) {
    return NextResponse.json(
      {
        success: false,
        error: 'MongoDB not configured - use localStorage mode',
        code: 'MONGODB_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  return withAuth(request, async (req, user, session) => {
    const params = await context.params;
    const conversationId = params.id;
    const body: UpdateConversationRequest = await request.json();

    if (!validateConversationId(conversationId)) {
      throw new ApiError('Invalid conversation ID format', 400);
    }

    const conversations = await getCollection<Conversation>('conversations');
    const conversation = await conversations.findOne({ _id: conversationId });

    if (!conversation) {
      throw new ApiError('Conversation not found', 404);
    }

    await requireConversationResourcePermission(session, user.email, conversation, 'write');

    const automaticTitle = body.expected_title !== undefined;
    if (automaticTitle) {
      if (typeof body.expected_title !== "string" || typeof body.title !== "string" || !body.title.trim() ||
          body.tags !== undefined || body.is_archived !== undefined || body.is_pinned !== undefined || body.participants !== undefined) {
        throw new ApiError("A conditional update must contain only a title and its expected value", 400);
      }
      if (!isImplicitConversationOwner(session, user.email, conversation)) {
        throw new ApiError("Only the conversation owner can set an automatic title", 403);
      }
    }

    if (body.participants !== undefined) {
      if (!Array.isArray(body.participants) || body.participants.some(participant =>
        !participant || typeof participant.id !== 'string' || !['agent', 'user'].includes(participant.type))) {
        throw new ApiError('Invalid participants', 400);
      }
      // The agent identifies the conversation's runtime and shared history.
      // Changing it in place strands the existing checkpoints and subscribers.
      const agents = body.participants.filter(participant => participant.type === 'agent');
      if (agents.length > 1 || getAgentId(body) !== getAgentId(conversation)) {
        throw new ApiError('This conversation keeps its original agent. Start a new chat to use another agent.', 409);
      }
    }

    // Build update
    const update: Partial<Pick<Conversation, 'is_archived' | 'is_pinned' | 'participants' | 'tags' | 'title' | 'title_manually_set' | 'updated_at'>> & {
      updated_at: Date;
    } = {
      updated_at: new Date(),
    };

    if (body.title !== undefined) {
      update.title = body.title;
      if (!automaticTitle) update.title_manually_set = true;
    }
    if (body.tags !== undefined) update.tags = body.tags;
    if (body.is_archived !== undefined) update.is_archived = body.is_archived;
    if (body.is_pinned !== undefined) update.is_pinned = body.is_pinned;
    if (body.participants !== undefined) update.participants = body.participants;

    const result = await conversations.updateOne(
      automaticTitle
        ? { _id: conversationId, title: body.expected_title, title_manually_set: { $ne: true } }
        : { _id: conversationId },
      { $set: update }
    );
    if (automaticTitle && result.matchedCount === 0) {
      throw new ApiError("The conversation title has changed", 409);
    }

    const updated = await conversations.findOne({ _id: conversationId });

    return successResponse(updated);
  });
});

// DELETE /api/chat/conversations/[id]
// Soft-deletes the conversation (moves to archive).
// Pass ?permanent=true to hard-delete immediately.
export const DELETE = withErrorHandler(async (
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) => {
  // Check if MongoDB is configured
  if (!isMongoDBConfigured) {
    return NextResponse.json(
      {
        success: false,
        error: 'MongoDB not configured - use localStorage mode',
        code: 'MONGODB_NOT_CONFIGURED',
      },
      { status: 503 }
    );
  }

  return withAuth(request, async (req, user, session) => {
    const params = await context.params;
    const conversationId = params.id;
    const url = new URL(request.url);
    const permanent = url.searchParams.get('permanent') === 'true';
    const kind = url.searchParams.get('kind');
    if (kind === HELPER_TRASH_KIND) {
      const { subject } = requireHelperBrowserActor(req, user, session);
      return successResponse(await mutateHelperTrash(subject, conversationId, permanent ? 'purge' : 'archive'));
    }
    if (kind !== null) throw new ApiError('Invalid conversation kind', 400);

    if (!validateConversationId(conversationId)) {
      throw new ApiError('Invalid conversation ID format', 400);
    }

    const conversations = await getCollection<Conversation>('conversations');
    const conversation = await conversations.findOne({ _id: conversationId });

    if (!conversation) {
      throw new ApiError('Conversation not found', 404);
    }

    await requireConversationResourcePermission(session, user.email, conversation, 'delete');

    if (permanent) {
      await deleteConversationsPermanently([conversation]);
      return successResponse({ deleted: true, permanent: true });
    } else {
      // Soft delete: move to archive by setting deleted_at timestamp
      await conversations.updateOne(
        { _id: conversationId },
        { $set: { deleted_at: new Date(), is_archived: true, updated_at: new Date() } }
      );
      return successResponse({ deleted: true, permanent: false });
    }
  });
});
