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

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require('../jwt-validation');
  mod._resetJWKSCache();
});

describe('validateBearerJWT audience handling', () => {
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

describe('issuer and audience verification marker', () => {
  it('is true when the primary keyset checked issuer and audience', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    expect((await validateBearerJWT('fake-token')).issuerAndAudienceVerified).toBe(true);
  });

  it('is false when no audience is configured', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { validateBearerJWT } = require('../jwt-validation');
    expect((await validateBearerJWT('fake-token')).issuerAndAudienceVerified).toBe(false);
  });

  it('is false for tokens accepted through OIDC_ADDITIONAL_JWKS', async () => {
    process.env.OIDC_ISSUER = 'https://idp.example.com';
    process.env.OIDC_CLIENT_ID = 'my-client-id';
    process.env.OIDC_ADDITIONAL_JWKS = 'https://other.example.com/jwks';
    jest.mocked(jwtVerify).mockRejectedValueOnce(new Error('no applicable key found in the JSON Web Key Set'));
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { validateBearerJWT } = require('../jwt-validation');
      expect((await validateBearerJWT('fake-token')).issuerAndAudienceVerified).toBe(false);
    } finally {
      delete process.env.OIDC_ADDITIONAL_JWKS;
    }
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
