/**
 * @jest-environment node
 */
// Copyright CAIPE Contributors (https://caipe.io)
// SPDX-License-Identifier: Apache-2.0

/**
 * Tests for the /api/autonomous/[...path] proxy under the per-user
 * ownership model (plan section 4.1).
 *
 * The proxy gates on user-level Autonomous team entitlement, then the
 * autonomous-agents FastAPI service decides per-task ownership using the injected
 * `X-Authenticated-User-Email` / `X-Authenticated-User-Is-Admin` headers.
 *
 * What we assert here:
 *  - No session  -> 401, no upstream call (auth still enforced).
 *  - Feature flag off -> 404, no upstream call (deployment gate).
 *  - Authenticated non-admin / admin on every verb -> request is forwarded,
 *    backend decides on ownership.
 *  - Manual trigger (`POST /tasks/{id}/run`) is forwarded for every
 *    authenticated user (the backend's `_assert_task_access` is now
 *    the load-bearing 403 path, not the proxy).
 */

import { NextRequest, NextResponse } from 'next/server';

// ---------------------------------------------------------------------------
// Mocks
// ---------------------------------------------------------------------------

const mockValidateBearerJWT = jest.fn();
jest.mock('@/lib/jwt-validation', () => ({
  validateBearerJWT: (...args: unknown[]) => mockValidateBearerJWT(...args),
  validateLocalSkillsJWT: jest.fn().mockResolvedValue(null),
}));

jest.mock('next-auth', () => ({ getServerSession: jest.fn() }));
const mockGetServerSession = jest.requireMock<{ getServerSession: jest.Mock }>(
  'next-auth',
).getServerSession;

jest.mock('@/lib/auth-config', () => ({ authOptions: {} }));

const mockTarget = jest.fn();
jest.mock('@/lib/mongodb', () => ({
  getCollection: async (name: string) => ({
    find: () => ({ toArray: async () => [] }),
    findOne: name === 'dynamic_agents' ? mockTarget : async () => null,
  }),
}));

// `getConfig('ssoEnabled')` controls the anonymous fallback inside
// `withAuth`. Force SSO=on so missing sessions reliably 401, mirroring
// production.
let mockAutonomousAgentsEnabled = true;
jest.mock('@/lib/config', () => ({
  getConfig: (key: string) => {
    if (key === 'ssoEnabled') return true;
    if (key === 'autonomousAgentsEnabled') return mockAutonomousAgentsEnabled;
    return undefined;
  },
}));

const mockCheckOpenFgaTuple = jest.fn();
const mockAuthenticateRequest = jest.fn();
const mockDynamicAgentsConfig = jest.fn();
const mockProxyRequest = jest.fn();
jest.mock('@/lib/da-proxy', () => ({
  authenticateRequest: (...args: unknown[]) => mockAuthenticateRequest(...args),
  getDynamicAgentsConfig: () => mockDynamicAgentsConfig(),
  proxyRequest: (...args: unknown[]) => mockProxyRequest(...args),
}));
jest.mock('@/lib/rbac/openfga', () => ({
  checkOpenFgaTuple: (...args: unknown[]) => mockCheckOpenFgaTuple(...args),
}));
jest.mock('@/lib/rbac/organization', () => ({
  organizationObjectId: () => 'organization:caipe',
}));

// Upstream HTTP client -- the proxy uses global `fetch`. We replace it
// per-test so we can assert it was (or was not) called.
const mockFetch = jest.fn();
beforeAll(() => {
  (globalThis as { fetch: unknown }).fetch = mockFetch;
});

// Quiet expected error logs from the proxy's catch path.
jest.spyOn(console, 'error').mockImplementation(() => {});
jest.spyOn(console, 'warn').mockImplementation(() => {});

import {
  GET,
  POST,
  PUT,
  PATCH,
  DELETE,
} from '../[...path]/route';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeRequest(
  method: string,
  path: string,
  body?: unknown,
): NextRequest {
  const url = new URL(`/api/autonomous/${path}`, 'http://localhost:3000');
  const init: RequestInit & { duplex?: string } = { method };
  if (body !== undefined) {
    const serializedBody = JSON.stringify(body);
    init.headers = {
      'Content-Type': 'application/json',
      'content-length': Buffer.byteLength(serializedBody).toString(),
    };
    init.body = serializedBody;
    init.duplex = 'half';
  }
  return new NextRequest(url, init as RequestInit);
}

function paramsFor(path: string) {
  return { params: Promise.resolve({ path: path.split('/') }) };
}

function adminSession() {
  return {
    user: { email: 'admin@example.com', name: 'Admin' },
    sub: 'admin-sub',
    role: 'admin',
    canViewAdmin: true,
  };
}

function plainUserSession() {
  return {
    user: { email: 'user@example.com', name: 'User' },
    sub: 'user-sub',
    role: 'user',
    canViewAdmin: false,
  };
}

function okJsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockAutonomousAgentsEnabled = true;
  mockTarget.mockResolvedValue({ model: { id: "example", provider: "openai" } });
  mockCheckOpenFgaTuple.mockResolvedValue({ allowed: true });
  mockAuthenticateRequest.mockResolvedValue({ email: 'user@example.com', bearerToken: 'test-token' });
  mockDynamicAgentsConfig.mockReturnValue({ dynamicAgentsUrl: 'http://runtime.example.test' });
  mockProxyRequest.mockImplementation(async () => NextResponse.json({ conversation_id: 'manual-chat' }));
});

describe('independent manual follow-up chat proxy', () => {
  it.each([
    ['GET', 'tasks/example/follow-up-chats'],
    ['POST', 'tasks/example/runs/run-1/follow-up-chat'],
  ])('forwards %s %s to the checkpoint-owning runtime', async (method, path) => {
    const handler = method === 'GET' ? GET : POST;
    const response = await handler(makeRequest(method, path), paramsFor(path));
    expect(response.status).toBe(200);
    expect(mockProxyRequest).toHaveBeenCalledWith(
      `http://runtime.example.test/api/v1/autonomous/${path}`, method,
      { email: 'user@example.com', bearerToken: 'test-token' }, '[autonomous/follow-up-chat]',
    );
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('requires authentication before forwarding', async () => {
    mockAuthenticateRequest.mockResolvedValue(NextResponse.json({ error: 'Unauthorized' }, { status: 401 }));
    const path = 'tasks/example/runs/run-1/follow-up-chat';
    expect((await POST(makeRequest('POST', path), paramsFor(path))).status).toBe(401);
    expect(mockProxyRequest).not.toHaveBeenCalled();
  });

  it('respects the deployment feature flag', async () => {
    mockAutonomousAgentsEnabled = false;
    const path = 'tasks/example/follow-up-chats';
    expect((await GET(makeRequest('GET', path), paramsFor(path))).status).toBe(404);
    expect(mockProxyRequest).not.toHaveBeenCalled();
  });

  it('does not create a chat on GET', async () => {
    const path = 'tasks/example/runs/run-1/follow-up-chat';
    expect((await GET(makeRequest('GET', path), paramsFor(path))).status).toBe(405);
    expect(mockProxyRequest).not.toHaveBeenCalled();
  });

  it('rejects the old inline follow-up endpoint', async () => {
    mockGetServerSession.mockResolvedValue(plainUserSession());
    const path = 'tasks/example/runs/run-1/follow-up';
    expect((await POST(makeRequest('POST', path, { prompt: 'Reply' }), paramsFor(path))).status).toBe(409);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Feature flag / anonymous guards (kept verbatim)
// ---------------------------------------------------------------------------

describe('GET /api/autonomous/[...path] — deployment + auth guards', () => {
  it('404 when the autonomous agents feature flag is disabled', async () => {
    mockAutonomousAgentsEnabled = false;
    mockGetServerSession.mockResolvedValue(adminSession());
    const res = await GET(makeRequest('GET', 'tasks'), paramsFor('tasks'));
    expect(res.status).toBe(404);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('401 when there is no session', async () => {
    mockGetServerSession.mockResolvedValue(null);
    const res = await GET(makeRequest('GET', 'tasks'), paramsFor('tasks'));
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('403 when the caller belongs to no Autonomous-enabled team', async () => {
    mockGetServerSession.mockResolvedValue(plainUserSession());
    mockCheckOpenFgaTuple.mockResolvedValue({ allowed: false });

    const res = await GET(makeRequest('GET', 'tasks'), paramsFor('tasks'));

    expect(res.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Per-user model: every authenticated user is forwarded; backend decides.
// ---------------------------------------------------------------------------

describe.each([
  { name: 'GET', handler: GET, body: undefined },
  { name: 'POST', handler: POST, body: { id: 'x', name: 'X' } },
  { name: 'PUT', handler: PUT, body: { id: 'x', name: 'X', dynamic_agent_id: 'example-agent' } },
  { name: 'PATCH', handler: PATCH, body: { enabled: false } },
  { name: 'DELETE', handler: DELETE, body: undefined },
])('$name /api/autonomous/[...path] — per-user forwarding', ({ name, handler, body }) => {
  it('401 when there is no session', async () => {
    mockGetServerSession.mockResolvedValue(null);
    const res = await handler(
      makeRequest(name, 'tasks/x', body),
      paramsFor('tasks/x'),
    );
    expect(res.status).toBe(401);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('forwards authenticated non-admin requests upstream (backend decides ownership)', async () => {
    mockGetServerSession.mockResolvedValue(plainUserSession());
    mockFetch.mockResolvedValue(okJsonResponse({ ok: true }));

    const res = await handler(
      makeRequest(name, 'tasks/x', body),
      paramsFor('tasks/x'),
    );

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/v1/tasks/x');
    expect(options.method).toBe(name);
    const headers = options.headers as Record<string, string>;
    expect(headers['X-Authenticated-User-Email']).toBe('user@example.com');
    expect(headers['X-Authenticated-User-Is-Admin']).toBe('false');
  });

  it('forwards admin requests upstream with X-Authenticated-User-Is-Admin=true', async () => {
    mockGetServerSession.mockResolvedValue(adminSession());
    mockFetch.mockResolvedValue(okJsonResponse({ ok: true }));

    const res = await handler(
      makeRequest(name, 'tasks/x', body),
      paramsFor('tasks/x'),
    );

    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, options] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/api/v1/tasks/x');
    expect(options.method).toBe(name);
    const headers = options.headers as Record<string, string>;
    expect(headers['X-Authenticated-User-Email']).toBe('admin@example.com');
    expect(headers['X-Authenticated-User-Is-Admin']).toBe('true');
  });
});

// ---------------------------------------------------------------------------
// Manual trigger -- a POST to /tasks/{id}/run is forwarded for every
// authenticated caller now; ownership lives downstream.
// ---------------------------------------------------------------------------

describe('POST /tasks/:id/run', () => {
  it('forwards non-admin trigger requests (backend enforces ownership)', async () => {
    mockGetServerSession.mockResolvedValue(plainUserSession());
    mockFetch.mockResolvedValue(
      okJsonResponse({ status: 'queued', task_id: 'demo' }),
    );
    const res = await POST(
      makeRequest('POST', 'tasks/demo/run'),
      paramsFor('tasks/demo/run'),
    );
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('forwards admin trigger requests', async () => {
    mockGetServerSession.mockResolvedValue(adminSession());
    mockFetch.mockResolvedValue(
      okJsonResponse({ status: 'queued', task_id: 'demo' }),
    );
    const res = await POST(
      makeRequest('POST', 'tasks/demo/run'),
      paramsFor('tasks/demo/run'),
    );
    expect(res.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});

describe('native MCP bearer callers', () => {
  beforeEach(() => {
    mockGetServerSession.mockResolvedValue(null);
    mockValidateBearerJWT.mockResolvedValue({ email: 'caller@example.com', name: 'Caller', sub: 'caller-sub' });
    mockFetch.mockResolvedValue(new Response(JSON.stringify({ id: 'example' }), { status: 200 }));
  });

  it('authenticates the bearer without a browser session and ignores caller identity headers', async () => {
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks', {
      method: 'POST', headers: { Authorization: 'Bearer caller-token', 'X-Authenticated-User-Email': 'foreign@example.com' },
      body: JSON.stringify({ name: 'Status', dynamic_agent_id: 'example-agent' }),
    });
    const response = await POST(request, paramsFor('tasks'));
    expect(response.status).toBe(200);
    expect(mockValidateBearerJWT).toHaveBeenCalledWith('caller-token');
    const options = mockFetch.mock.calls[0][1];
    expect(options.headers['X-Authenticated-User-Email']).toBe('caller@example.com');
    expect(options.headers['X-Authenticated-User-Sub']).toBe('caller-sub');
    expect(options.headers['X-Authenticated-User-Is-Admin']).toBe('false');
    expect(JSON.parse(options.body)).toEqual({ name: 'Status', dynamic_agent_id: 'example-agent' });
    expect(mockCheckOpenFgaTuple).toHaveBeenCalledWith(expect.objectContaining({ relation: 'can_use', object: 'agent:example-agent' }));
  });

  it.each([null, {}, { model_id: 'gpt-4o' }, { model_id: 'x', model_provider: 'unknown' }, { model: { id: 'x' } }, { enabled: false, model_id: 'x' }])(
    'rejects unavailable targets before forwarding %p', async target => {
      mockTarget.mockResolvedValue(target);
      const request = new NextRequest('https://platform.example.test/api/autonomous/tasks', {
        method: 'POST', headers: { Authorization: 'Bearer caller-token' },
        body: JSON.stringify({ dynamic_agent_id: 'example-agent', model: { id: 'spoof', provider: 'spoof' } }),
      });
      expect((await POST(request, paramsFor('tasks'))).status).toBe(422);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('only allows a pause of an existing incompatible target (unchanged %p)', async unchanged => {
    mockTarget.mockResolvedValue({});
    const current = { id: 't1', dynamic_agent_id: 'old', enabled: true, version: 2 };
    mockFetch.mockResolvedValueOnce(Response.json(current));
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks/t1', {
      method: 'PUT', headers: { Authorization: 'Bearer caller-token' },
      body: JSON.stringify({ ...current, enabled: false, dynamic_agent_id: unchanged ? 'old' : 'new' }),
    });
    expect((await PUT(request, paramsFor('tasks/t1'))).status).toBe(unchanged ? 200 : 422);
    expect(mockFetch).toHaveBeenCalledTimes(unchanged ? 2 : 1);
  });

  it.each([
    [null, {}, 200], ['old', {}, 200], [null, { revision: 4 }, 400],
    [null, { prompt: 'replacement' }, 400], ['old', { dynamic_agent_id: null }, 400],
  ] as const)('permits only a verified pause despite newer run history (%p %p)', async (id, changes, status) => {
    mockTarget.mockResolvedValue({});
    const current = { id: 't1', enabled: true, dynamic_agent_id: id, revision: 3, last_run: 'latest' };
    mockFetch.mockResolvedValueOnce(Response.json(current));
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks/t1', {
      method: 'PUT', headers: { Authorization: 'Bearer caller-token' },
      body: JSON.stringify({ ...current, last_run: 'previous', enabled: false, ...changes }),
    });
    expect((await PUT(request, paramsFor('tasks/t1'))).status).toBe(status);
    expect(mockFetch).toHaveBeenCalledTimes(status === 200 ? 2 : 1);
  });

  it('rejects a null target on create without probing a task', async () => {
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks', {
      method: 'POST', headers: { Authorization: 'Bearer caller-token' },
      body: JSON.stringify({ enabled: false, dynamic_agent_id: null }),
    });
    expect((await POST(request, paramsFor('tasks'))).status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects inaccessible target agents before forwarding a task mutation', async () => {
    mockCheckOpenFgaTuple.mockImplementation(async ({ relation }: { relation: string }) => ({ allowed: relation !== 'can_use' }));
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks', {
      method: 'POST', headers: { Authorization: 'Bearer caller-token' },
      body: JSON.stringify({ name: 'Status', dynamic_agent_id: 'foreign-agent' }),
    });
    const response = await POST(request, paramsFor('tasks'));
    expect(response.status).toBe(403);
    expect(mockTarget).not.toHaveBeenCalled();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('rejects malformed JSON before forwarding', async () => {
    const request = new NextRequest('https://platform.example.test/api/autonomous/tasks', {
      method: 'POST', headers: { Authorization: 'Bearer caller-token' }, body: '{invalid',
    });
    const response = await POST(request, paramsFor('tasks'));
    expect(response.status).toBe(400);
    expect(mockFetch).not.toHaveBeenCalled();
  });
});
