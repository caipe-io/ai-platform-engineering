// GET /api/chat/conversations/trash - List soft-deleted conversations (archive)
// Also auto-purges conversations deleted more than 7 days ago

import {
ApiError,
getPaginationParams,
paginatedResponse,
withAuth,
withErrorHandler,
} from '@/lib/api-middleware';
import { chatTrashPurgeCutoff } from '@/lib/chat-trash-retention';
import { getCollection,isMongoDBConfigured } from '@/lib/mongodb';
import { listHelperTrash, requireHelperBrowserActor } from '@/lib/platform-helper-history.server';
import {
  conversationVisibilityCandidateQuery,
  filterConversationsByImplicitOrExplicitPermission,
  getDirectSharingAccessConversationIds,
} from '@/lib/rbac/conversation-implicit-authz';
import type { Conversation } from '@/types/mongodb';
import type { Document } from 'mongodb';
import { NextRequest,NextResponse } from 'next/server';
import { deleteConversationsPermanently } from '../delete-permanently';

// GET /api/chat/conversations/trash
export const GET = withErrorHandler(async (request: NextRequest) => {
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
    const { page, pageSize, skip } = getPaginationParams(request);
    const conversations = await getCollection<Conversation>('conversations');
    const directShareConversationIds = await getDirectSharingAccessConversationIds(user.email, getCollection);

    // Auto-purge: permanently delete conversations that have been in the
    // archive for more than 7 days. This runs on every trash listing
    // request as a lightweight cleanup mechanism.
    // Match the UI's retention duration regardless of server timezone or DST.
    const purgeThreshold = chatTrashPurgeCutoff();

    const expired = await conversations.find({
      owner_id: user.email,
      deleted_at: { $exists: true, $ne: null, $lte: purgeThreshold },
    }).toArray();

    if (expired.length > 0) {
      try {
        await deleteConversationsPermanently(expired);
        console.log(`[Trash] Auto-purged ${expired.length} expired conversations for ${user.email}`);
      } catch (error) {
        // Cleanup retains owning records for retry; a failed purge must not
        // prevent users from listing or restoring their remaining trash.
        console.error('[Trash] Automatic conversation purge failed; will retry on a later listing', error);
      }
    }

    // Query for soft-deleted conversation candidates, then filter by ReBAC.
    const query: Document = {
      $and: [
        { source: { $ne: 'slack' } },
        { deleted_at: { $exists: true, $ne: null } },
        conversationVisibilityCandidateQuery(user.email, directShareConversationIds),
      ],
    };

    let helperSubject: string | undefined;
    if (session.authMethod === 'session' && session.sub) {
      try {
        helperSubject = requireHelperBrowserActor(req, user, session).subject;
      } catch (error) {
        if (!(error instanceof ApiError && [401, 403].includes(error.statusCode))) throw error;
      }
    }
    const helper = helperSubject ? await listHelperTrash(helperSubject, purgeThreshold, skip + pageSize) : undefined;
    const total = await conversations.countDocuments(query);

    const items = await conversations
      .find(query)
      .sort({ deleted_at: -1, _id: -1 })
      .skip(helper?.total ? 0 : skip)
      .limit(helper?.total ? skip + pageSize : pageSize)
      .toArray();

    const regular = items.map((item) => ({ item, helper: false as const }));
    const selected = helper?.total
      ? [...regular, ...helper.items.map((item) => ({ item, helper: true as const }))].sort((left, right) => {
        const byDate = new Date(right.item.deleted_at ?? 0).getTime() - new Date(left.item.deleted_at ?? 0).getTime();
        if (byDate) return byDate;
        if (left.item._id === right.item._id) return Number(left.helper) - Number(right.helper);
        return left.item._id < right.item._id ? 1 : -1;
      }).slice(skip, skip + pageSize)
      : regular;

    const visibleItems = await filterConversationsByImplicitOrExplicitPermission(
      session,
      user.email,
      selected.flatMap((row) => row.helper === false ? [row.item] : []),
      'discover',
      directShareConversationIds,
    );

    const visibleIds = new Set(visibleItems.map((item) => item._id));
    const result = selected.filter((row) => row.helper || visibleIds.has(row.item._id)).map((row) => row.item);
    const response = paginatedResponse(
      result,
      result.length < selected.length ? result.length : total + (helper?.total ?? 0),
      page,
      pageSize
    );
    if (helperSubject) response.headers.set('Cache-Control', 'private, no-store');
    return response;
  });
});
