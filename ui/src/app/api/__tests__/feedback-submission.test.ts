/**
 * @jest-environment node
 */
/**
 * Tests for POST /api/feedback — unified feedback submission route
 *
 * Covers:
 * - Langfuse score fan-out: web sends 2 scores, Slack with channel sends 3
 * - MongoDB writes: web uses insertOne, Slack uses updateOne (upsert)
 * - Granular feedback value override (e.g. "wrong_answer" instead of "thumbs_down")
 * - Comment combining (reason + additionalFeedback)
 * - Validation (missing fields, invalid feedbackType)
 */

import { NextRequest, NextResponse } from 'next/server';
import { ApiError } from '@/lib/api-middleware';

// ============================================================================
// Mocks
// ============================================================================

const mockResolveCorrection = jest.fn();
const mockResolveWeb = jest.fn();
const mockResolveWebex = jest.fn();
const mockQueueSuggestion = jest.fn();
jest.mock('@/lib/feedback-suggestions.server', () => ({
  resolveWebCorrection: (...args: unknown[]) => mockResolveWeb(...args),
  resolveWebexFeedback: (...args: unknown[]) => mockResolveWebex(...args),
  resolveSlackFeedback: (...args: unknown[]) => mockResolveCorrection(...args),
  queueFeedbackSuggestion: (...args: unknown[]) => mockQueueSuggestion(...args),
}));
const mockAuthenticate = jest.fn();
const mockRequirePermission = jest.fn();
jest.mock('../v1/chat/_stream-auth', () => ({
  authenticateChatStreamRequest: (...args: unknown[]) => mockAuthenticate(...args),
}));
jest.mock('@/lib/api-middleware', () => ({
  ApiError: class extends Error {
    constructor(message: string, public statusCode: number) { super(message); }
  },
  requireRbacPermission: (...args: unknown[]) => mockRequirePermission(...args),
}));

// Langfuse mock — the route creates a singleton Langfuse client.
// We mock the constructor to return our spy object.
const mockScore = jest.fn();
const mockFlushAsync = jest.fn().mockResolvedValue(undefined);

jest.mock('langfuse', () => ({
  Langfuse: jest.fn().mockImplementation(() => ({
    score: (...args: unknown[]) => mockScore(...args),
    flushAsync: (...args: unknown[]) => mockFlushAsync(...args),
  })),
}));

// MongoDB mock
const mockInsertOne = jest.fn().mockResolvedValue({ insertedId: 'test-id' });
const mockUpdateOne = jest.fn().mockResolvedValue({ upsertedCount: 1 });

jest.mock('@/lib/mongodb', () => ({
  getCollection: jest.fn(() =>
    Promise.resolve({
      insertOne: (...args: unknown[]) => mockInsertOne(...args),
      updateOne: (...args: unknown[]) => mockUpdateOne(...args),
    }),
  ),
  get isMongoDBConfigured() {
    return true;
  },
}));

jest.spyOn(console, 'log').mockImplementation(() => {});
jest.spyOn(console, 'warn').mockImplementation(() => {});
jest.spyOn(console, 'error').mockImplementation(() => {});

// ============================================================================
// Dynamic import — ensures env vars are set before module-level reads
// ============================================================================

let POST: typeof import('../feedback/route').POST;
let GET: typeof import('../feedback/route').GET;

beforeAll(async () => {
  // Set Langfuse env vars before the route module reads them
  process.env.LANGFUSE_SECRET_KEY = 'test-secret';
  process.env.LANGFUSE_PUBLIC_KEY = 'test-public';
  process.env.LANGFUSE_HOST = 'https://langfuse.test';

  const mod = await import('../feedback/route');
  POST = mod.POST;
  GET = mod.GET;
});

// ============================================================================
// Helpers
// ============================================================================

function makePostRequest(body: Record<string, unknown>, headers?: Record<string, string>): NextRequest {
  return new NextRequest('http://localhost:3000/api/feedback', {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function webSession() {
  const user = { email: 'alice@example.com' };
  return { subject: 'web-user', email: user.email, authenticatedUser: {
    user, session: { sub: 'web-user', user, authMethod: 'session' },
  } };
}

function slackSession(clientId = 'caipe-slack-bot') {
  return { subject: 'slack-service', email: 'slack-bot@example.com', isServiceAccount: true, authenticatedUser: {
    session: { authMethod: 'bearer', isServiceAccount: true, serviceAccountClientId: clientId },
  } };
}

function resetMocks() {
  mockResolveCorrection.mockReset();
  mockResolveWeb.mockReset();
  mockResolveWebex.mockReset();
  mockQueueSuggestion.mockReset();
  mockAuthenticate.mockReset();
  mockRequirePermission.mockReset();
  mockScore.mockClear();
  mockFlushAsync.mockClear();
  mockInsertOne.mockClear();
  mockUpdateOne.mockClear();
}

// ============================================================================
// Tests
// ============================================================================

describe('feedback authentication', () => {
  const originalRequireSlackAuth = process.env.FEEDBACK_REQUIRE_SLACK_AUTH;

  beforeEach(() => {
    resetMocks();
    delete process.env.FEEDBACK_REQUIRE_SLACK_AUTH;
  });
  afterEach(() => {
    if (originalRequireSlackAuth === undefined) delete process.env.FEEDBACK_REQUIRE_SLACK_AUTH;
    else process.env.FEEDBACK_REQUIRE_SLACK_AUTH = originalRequireSlackAuth;
  });

  it.each([401, 403])('GRID propagates auth rejection %d before processing Slack ratings', async (status) => {
    process.env.FEEDBACK_REQUIRE_SLACK_AUTH = 'true';
    mockAuthenticate.mockResolvedValue(NextResponse.json({ success: false }, { status }));
    const req = makePostRequest({ conversationId: 'conv-1', feedbackType: 'like', source: 'slack' });
    const parse = jest.spyOn(req, 'json');
    expect((await POST(req)).status).toBe(status);
    expect(parse).not.toHaveBeenCalled();
    expect(mockInsertOne).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
    expect(mockScore).not.toHaveBeenCalled();
  });

  it.each([['like', 'thumbs_up'], ['dislike', 'thumbs_down']])(
    'accepts an existing Slack %s rating with the default self-hosted configuration',
    async (feedbackType, value) => {
      mockAuthenticate.mockResolvedValue(NextResponse.json({}, { status: 401 }));
      const res = await POST(makePostRequest({
        conversationId: 'slack-conversation', threadTs: 'thread', userId: 'U99', feedbackType, source: 'slack',
      }));
      expect(res.status).toBe(200);
      expect(mockUpdateOne.mock.calls[0][1].$set.value).toBe(value);
      expect(mockScore).toHaveBeenCalledTimes(2);
      expect(mockScore).toHaveBeenCalledWith(expect.objectContaining({ name: 'all', value }));
    },
  );

  it.each([
    ['authorization', 'Bearer invalid-token'],
    ['cookie', 'session=expired'],
    ['origin', 'https://another.example'],
    ['sec-fetch-site', 'same-origin'],
  ])('does not use Slack compatibility for a request with a %s header', async (name, value) => {
    mockAuthenticate.mockResolvedValue(NextResponse.json({}, { status: 401 }));
    const res = await POST(makePostRequest({
      conversationId: 'conv-1', feedbackType: 'like', source: 'slack',
    }, { [name]: value }));
    expect(res.status).toBe(401);
    expect(mockScore).not.toHaveBeenCalled();
  });

  it('accepts the authenticated Slack bot when strict authentication is enabled', async () => {
    process.env.FEEDBACK_REQUIRE_SLACK_AUTH = 'true';
    mockAuthenticate.mockResolvedValue(slackSession());
    const res = await POST(makePostRequest({
      conversationId: 'slack-conversation', threadTs: 'thread', userId: 'U99', feedbackType: 'like', source: 'slack',
    }, { authorization: 'Bearer service-token' }));
    expect(res.status).toBe(200);
    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
  });

  it('isolates legacy Slack ratings and drops unverified permalinks from the admin view', async () => {
    const rating = {
      threadTs: '123.1', messageId: '123.2', userId: 'U99', feedbackType: 'like', source: 'slack',
      slackPermalink: 'https://untrusted.example.test/archives/example',
    };
    mockAuthenticate.mockResolvedValueOnce(NextResponse.json({}, { status: 401 }));
    expect((await POST(makePostRequest(rating))).status).toBe(200);
    mockAuthenticate.mockResolvedValueOnce(slackSession());
    expect((await POST(makePostRequest({ ...rating, slackPermalink: undefined }))).status).toBe(200);
    const [[legacyFilter, legacyWrite], [authenticatedFilter]] = mockUpdateOne.mock.calls;
    expect(legacyFilter.legacy_slack).toBe(true);
    expect(legacyWrite.$set.slack_permalink).toBeNull();
    expect(authenticatedFilter.legacy_slack).toEqual({ $ne: true });
  });

  const correction = {
    messageId: '123.2', threadTs: '123.1', workspaceId: 'workspace', channelId: 'CEXAMPLE',
    agentId: 'agent-example', userId: 'USECOND', reason: 'Mention units.', value: 'thread_correction',
    feedbackType: 'dislike', source: 'slack',
  };

  it.each(['messageId', 'userId', 'threadTs', 'conversationId'])(
    'rejects an object in %s before looking up or writing feedback', async field => {
      mockAuthenticate.mockResolvedValue(NextResponse.json({}, { status: 401 }));
      const result = await POST(makePostRequest({ ...correction, [field]: { $ne: null } }));
      expect(result.status).toBe(400);
      expect(mockUpdateOne).not.toHaveBeenCalled();
      expect(mockInsertOne).not.toHaveBeenCalled();
      expect(mockScore).not.toHaveBeenCalled();
    },
  );

  it('keeps a private correction out of ratings and scores even if a client duplicates it', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    const text = 'Check the units. {"token":"example-private-marker"}';
    mockResolveWeb.mockResolvedValueOnce({ agentId: 'example', correction: '[redacted]' });
    mockQueueSuggestion.mockResolvedValueOnce(true);
    const response = await POST(makePostRequest({
      feedbackType: 'dislike', conversationId: 'chat', messageId: 'reply',
      reason: 'Incomplete', additionalFeedback: text, correctionText: text,
    }));
    expect(await response.json()).toMatchObject({ success: true, suggestionQueued: true });
    expect(mockUpdateOne.mock.calls[0][1].$setOnInsert.comment).toBe('Incomplete');
    expect(mockScore).toHaveBeenCalledTimes(2);
    for (const [score] of mockScore.mock.calls) expect(score.comment).toBe('Incomplete');
    expect(JSON.stringify([mockUpdateOne.mock.calls, mockScore.mock.calls])).not.toContain('example-private-marker');
  });

  it('does not send private text to analytics when an owner is unavailable', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    mockResolveWeb.mockResolvedValueOnce(null);
    await POST(makePostRequest({
      feedbackType: 'dislike', conversationId: 'chat', messageId: 'reply',
      reason: 'private text', correctionText: 'private text', additionalFeedback: 'private text',
    }));
    expect(mockUpdateOne.mock.calls[0][1].$setOnInsert.comment).toBeNull();
    for (const [score] of mockScore.mock.calls) expect(score.comment).toBeUndefined();
  });

  it('automatically queues saved corrections from the authenticated bot for a second responder', async () => {
    const identity = slackSession();
    mockAuthenticate.mockResolvedValue(identity);
    const resolved = { conversationId: 'existing-thread' };
    mockResolveCorrection.mockResolvedValue({ ...resolved, suggestion: resolved });
    mockQueueSuggestion.mockResolvedValue(true);
    const result = await POST(makePostRequest(correction, { authorization: 'Bearer example' }));
    expect(await result.json()).toMatchObject({ success: true, suggestionQueued: true });
    expect(mockQueueSuggestion).toHaveBeenCalledWith(resolved, identity);
    expect(mockUpdateOne.mock.calls[0][1].$set.comment).toBeNull();
    for (const [score] of mockScore.mock.calls) expect(score.comment).toBeUndefined();
    expect(mockUpdateOne.mock.calls[0][1].$set.conversation_id).toBe('existing-thread');
    expect(mockQueueSuggestion.mock.invocationCallOrder[0]).toBeGreaterThan(mockUpdateOne.mock.invocationCallOrder[0]);
  });

  it('keeps a rating tied to its real Slack session without suggesting an edit', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());
    mockResolveCorrection.mockResolvedValueOnce({ conversationId: 'thread', suggestion: null });
    const rating = { ...correction, value: 'thumbs_down', reason: '' };
    await POST(makePostRequest(rating));
    expect(mockUpdateOne.mock.calls[0][1].$set.conversation_id).toBe('thread');
    expect(mockScore.mock.calls[0][0].sessionId).toBe('thread');
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
    await POST(makePostRequest(rating));
    expect(mockUpdateOne.mock.calls[1][1].$set).not.toHaveProperty('conversation_id');
  });

  it('queues the browser correction automatically after a successful rating write', async () => {
    const caller = webSession();
    mockAuthenticate.mockResolvedValue(caller);
    const row = { agentId: 'example' };
    mockResolveWeb.mockResolvedValue(row);
    mockQueueSuggestion.mockResolvedValue(true);
    const body = { conversationId: 'chat', messageId: 'reply', feedbackType: 'dislike', additionalFeedback: 'Add units.' };
    await POST(makePostRequest(body));
    expect(mockResolveWeb).not.toHaveBeenCalled();
    const result = await POST(makePostRequest({ ...body, correctionText: 'Add units.' }));
    expect(await result.json()).toMatchObject({ success: true, suggestionQueued: true });
    expect(mockQueueSuggestion).toHaveBeenCalledWith(row, caller);
    expect(mockQueueSuggestion).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne).toHaveBeenCalledWith(
      expect.objectContaining({ _id: expect.anything() }),
      { $setOnInsert: expect.objectContaining({ comment: null, source: 'web' }) },
      { upsert: true },
    );
  });

  it('distinguishes an ineligible browser correction from a queue outage', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    mockResolveWeb.mockResolvedValue(null);
    const response = await POST(makePostRequest({
      conversationId: 'chat', messageId: 'reply', feedbackType: 'dislike', correctionText: 'Add units.',
    }));
    expect(await response.json()).toMatchObject({ success: true, suggestionQueued: false, suggestionRetryable: false });
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
  });

  it('retries queueing a saved browser correction without creating another rating or scores', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    mockResolveWeb.mockResolvedValue({ agentId: 'example' });
    mockQueueSuggestion.mockRejectedValueOnce(new Error('Queue unavailable')).mockResolvedValueOnce(true);
    mockUpdateOne.mockResolvedValueOnce({ upsertedCount: 1 }).mockResolvedValueOnce({ upsertedCount: 0 });
    const body = { conversationId: 'chat', messageId: 'reply', feedbackType: 'dislike',
      additionalFeedback: 'Add units.', correctionText: 'Add units.' };

    expect(await (await POST(makePostRequest(body))).json()).toMatchObject({ success: true, suggestionQueued: false, suggestionRetryable: true });
    expect(await (await POST(makePostRequest(body))).json()).toMatchObject({ success: true, suggestionQueued: true });
    expect(mockUpdateOne).toHaveBeenCalledTimes(2);
    expect(mockUpdateOne.mock.calls[1][0]).toEqual(mockUpdateOne.mock.calls[0][0]);
    expect(mockInsertOne).not.toHaveBeenCalled();
    expect(mockScore).toHaveBeenCalledTimes(2);
  });

  it('asks for a retry before saving browser feedback when the completed reply is missing', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    mockResolveWeb.mockRejectedValue(new ApiError('The reply hasn’t been saved yet. Please try again.', 409));
    const response = await POST(makePostRequest({
      conversationId: 'chat', messageId: 'reply', feedbackType: 'dislike', correctionText: 'Add units.',
    }));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ success: false });
    expect(mockInsertOne).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
    expect(mockScore).not.toHaveBeenCalled();
  });

  it('denies browser impersonation and scores Webex against the verified thread and linked user', async () => {
    const body = { messageId: 'event', source: 'webex', threadTs: 'root', channelId: 'space', feedbackType: 'dislike',
      value: 'thread_correction', reason: 'Add units.', conversationId: 'untrusted', userId: 'untrusted' };
    mockAuthenticate.mockResolvedValueOnce(webSession());
    expect((await POST(makePostRequest(body))).status).toBe(403);
    expect(mockResolveWebex).not.toHaveBeenCalled();
    const caller = { subject: 'linked-user', email: 'user@example.test', authenticatedUser: { session: {
      authMethod: 'bearer', isAuthorized: true, authorizedParty: process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID || 'caipe-webex-bot',
    } } };
    mockAuthenticate.mockResolvedValue(caller);
    mockResolveWebex.mockResolvedValue({ conversationId: 'verified-thread', suggestion: null });
    expect(await (await POST(makePostRequest(body))).json()).toMatchObject({ success: true, suggestionQueued: false });
    expect(mockUpdateOne.mock.calls[0][0]).toEqual({
      source: 'webex', conversation_id: 'verified-thread', message_id: 'event', user_id: 'linked-user',
    });
    expect(mockScore).toHaveBeenCalledTimes(2);
    expect(mockUpdateOne.mock.calls[0][1].$set.comment).toBeNull();
    for (const [score] of mockScore.mock.calls) expect(score.comment).toBeUndefined();
    expect(mockScore).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'verified-thread', name: 'all webex' }));
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
  });

  it('uses stable per-user Webex score IDs across retries and changes, even after a failed flush', async () => {
    const caller = { subject: 'linked-user', authenticatedUser: { session: {
      authMethod: 'bearer', isAuthorized: true, authorizedParty: process.env.KEYCLOAK_WEBEX_BOT_CLIENT_ID || 'caipe-webex-bot',
    } } };
    mockAuthenticate.mockResolvedValue(caller);
    mockResolveWebex.mockResolvedValue({ conversationId: 'thread', answerId: 'answer', suggestion: null });
    const send = (like: boolean) => POST(makePostRequest({
      messageId: 'event', threadTs: 'root', source: 'webex', feedbackType: like ? 'like' : 'dislike',
      value: like ? 'thumbs_up' : 'thumbs_down', category: 'clear',
    }));
    mockFlushAsync.mockRejectedValueOnce(new Error('unavailable'));
    expect(await (await send(true)).json()).toMatchObject({ feedbackSaved: true, langfuseEnabled: false });
    await send(true);
    await send(false);
    mockAuthenticate.mockResolvedValue({ ...caller, subject: 'other-user' });
    await send(false);
    expect(mockScore).toHaveBeenCalledTimes(8);
    const scores = mockScore.mock.calls.map(([score]) => score);
    for (const i of [0, 1]) {
      expect(scores[i]).toMatchObject({ id: expect.any(String), name: i ? 'all' : 'all webex', sessionId: 'thread',
        value: 'thumbs_up', metadata: expect.objectContaining({ message_id: 'answer' }) });
      expect(scores[i + 2].id).toBe(scores[i].id);
      expect(scores[i + 4]).toMatchObject({ id: scores[i].id, value: 'thumbs_down' });
      expect(scores[i + 6].id).not.toBe(scores[i].id);
    }
    expect(scores[0].id).not.toBe(scores[1].id);
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
  });

  it('keeps legacy unauthenticated Slack feedback out of the owner workflow', async () => {
    mockAuthenticate.mockResolvedValue(NextResponse.json({}, { status: 401 }));
    expect((await POST(makePostRequest(correction))).status).toBe(200);
    expect(mockResolveCorrection).not.toHaveBeenCalled();
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
  });

  it('still records a plain Slack rating in telemetry during a storage outage', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());
    mockResolveCorrection.mockResolvedValueOnce({ conversationId: 'existing-thread', suggestion: null });
    mockUpdateOne.mockRejectedValueOnce(new Error('storage unavailable'));
    const response = await POST(makePostRequest({ ...correction, value: 'thumbs_down', reason: '' }));
    expect(response.status).toBe(200);
    expect(mockScore).toHaveBeenCalled();
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
  });

  it('does not acknowledge a correction if only telemetry is available', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());
    mockResolveCorrection.mockResolvedValue({ conversationId: 'existing-thread', suggestion: {} });
    mockUpdateOne.mockRejectedValueOnce(new Error('storage unavailable'));
    expect((await POST(makePostRequest(correction))).status).toBe(503);
    expect(mockQueueSuggestion).not.toHaveBeenCalled();
    expect(mockScore).not.toHaveBeenCalled();
  });

  it('screens credentials in ordinary feedback without dropping non-sensitive text', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    const response = await POST(makePostRequest({
      feedbackType: 'like', messageId: 'reply', additionalFeedback: 'Example {"token":"example-private-marker"}',
    }));
    expect(response.status).toBe(200);
    expect(mockInsertOne.mock.calls[0][0].comment).toBe('Example {"token":"[redacted]"}');
    for (const [score] of mockScore.mock.calls) expect(score.comment).toBe('Example {"token":"[redacted]"}');
  });

  it('rejects the local anonymous identity', async () => {
    mockAuthenticate.mockResolvedValue({ ...webSession(), subject: 'anonymous-local-dev' });
    expect((await POST(makePostRequest({ conversationId: 'conv-1', feedbackType: 'like' }))).status).toBe(401);
    expect(mockScore).not.toHaveBeenCalled();
  });

  it.each([
    ['a browser session', webSession()],
    ['another service account', slackSession('other-service')],
  ])('rejects Slack attribution from %s', async (_label, identity) => {
    mockAuthenticate.mockResolvedValue(identity);
    const res = await POST(makePostRequest({ conversationId: 'conv-1', feedbackType: 'like', source: 'slack' }));
    expect(res.status).toBe(403);
    expect(mockScore).not.toHaveBeenCalled();
    expect(mockInsertOne).not.toHaveBeenCalled();
    expect(mockUpdateOne).not.toHaveBeenCalled();
  });

  it('denies an authenticated caller without the feedback grant', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    mockRequirePermission.mockRejectedValue(new ApiError('Feedback permission required', 403));
    const res = await POST(makePostRequest({ conversationId: 'conv-1', feedbackType: 'like' }));
    expect(res.status).toBe(403);
    expect(mockInsertOne).not.toHaveBeenCalled();
    expect(mockScore).not.toHaveBeenCalled();
  });

  it('requires authentication to read the feedback configuration', async () => {
    mockAuthenticate.mockResolvedValueOnce(NextResponse.json({}, { status: 401 })).mockResolvedValueOnce(webSession());
    const req = new NextRequest('http://localhost:3000/api/feedback');
    expect((await GET(req)).status).toBe(401);
    const res = await GET(req);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(await res.json()).toMatchObject({ enabled: true });
  });
});

describe('POST /api/feedback — Validation', () => {
  beforeEach(resetMocks);

  it('returns 400 when no identifier is provided', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    const res = await POST(makePostRequest({ feedbackType: 'like' }));
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.message).toContain('required');
  });

  it('returns 400 when feedbackType is invalid', async () => {
    mockAuthenticate.mockResolvedValue(webSession());
    const res = await POST(
      makePostRequest({ conversationId: 'conv-1', feedbackType: 'meh' }),
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.message).toContain('feedbackType');
  });
});

describe('POST /api/feedback — Web: 2 Langfuse scores + insertOne', () => {
  beforeEach(resetMocks);

  it('sends exactly 2 Langfuse scores named "all web" and "all"', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    const res = await POST(
      makePostRequest({
        conversationId: 'conv-1',
        messageId: 'msg-1',
        feedbackType: 'like',
        reason: 'Great answer',
      }),
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.langfuseEnabled).toBe(true);

    // Exactly 2 scores
    expect(mockScore).toHaveBeenCalledTimes(2);

    const scoreNames = mockScore.mock.calls.map((c: unknown[]) => c[0].name);
    expect(scoreNames).toEqual(['all web', 'all']);

    // The conversation is the Langfuse session, so scores target it rather than a trace
    for (const call of mockScore.mock.calls) {
      expect(call[0].sessionId).toBe('conv-1');
      expect(call[0].traceId).toBeUndefined();
    }
  });

  it('scores the given trace when no conversation ID is provided', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    const res = await POST(
      makePostRequest({ traceId: 'trace-1', messageId: 'msg-1', feedbackType: 'like' }),
    );
    expect(res.status).toBe(200);

    expect(mockScore).toHaveBeenCalledTimes(2);
    for (const call of mockScore.mock.calls) {
      expect(call[0].traceId).toBe('trace-1');
      expect(call[0].sessionId).toBeUndefined();
    }
  });

  it('writes to MongoDB via insertOne with correct fields', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    await POST(
      makePostRequest({
        conversationId: 'conv-1',
        messageId: 'msg-1',
        feedbackType: 'dislike',
        reason: 'Not helpful',
        additionalFeedback: 'wrong endpoint mentioned',
        userEmail: 'other@example.com',
        userId: 'other-user',
      }),
    );

    expect(mockInsertOne).toHaveBeenCalledTimes(1);
    expect(mockUpdateOne).not.toHaveBeenCalled();

    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.source).toBe('web');
    expect(doc.rating).toBe('negative');
    expect(doc.value).toBe('thumbs_down');
    expect(doc.comment).toBe('Not helpful: wrong endpoint mentioned');
    expect(doc.user_email).toBe('alice@example.com');
    expect(doc.user_id).toBe('web-user');
    expect(doc.conversation_id).toBe('conv-1');
    expect(mockRequirePermission).toHaveBeenCalledWith(webSession().authenticatedUser.session, 'feedback', 'submit');
  });
});

describe('POST /api/feedback — Slack with channel: 3 Langfuse scores + upsert', () => {
  beforeEach(resetMocks);

  it('sends 3 Langfuse scores: channel, "all slack channels", "all"', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());

    const res = await POST(
      makePostRequest({
        conversationId: 'slack-thread-123',
        messageId: 'msg-1',
        feedbackType: 'dislike',
        value: 'wrong_answer',
        reason: 'Cited wrong docs',
        source: 'slack',
        channelName: 'ask-platform',
        channelId: 'C12345',
        threadTs: 'thread-123',
        userId: 'U99',
        userEmail: 'bob@example.com',
      }),
    );
    expect(res.status).toBe(200);

    expect(mockScore).toHaveBeenCalledTimes(3);

    const scoreNames = mockScore.mock.calls.map((c: unknown[]) => c[0].name);
    expect(scoreNames).toEqual(['ask-platform', 'all slack channels', 'all']);

    // All scores use the granular value and the same session
    for (const call of mockScore.mock.calls) {
      expect(call[0].value).toBe('wrong_answer');
      expect(call[0].sessionId).toBe('slack-thread-123');
      expect(call[0].dataType).toBe('CATEGORICAL');
    }
  });

  it('writes to MongoDB via updateOne (upsert) keyed on thread_ts + user_id', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());

    await POST(
      makePostRequest({
        conversationId: 'slack-thread-123',
        feedbackType: 'dislike',
        source: 'slack',
        channelName: 'ask-platform',
        channelId: 'C12345',
        threadTs: 'thread-123',
        userId: 'U99',
        userEmail: 'bob@example.com',
      }),
    );

    expect(mockUpdateOne).toHaveBeenCalledTimes(1);
    expect(mockInsertOne).not.toHaveBeenCalled();

    const [filter, update, options] = mockUpdateOne.mock.calls[0];
    // Authenticated refinements can still match pre-upgrade records.
    expect(filter).toEqual({
      message_id: 'thread-123',
      user_id: 'U99',
      source: 'slack',
      legacy_slack: { $ne: true },
    });
    // $set includes channel context and rating
    expect(update.$set.channel_name).toBe('ask-platform');
    expect(update.$set.rating).toBe('negative');
    expect(update.$set.user_email).toBe('bob@example.com');
    expect(update.$set.conversation_id).toBe('slack-thread-123');
    // $setOnInsert has created_at for first insert only
    expect(update.$setOnInsert).toHaveProperty('created_at');
    expect(options.upsert).toBe(true);
  });

  it('leaves the Slack user email absent when Slack could not resolve it', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());

    const response = await POST(makePostRequest({
      feedbackType: 'like',
      source: 'slack',
      threadTs: 'thread-without-email',
      messageId: 'message-without-email',
      userId: 'U99',
    }));

    expect(response.status).toBe(200);
    expect(mockUpdateOne.mock.calls[0][1].$set.user_email).toBeNull();
    expect(mockScore).toHaveBeenCalledTimes(2);
    for (const [score] of mockScore.mock.calls) {
      expect(score.metadata).not.toHaveProperty('user_email');
    }
  });
});

describe('POST /api/feedback — Slack without channel: 2 Langfuse scores', () => {
  beforeEach(resetMocks);

  it('sends only 2 scores ("all slack channels" + "all") — skips duplicate channel score', async () => {
    mockAuthenticate.mockResolvedValue(slackSession());

    await POST(
      makePostRequest({
        conversationId: 'slack-thread-456',
        feedbackType: 'like',
        source: 'slack',
        threadTs: 'thread-456',
        userId: 'U99',
        userEmail: 'carol@example.com',
      }),
    );

    // sourceScopeName = "all slack channels" (no channelName)
    // Score 2 guard: source=slack AND sourceScopeName !== "all slack channels" → FALSE → skipped
    // So only 2 scores total
    expect(mockScore).toHaveBeenCalledTimes(2);

    const scoreNames = mockScore.mock.calls.map((c: unknown[]) => c[0].name);
    expect(scoreNames).toEqual(['all slack channels', 'all']);
  });
});

describe('POST /api/feedback — Granular value override', () => {
  beforeEach(resetMocks);

  it('uses explicit value when it is in VALID_FEEDBACK_VALUES', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    await POST(
      makePostRequest({
        conversationId: 'conv-1',
        feedbackType: 'dislike',
        value: 'needs_detail',
      }),
    );

    // Langfuse score uses "needs_detail" not "thumbs_down"
    expect(mockScore.mock.calls[0][0].value).toBe('needs_detail');

    // MongoDB doc also stores the granular value, rating still from feedbackType
    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.value).toBe('needs_detail');
    expect(doc.rating).toBe('negative');
  });

  it('falls back to thumbs_up/thumbs_down for unknown values', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    await POST(
      makePostRequest({
        conversationId: 'conv-1',
        feedbackType: 'like',
        value: 'not_a_real_value',
      }),
    );

    expect(mockScore.mock.calls[0][0].value).toBe('thumbs_up');
    expect(mockInsertOne.mock.calls[0][0].value).toBe('thumbs_up');
  });
});

describe('POST /api/feedback — Comment combining', () => {
  beforeEach(resetMocks);

  it('joins reason and additionalFeedback with ": "', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    await POST(
      makePostRequest({
        conversationId: 'conv-1',
        feedbackType: 'dislike',
        reason: 'Wrong answer',
        additionalFeedback: 'The API endpoint was deprecated',
      }),
    );

    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.comment).toBe('Wrong answer: The API endpoint was deprecated');

    // Langfuse also gets the combined comment
    expect(mockScore.mock.calls[0][0].comment).toBe(
      'Wrong answer: The API endpoint was deprecated',
    );
  });

  it('sets comment to null in MongoDB and undefined in Langfuse when no reason given', async () => {
    mockAuthenticate.mockResolvedValue(webSession());

    await POST(
      makePostRequest({
        conversationId: 'conv-1',
        feedbackType: 'like',
      }),
    );

    const doc = mockInsertOne.mock.calls[0][0];
    expect(doc.comment).toBeNull();

    // Langfuse gets `comment || undefined` → undefined
    expect(mockScore.mock.calls[0][0].comment).toBeUndefined();
  });
});
