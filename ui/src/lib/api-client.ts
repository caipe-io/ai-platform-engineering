// Client-side API SDK for calling MongoDB backend APIs

import type {
AddMessageRequest,
ApiResponse,
ClientType,
Conversation,
ConversationBookmark,
CreateBookmarkRequest,
CreateConversationRequest,
CreateConversationResponse,
Message,
PaginatedResponse,
ShareConversationRequest,
Turn,
UpdateConversationRequest,
UpdateMessageRequest,
UpdateSettingsRequest,
UpdateUserRequest,
UpsertTurnRequest,
User,
UserPublicInfo,
UserSettings,
UserStats,
} from '@/types/mongodb';
import type { AuthFailureAction,AuthFailureReason } from "./auth-error";
import { debugLog } from "./debug-log";

export type ConversationListFilter = 'web' | 'all' | 'autonomous' | 'scheduled' | 'api';
export type TrashedConversation = Pick<Conversation, '_id' | 'title' | 'deleted_at'> & {
  kind?: 'platform-helper';
};

/**
 * Thrown by {@link APIClient.request} for any non-OK response. Carries the
 * HTTP status plus the Web UI backend's structured auth-error fields (`code`, `reason`,
 * `action`) when present, so callers (chat panel, dynamic-agent editor, etc.)
 * can distinguish auth failures from backend errors and render an
 * appropriate toast (see `lib/auth-error.ts`).
 */
export class APIClientError extends Error {
  constructor(
    message: string,
    public status: number,
    public code?: string,
    public reason?: AuthFailureReason,
    public action?: AuthFailureAction,
  ) {
    super(message);
    this.name = "APIClientError";
  }
}

class APIClient {
  private baseURL: string;

  constructor(baseURL: string = '') {
    this.baseURL = baseURL;
  }

  private async request<T>(
    endpoint: string,
    options?: RequestInit
  ): Promise<T> {
    const url = `${this.baseURL}${endpoint}`;
    debugLog(`[APIClient] Making request to: ${url}`);
    
    const response = await fetch(url, {
      ...options,
      headers: {
        'Content-Type': 'application/json',
        'X-Client-Source': 'caipe-ui',
        ...options?.headers,
      },
    });

    debugLog(`[APIClient] Response status: ${response.status} ${response.statusText}`);

    if (!response.ok) {
      const errorText = await response.text();
      
      // Don't log certain expected errors as console errors
      if (response.status === 401) {
        // 401: Authentication required - expected when auth is not configured
        debugLog(`[APIClient] Authentication required for ${endpoint} - user not logged in`);
      } else if (response.status === 404) {
        // 404: Resource not found - this is expected in many cases:
        // - New conversations not yet saved to MongoDB
        // - Deleted conversations
        // - Conversations being navigated away from
        debugLog(`[APIClient] Resource not found: ${endpoint}`);
      } else {
        // Log other errors
        console.error(`[APIClient] Error response:`, {
          status: response.status,
          statusText: response.statusText,
        });
      }
      
      // Parse structured Web UI backend error body. Preserves {code, reason, action}
      // for callers (auth-error.ts consumers) so they can branch on stable
      // machine-readable codes instead of substring-matching English.
      let parsed: {
        error?: string;
        code?: string;
        reason?: AuthFailureReason;
        action?: AuthFailureAction;
      } = {};
      try {
        parsed = JSON.parse(errorText) as typeof parsed;
      } catch {
        parsed = { error: `HTTP ${response.status}` };
      }
      throw new APIClientError(
        parsed.error || `HTTP ${response.status}`,
        response.status,
        parsed.code,
        parsed.reason,
        parsed.action,
      );
    }

    const responseText = await response.text();
    let result: ApiResponse<T>;
    try {
      result = JSON.parse(responseText);
    } catch {
      console.error(`[APIClient] Failed to parse JSON response`);
      throw new Error('Invalid JSON response from server');
    }

    if (!result.success) {
      throw new Error(result.error || 'Request failed');
    }

    if (result.data === undefined || result.data === null) {
      console.error('[APIClient] Result data is undefined/null');
      throw new Error(result.error || 'Response data is undefined');
    }

    return result.data as T;
  }

  // ========================================================================
  // Conversations
  // ========================================================================

  async getConversations(params?: {
    page?: number;
    page_size?: number;
    archived?: boolean;
    pinned?: boolean;
    non_empty?: boolean;
    /** Filter the unified chat history by its originating surface. */
    source?: ConversationListFilter;
    /** Pass null to include every non-Slack/Webex client type. */
    client_type?: ClientType | null;
  }): Promise<PaginatedResponse<Conversation>> {
    const searchParams = new URLSearchParams();
    if (params?.page) searchParams.set('page', params.page.toString());
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());
    if (params?.archived !== undefined) searchParams.set('archived', params.archived.toString());
    if (params?.pinned !== undefined) searchParams.set('pinned', params.pinned.toString());
    if (params?.non_empty) searchParams.set('non_empty', 'true');
    if (params?.source) searchParams.set('source', params.source);
    // Default to webui conversations. Null intentionally omits the client filter
    // for the unified All view; the server still excludes Slack and Webex there.
    if (params?.client_type !== null) {
      searchParams.set('client_type', params?.client_type ?? 'webui');
    }

    return this.request(`/api/chat/conversations?${searchParams}`);
  }

  async createConversation(
    data: CreateConversationRequest
  ): Promise<CreateConversationResponse> {
    return this.request('/api/chat/conversations', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async getConversation(id: string): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}`);
  }

  async updateConversation(
    id: string,
    data: UpdateConversationRequest
  ): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async patchConversationMetadata(
    id: string,
    metadata: Record<string, unknown>,
  ): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}/metadata`, {
      method: 'PATCH',
      body: JSON.stringify({ metadata }),
    });
  }

  async deleteConversation(id: string, kind?: TrashedConversation['kind']): Promise<{ deleted: boolean; permanent: boolean }> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}${kind ? `?kind=${kind}` : ''}`, {
      method: 'DELETE',
    });
  }

  async permanentDeleteConversation(id: string, kind?: TrashedConversation['kind']): Promise<{ deleted: boolean; permanent: boolean }> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}?permanent=true${kind ? `&kind=${kind}` : ''}`, {
      method: 'DELETE',
    });
  }

  async restoreConversation(id: string): Promise<Conversation>;
  async restoreConversation(id: string, kind: TrashedConversation['kind']): Promise<Conversation | TrashedConversation>;
  async restoreConversation(id: string, kind?: TrashedConversation['kind']): Promise<Conversation | TrashedConversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}/restore${kind ? `?kind=${kind}` : ''}`, {
      method: 'POST',
    });
  }

  async getTrash(params?: { page_size?: number }): Promise<PaginatedResponse<TrashedConversation>> {
    const searchParams = new URLSearchParams();
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());
    const query = searchParams.toString();
    return this.request(`/api/chat/conversations/trash${query ? `?${query}` : ''}`);
  }

  async archiveConversation(id: string): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}/archive`, {
      method: 'POST',
    });
  }

  async pinConversation(id: string): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(id)}/pin`, {
      method: 'POST',
    });
  }

  // ========================================================================
  // Messages
  // ========================================================================

  async getMessages(
    conversationId: string,
    params?: { page?: number; page_size?: number; order?: 'latest' }
  ): Promise<PaginatedResponse<Message>> {
    const searchParams = new URLSearchParams();
    if (params?.page) searchParams.set('page', params.page.toString());
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());
    if (params?.order) searchParams.set('order', params.order);

    return this.request(
      `/api/chat/conversations/${encodeURIComponent(conversationId)}/messages?${searchParams}`
    );
  }

  async addMessage(
    conversationId: string,
    data: AddMessageRequest
  ): Promise<Message> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async rewindConversation(
    conversationId: string,
    data: { agent_id: string; message_id: string },
  ): Promise<{
    conversation_id: string;
    turn_id: string;
    removed_messages: number;
    checkpoint_id: string | null;
  }> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/rewind`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateMessage(
    messageId: string,
    data: UpdateMessageRequest
  ): Promise<Message> {
    return this.request(`/api/chat/messages/${messageId}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  // ========================================================================
  // Turns (per-turn persistence, decoupled from messages)
  // ========================================================================

  async getTurns(
    conversationId: string,
    params?: { client_type?: string; page?: number; page_size?: number }
  ): Promise<PaginatedResponse<Turn>> {
    const searchParams = new URLSearchParams();
    searchParams.set('client_type', params?.client_type || 'ui');
    if (params?.page) searchParams.set('page', params.page.toString());
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());

    return this.request(
      `/api/chat/conversations/${encodeURIComponent(conversationId)}/turns?${searchParams}`
    );
  }

  async upsertTurn(
    conversationId: string,
    data: UpsertTurnRequest,
  ): Promise<Turn> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/turns`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ========================================================================
  // Sharing
  // ========================================================================

  async shareConversation(
    conversationId: string,
    data: ShareConversationRequest
  ): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${encodeURIComponent(conversationId)}/share`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  async updateConversationSharePermission(
    conversationId: string,
    target: { email?: string; team_id?: string },
    permission: 'view' | 'comment',
  ): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${conversationId}/share`, {
      method: 'PATCH',
      body: JSON.stringify({ ...target, permission }),
    });
  }

  async revokeConversationShare(
    conversationId: string,
    target: { email?: string; team_id?: string },
  ): Promise<Conversation> {
    return this.request(`/api/chat/conversations/${conversationId}/share`, {
      method: 'DELETE',
      body: JSON.stringify(target),
    });
  }

  async getSharedConversations(params?: {
    page?: number;
    page_size?: number;
  }): Promise<PaginatedResponse<Conversation>> {
    const searchParams = new URLSearchParams();
    if (params?.page) searchParams.set('page', params.page.toString());
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());

    return this.request(`/api/chat/shared?${searchParams}`);
  }

  // ========================================================================
  // Bookmarks
  // ========================================================================

  async getBookmarks(params?: {
    page?: number;
    page_size?: number;
  }): Promise<PaginatedResponse<ConversationBookmark>> {
    const searchParams = new URLSearchParams();
    if (params?.page) searchParams.set('page', params.page.toString());
    if (params?.page_size) searchParams.set('page_size', params.page_size.toString());

    return this.request(`/api/chat/bookmarks?${searchParams}`);
  }

  async createBookmark(data: CreateBookmarkRequest): Promise<ConversationBookmark> {
    return this.request('/api/chat/bookmarks', {
      method: 'POST',
      body: JSON.stringify(data),
    });
  }

  // ========================================================================
  // Search
  // ========================================================================

  async searchConversations(params: {
    q?: string;
    tags?: string[];
    page?: number;
    page_size?: number;
  }): Promise<PaginatedResponse<Conversation>> {
    const searchParams = new URLSearchParams();
    if (params.q) searchParams.set('q', params.q);
    if (params.tags?.length) searchParams.set('tags', params.tags.join(','));
    if (params.page) searchParams.set('page', params.page.toString());
    if (params.page_size) searchParams.set('page_size', params.page_size.toString());

    return this.request(`/api/chat/search?${searchParams}`);
  }

  // ========================================================================
  // Users
  // ========================================================================

  async getCurrentUser(): Promise<User> {
    return this.request('/api/users/me');
  }

  async updateCurrentUser(data: UpdateUserRequest): Promise<User> {
    return this.request('/api/users/me', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async searchUsers(query: string, signal?: AbortSignal): Promise<UserPublicInfo[]> {
    const searchParams = new URLSearchParams({ q: query });
    return this.request(`/api/users/search?${searchParams}`, { signal });
  }

  async getUserStats(): Promise<UserStats> {
    return this.request('/api/users/me/stats');
  }

  // ========================================================================
  // Settings
  // ========================================================================

  async getSettings(): Promise<UserSettings> {
    return this.request('/api/settings');
  }

  async updateSettings(data: UpdateSettingsRequest): Promise<UserSettings> {
    return this.request('/api/settings', {
      method: 'PUT',
      body: JSON.stringify(data),
    });
  }

  async updatePreferences(
    preferences: Partial<UserSettings['preferences']>
  ): Promise<UserSettings> {
    return this.request('/api/settings/preferences', {
      method: 'PATCH',
      body: JSON.stringify(preferences),
    });
  }

  async updateNotifications(
    notifications: Partial<UserSettings['notifications']>
  ): Promise<UserSettings> {
    return this.request('/api/settings/notifications', {
      method: 'PATCH',
      body: JSON.stringify(notifications),
    });
  }

  async updateDefaults(
    defaults: Partial<UserSettings['defaults']>
  ): Promise<UserSettings> {
    return this.request('/api/settings/defaults', {
      method: 'PATCH',
      body: JSON.stringify(defaults),
    });
  }
}

// Export singleton instance
export const apiClient = new APIClient();

/** Slightly above the server's app timeout, so a hung server still ends in an error state. */
export const ASSISTANT_ACTION_CLIENT_TIMEOUT_MS = 35_000;

export interface AssistantActionRequest {
  conversationId: string;
  agentId: string;
  messageId: string;
  actionId: string;
  text?: string;
}

export interface AssistantActionResult {
  ok: boolean;
  /** Success text from the app, when it sent one. */
  message?: string;
  /** User-safe failure text. */
  error?: string;
  code?: string;
}

/** Run an app-declared action on a finished assistant answer; never throws. */
export async function postAssistantAction(request: AssistantActionRequest): Promise<AssistantActionResult> {
  try {
    const response = await fetch("/api/v1/chat/assistant-actions", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Client-Source": "caipe-ui" },
      body: JSON.stringify({
        conversation_id: request.conversationId,
        agent_id: request.agentId,
        message_id: request.messageId,
        action_id: request.actionId,
        ...(request.text !== undefined ? { input: { text: request.text } } : {}),
      }),
      signal: AbortSignal.timeout(ASSISTANT_ACTION_CLIENT_TIMEOUT_MS),
    });
    type Body = { error?: unknown; code?: unknown; data?: { message?: unknown } } | null;
    if (response.ok) {
      // A success whose body cannot be read is an error; the outer catch reports it.
      const body = await response.json() as Body;
      return { ok: true, ...(typeof body?.data?.message === "string" ? { message: body.data.message } : {}) };
    }
    const body = await response.json().catch(() => null) as Body;
    return {
      ok: false,
      error: typeof body?.error === "string" && body.error ? body.error : "The action could not be completed",
      ...(typeof body?.code === "string" ? { code: body.code } : {}),
    };
  } catch {
    return { ok: false, error: "The action could not be completed. Try again." };
  }
}
