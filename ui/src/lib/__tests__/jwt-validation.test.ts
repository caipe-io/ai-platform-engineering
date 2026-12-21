/**
 * Tests for the OIDC_ACCEPTED_AUDIENCES logic in jwt-validation.ts.
 *
 * Since jose v6 relies on APIs (structuredClone, WebCrypto) that aren't
 * fully available in jsdom, we test the audience-building logic by calling
 * validateBearerJWT through the real module but mocking jwtVerify itself
 * to capture the options passed to it.
 */

import { jwtVerify } from 'jose';
import { validateBearerJWT } from '../jwt-validation';

let capturedOptions: Record<string, unknown> | undefined;

// Mock jose — intercept jwtVerify to capture the audience option
jest.mock('jose', () => {
  const actual = jest.requireActual('jose');
  return {
    ...actual,
    createRemoteJWKSet: jest.fn().mockReturnValue('mock-jwks'),
    jwtVerify: jest.fn().mockImplementation(async (_token: string, _key: unknown, options?: Record<string, unknown>) => {
      capturedOptions = options;
      return {
        payload: {
          email: 'user@example.com',
          name: 'Test User',
          sub: 'user@example.com',
        },
        protectedHeader: { alg: 'RS256' },
      };
    }),
  };
});

beforeEach(() => {
  capturedOptions = undefined;

  global.fetch = jest.fn().mockImplementation(async () => ({
    ok: true,
    json: async () => ({ jwks_uri: 'https://idp.example.com/jwks' }),
  }));
});

afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.OIDC_ISSUER;
  delete process.env.OIDC_CLIENT_ID;
  delete process.env.OIDC_ACCEPTED_AUDIENCES;
  delete process.env.OIDC_ADDITIONAL_JWKS;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('../jwt-validation');
  mod._resetJWKSCache();
});

describe('validateBearerJWT audience handling', () => {
  it('requires an issuer- and client-bound linked human OBO access token for prompt chat', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.test/realms/example';
    const options = { linkedBot: { audience: 'example-platform', client: 'example-slack' } };
    const payload = {
      sub: 'linked-user', typ: 'Bearer', email: 'user@example.test', preferred_username: 'linked-user', azp: 'example-slack',
    };
    for (const actor of [{}, { act: { sub: 'bot', preferred_username: 'service-account-example-slack' } }]) {
      jest.mocked(jwtVerify).mockResolvedValueOnce({ payload: { ...payload, ...actor }, protectedHeader: { alg: 'RS256' } });
      await expect(validateBearerJWT('example', options)).resolves.toMatchObject({ sub: 'linked-user' });
      expect(jwtVerify).toHaveBeenLastCalledWith('example', 'mock-jwks', {
        issuer: process.env.OIDC_ISSUER, audience: 'example-platform', requiredClaims: ['exp', 'sub'],
      });
    }
    for (const claims of [
      { azp: 'example-webex' },
      { typ: 'ID' },
      { preferred_username: 'service-account-example-slack' },
      { act: { sub: 'delegate', client_id: 'other-bot' } },
      { act: { client_id: 'example-slack', act: { sub: 'another-actor' } } },
      { may_act: { sub: 'delegate' } },
    ]) {
      jest.mocked(jwtVerify).mockResolvedValueOnce({
        payload: { ...payload, ...claims }, protectedHeader: { alg: 'RS256' },
      });
      await expect(validateBearerJWT('example', options)).rejects.toMatchObject({ statusCode: 401 });
    }
  });

  it('validates scoped OAuth access for a direct human MCP client only', async () => {
    const audience = 'https://app.example.test/api/mcp';
    const scope = 'caipe-mcp-dcr';
    const payload = {
      aud: audience, scope, sub: 'test-user', sid: 'session', azp: 'client', typ: 'Bearer',
      email: 'user@example.test', preferred_username: 'test-user',
    };
    process.env.OIDC_ISSUER = 'https://idp.example.test/realms/example';
    process.env.OIDC_CLIENT_ID = 'first-party';
    const options = { resource: { audience, scope } };
    const mockPayload = (overrides: Record<string, unknown> = {}) => {
      jest.mocked(jwtVerify).mockResolvedValueOnce({
        payload: { ...payload, ...overrides }, protectedHeader: { alg: 'RS256' },
      });
    };

    mockPayload();
    await expect(validateBearerJWT('example', options)).resolves.toMatchObject({ sub: 'test-user' });
    expect(jwtVerify).toHaveBeenLastCalledWith('example', 'mock-jwks', {
      issuer: process.env.OIDC_ISSUER, audience, requiredClaims: ['exp', 'sub'],
    });
    for (const claims of [
      { aud: ['first-party', audience] },
      { typ: 'ID' },
      { cnf: { jkt: 'proof-key' } },
      { act: { sub: 'delegate' } },
      { may_act: { sub: 'delegate' } },
      { preferred_username: 'service-account-example' },
      { sid: undefined },
    ]) {
      mockPayload(claims);
      await expect(validateBearerJWT('example', options)).rejects.toMatchObject({ statusCode: 401 });
    }
    mockPayload({ scope: 'unrelated' });
    await expect(validateBearerJWT('example', options)).rejects.toMatchObject({ statusCode: 403 });
    mockPayload();
    await expect(validateBearerJWT('example')).rejects.toMatchObject({ statusCode: 401 });
  });

  it('requires the primary issuer, audience, subject and expiry for Platform MCP', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'example-platform';
    process.env.OIDC_ADDITIONAL_JWKS = 'https://legacy.example.com/jwks';
    await validateBearerJWT('example-token', { primaryOnly: true });
    expect(capturedOptions).toMatchObject({
      issuer: 'https://idp.example.com', audience: ['example-platform'], requiredClaims: ['exp', 'sub'],
    });
    jest.mocked(jwtVerify).mockRejectedValueOnce(new Error('no applicable key found'));
    await expect(validateBearerJWT('unrelated-token', { primaryOnly: true })).rejects.toThrow('no applicable key found');
  });

  it('refuses to validate Platform MCP tokens without a configured audience', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    await expect(validateBearerJWT('example-token', { primaryOnly: true })).rejects.toThrow('bearer token audience');
  });

  it('passes OIDC_CLIENT_ID as audience when no OIDC_ACCEPTED_AUDIENCES', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toEqual(['my-client-id']);
  });

  it('combines OIDC_ACCEPTED_AUDIENCES and OIDC_CLIENT_ID', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';
    process.env.OIDC_ACCEPTED_AUDIENCES = 'https://my-api.example.com';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toEqual(['https://my-api.example.com', 'my-client-id']);
  });

  it('supports multiple comma-separated OIDC_ACCEPTED_AUDIENCES', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';
    process.env.OIDC_ACCEPTED_AUDIENCES = 'https://api-a.example.com, https://api-b.example.com';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toEqual([
      'https://api-a.example.com',
      'https://api-b.example.com',
      'my-client-id',
    ]);
  });

  it('deduplicates OIDC_CLIENT_ID when already in OIDC_ACCEPTED_AUDIENCES', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';
    process.env.OIDC_ACCEPTED_AUDIENCES = 'my-client-id, https://my-api.example.com';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toEqual(['my-client-id', 'https://my-api.example.com']);
  });

  it('passes undefined audience when neither OIDC_CLIENT_ID nor OIDC_ACCEPTED_AUDIENCES is set', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toBeUndefined();
  });

  it('trims whitespace and ignores empty entries in OIDC_ACCEPTED_AUDIENCES', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_ACCEPTED_AUDIENCES = ' https://api.example.com , , ';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.audience).toEqual(['https://api.example.com']);
  });

  it('always passes issuer from OIDC_ISSUER', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    await validateBearerJWT('fake-token');

    expect(capturedOptions?.issuer).toBe('https://idp.example.com');
  });
});

describe('verified service-account client identity', () => {
  it.each([
    ['service-account-example-platform', 'example-platform', true, 'example-platform'],
    ['service-account-example-platform', 'external-client', true, undefined],
    ['service-account-example-platform', undefined, true, undefined],
    ['service-account-example-platform', 123, true, undefined],
    ['test-user', 'example-platform', false, undefined],
  ])('extracts client identity from verified claims (%s, %s)', async (
    preferred_username, azp, isServiceAccount, serviceAccountClientId,
  ) => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'example-api';
    jest.mocked(jwtVerify).mockResolvedValueOnce({
      payload: { sub: 'example-subject', preferred_username, azp },
      protectedHeader: { alg: 'RS256' },
    } as never);

    await expect(validateBearerJWT('example-token')).resolves.toMatchObject({
      sub: 'example-subject', isServiceAccount, serviceAccountClientId,
      authorizedParty: typeof azp === 'string' ? azp : undefined,
    });
  });
});

describe('primary-only verification', () => {
  beforeEach(() => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_ACCEPTED_AUDIENCES = 'example-api';
  });

  it('requires the issuer, audience, subject, and expiry', async () => {
    await validateBearerJWT('example-token', { primaryOnly: true });
    expect(capturedOptions).toMatchObject({
      issuer: 'https://idp.example.com',
      audience: ['example-api'],
      requiredClaims: ['exp', 'sub'],
    });
  });

  it('does not accept a key from another JWKS', async () => {
    const fallback = jest.replaceProperty(process, 'env', {
      ...process.env, OIDC_ADDITIONAL_JWKS: 'https://other.example.com/jwks',
    });
    const error = new Error('no applicable key found');
    jest.mocked(jwtVerify).mockRejectedValueOnce(error);
    try {
      await expect(validateBearerJWT('example-token', { primaryOnly: true })).rejects.toBe(error);
    } finally {
      fallback.restore();
    }
  });
});
