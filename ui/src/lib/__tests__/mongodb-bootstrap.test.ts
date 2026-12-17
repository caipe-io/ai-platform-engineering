/** @jest-environment node */

type IndexKeys = Record<string, 1 | -1>;
type IndexOptions = { unique?: boolean; expireAfterSeconds?: number; sparse?: boolean };
type IndexSpec = IndexOptions & { key: IndexKeys };
const mockCreateIndexes = jest.fn<Promise<string[]>, [string, IndexSpec[]]>();
const mockCreateIndex = jest.fn<Promise<string>, [string, IndexKeys, IndexOptions]>();
const mockConnect = jest.fn();
const mockAggregate = jest.fn();
const mockDeleteMany = jest.fn();
const mockDropIndex = jest.fn();

jest.mock('mongodb', () => ({
  MongoClient: jest.fn().mockImplementation(() => ({
    connect: mockConnect,
    close: jest.fn(),
    db: () => ({
      collection: (name: string) => ({
        createIndexes: (indexes: IndexSpec[]) => mockCreateIndexes(name, indexes),
        createIndex: (keys: IndexKeys, options: IndexOptions) => mockCreateIndex(name, keys, options),
        aggregate: (...args: unknown[]) => mockAggregate(name, ...args),
        deleteMany: (...args: unknown[]) => mockDeleteMany(name, ...args),
        dropIndex: (index: string) => mockDropIndex(name, index),
      }),
    }),
  })),
}));

const originalUri = process.env.MONGODB_URI;
const originalDatabase = process.env.MONGODB_DATABASE;
const isUserEmailIndex = (name: string, keys: IndexKeys) => name === 'users' && Object.hasOwn(keys, 'email');

beforeEach(() => {
  jest.resetModules();
  jest.useFakeTimers();
  jest.clearAllMocks();
  process.env.MONGODB_URI = 'mongodb://example.test/indexes';
  process.env.MONGODB_DATABASE = 'example';
  mockConnect.mockReset().mockResolvedValue(undefined);
  mockCreateIndexes.mockReset().mockResolvedValue(['created']);
  mockCreateIndex.mockReset().mockResolvedValue('existing');
  mockAggregate.mockReset().mockReturnValue({ toArray: async () => [] });
  mockDeleteMany.mockReset().mockResolvedValue({ deletedCount: 0 });
  mockDropIndex.mockReset().mockResolvedValue(undefined);
  jest.spyOn(console, 'log').mockImplementation(() => undefined);
  jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (originalUri === undefined) delete process.env.MONGODB_URI;
  else process.env.MONGODB_URI = originalUri;
  if (originalDatabase === undefined) delete process.env.MONGODB_DATABASE;
  else process.env.MONGODB_DATABASE = originalDatabase;
});

async function warmup() {
  const api = await import('../mongodb');
  const connection = api.connectToDatabase();
  await jest.runAllTimersAsync();
  await connection;
  return api;
}

it('batches every definition by collection and bounds concurrent DDL', async () => {
  const active = new Set<string>();
  let peakCollections = 0;
  let overlappingBuilds = 0;
  mockCreateIndexes.mockImplementation(async name => {
    if (active.has(name)) overlappingBuilds++;
    active.add(name);
    peakCollections = Math.max(peakCollections, active.size);
    await new Promise(resolve => setTimeout(resolve, 10));
    active.delete(name);
    return ['created'];
  });
  const api = await warmup();
  expect(overlappingBuilds).toBe(0);
  expect(peakCollections).toBeGreaterThan(1);
  expect(peakCollections).toBeLessThanOrEqual(8);
  const builtCollections = mockCreateIndexes.mock.calls.map(([collection]) => collection);
  expect(builtCollections).toHaveLength(new Set(builtCollections).size);
  expect(mockCreateIndex).not.toHaveBeenCalled();
  expect(console.error).not.toHaveBeenCalled();
  await api.connectToDatabase();
  expect(mockConnect).toHaveBeenCalledTimes(1);
  expect(mockCreateIndexes).toHaveBeenCalledTimes(builtCollections.length);
});

it.each([true, false])('installs the review TTL in one startup with legacy index present=%s', async hasLegacyIndex => {
  let legacyIndex = hasLegacyIndex;
  mockDropIndex.mockImplementation(async (collection, index) => {
    if (collection !== 'platform_changes' || index !== 'expires_at_1') return;
    if (!legacyIndex) throw { code: 27 };
    legacyIndex = false;
  });
  mockCreateIndexes.mockImplementation(async collection => {
    if (collection === 'platform_changes' && legacyIndex) throw { code: 85 };
    return ['created'];
  });
  await warmup();
  expect(mockCreateIndex).not.toHaveBeenCalled();
  expect(mockCreateIndexes).toHaveBeenCalledWith('platform_changes', [
    expect.objectContaining({
      name: 'unapplied_review_expiry',
      partialFilterExpression: { status: { $in: ['pending', 'cancelled', 'expired'] } },
    }),
  ]);
  expect(legacyIndex).toBe(false);
});

it('preserves unique, TTL and compound-key options in batches', async () => {
  await warmup();
  expect(mockCreateIndexes).toHaveBeenCalledWith('users', expect.arrayContaining([
    { key: { email: 1 }, unique: true },
  ]));
  expect(mockCreateIndexes).toHaveBeenCalledWith('notification_deliveries', expect.arrayContaining([
    { key: { status: 1, availableAt: 1 } },
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ]));
  expect(mockCreateIndexes).toHaveBeenCalledWith('in_app_notifications', expect.arrayContaining([
    { key: { callback_marker: 1 }, sparse: true },
  ]));
  expect(mockCreateIndexes).toHaveBeenCalledWith('auth_sessions', [
    { key: { expiresAt: 1 }, expireAfterSeconds: 0 },
  ]);
  expect(mockCreateIndexes).toHaveBeenCalledWith('platform_helper_turn_tickets', [
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
    { key: { subject: 1, conversation_id: 1 } },
  ]);
  expect(mockCreateIndexes).toHaveBeenCalledWith('platform_mcp_bot_chat_tickets', [
    { key: { expires_at: 1 }, expireAfterSeconds: 0 },
  ]);
  expect(mockCreateIndexes).toHaveBeenCalledWith('platform_helper_history', [
    { key: { subject: 1, conversation_id: 1, created_at: 1, _id: 1 } },
    { key: { subject: 1, lifecycle_managed: 1, conversation_id: 1 } },
    { key: { lifecycle_managed: 1, updated_at: 1 } },
  ]);
  expect(mockCreateIndexes).toHaveBeenCalledWith('publication_requests', expect.arrayContaining([
    { key: { status: 1, created_at: -1 } },
  ]));
  expect(mockCreateIndexes).toHaveBeenCalledWith('app_assistant_completions', [
    { key: { conversation_id: 1, message_id: 1 } },
  ]);
  expect(mockCreateIndexes).toHaveBeenCalledWith('feedback', expect.arrayContaining([
    { key: { user_email: 1, created_at: -1 } },
    { key: { conversation_id: 1, created_at: -1 } },
  ]));
});

it.each([{ code: 285 }, { code: 12586 }, { code: 14031 }])('retries replica contention on the entire batch: %j', async error => {
  let attempts = 0;
  mockCreateIndexes.mockImplementation(async name => {
    if (name === 'users' && ++attempts <= 2) throw error;
    return ['created'];
  });
  await warmup();
  expect(attempts).toBe(3);
  expect(mockCreateIndex).not.toHaveBeenCalled();
  expect(console.warn).not.toHaveBeenCalled();
});

it.each([
  [{ code: 14031 }, 6],
  [{ code: 13, message: 'Unauthorized' }, 1],
] as const)('bounds batch retries before individual recovery: %j', async (error, attempts) => {
  mockCreateIndexes.mockImplementation(async name => {
    if (name === 'users') throw error;
    return ['created'];
  });
  await warmup();
  expect(mockCreateIndexes.mock.calls.filter(([name]) => name === 'users')).toHaveLength(attempts);
  expect(mockCreateIndex).toHaveBeenCalledWith('users', { email: 1 }, { unique: true });
  expect(mockCreateIndex).toHaveBeenCalledWith('users', { last_login: -1 }, {});
});

it.each([85, 86, 11000])('recovers every definition when a batch fails partway (%s)', async code => {
  mockCreateIndexes.mockImplementation(async name => {
    if (name === 'users') throw { code };
    return ['created'];
  });
  await warmup();
  expect(mockCreateIndex.mock.calls.filter(([name]) => name === 'users')).toHaveLength(5);
  expect(mockCreateIndex.mock.calls.every(([name]) => name === 'users')).toBe(true);
  // Batch errors do not identify the failing definition; only individual failures may deduplicate.
  expect(mockDeleteMany).not.toHaveBeenCalled();
});

describe('individual recovery after a rejected batch', () => {
  beforeEach(() => {
    mockCreateIndexes.mockRejectedValue({ code: 59, message: 'Batch command unavailable' });
  });

  it('builds one index per collection at a time while other collections proceed', async () => {
    const active = new Set<string>();
    let peakCollections = 0;
    let overlappingBuilds = 0;
    let completed = 0;
    mockCreateIndex.mockImplementation(async name => {
      if (active.has(name)) {
        overlappingBuilds++;
        throw Object.assign(new Error('Existing index build in progress on the same collection'), { code: 14031 });
      }
      active.add(name);
      peakCollections = Math.max(peakCollections, active.size);
      await new Promise(resolve => setTimeout(resolve, 10));
      active.delete(name);
      completed++;
      return 'created';
    });

    const api = await warmup();
    expect(overlappingBuilds).toBe(0);
    expect(peakCollections).toBeGreaterThan(1);
    expect(peakCollections).toBeLessThanOrEqual(8);
    expect(completed).toBe(mockCreateIndex.mock.calls.length);
    expect(console.error).not.toHaveBeenCalled();
    await api.connectToDatabase();
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockCreateIndex).toHaveBeenCalledTimes(completed);
  });

  it.each([
    { code: 285 }, { code: 12586 }, { code: 14031 },
    { message: 'Existing index build in progress on the same collection. Collection is limited to a single index build at a time.' },
  ])('retries an index build owned by another replica: %j', async error => {
    let attempts = 0;
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (isUserEmailIndex(name, keys) && ++attempts <= 2) throw error;
      return 'created';
    });
    await warmup();
    expect(attempts).toBe(3);
    expect(console.error).not.toHaveBeenCalled();
  });

  it.each([
    [{ code: 14031 }, 6],
    [{ code: 13, message: 'Unauthorized' }, 1],
  ] as const)('bounds conflict retries and does not retry unrelated failures: %j', async (error, expectedAttempts) => {
    let attempts = 0;
    let laterIndexBuilt = false;
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (isUserEmailIndex(name, keys)) { attempts++; throw error; }
      if (name === 'users' && Object.hasOwn(keys, 'keycloak_sub')) laterIndexBuilt = true;
      return 'created';
    });
    await warmup();
    expect(attempts).toBe(expectedAttempts);
    expect(laterIndexBuilt).toBe(true);
    expect(console.error).toHaveBeenCalledTimes(1);
  });

  it('preserves unique and TTL options through queued creation', async () => {
    await warmup();
    expect(mockCreateIndex).toHaveBeenCalledWith('users', { email: 1 }, { unique: true });
    expect(mockCreateIndex).toHaveBeenCalledWith('auth_sessions', { expiresAt: 1 }, { expireAfterSeconds: 0 });
  });

  it('preserves unique-key recovery and retries build contention after deduplication', async () => {
    let attempts = 0;
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (isUserEmailIndex(name, keys)) {
        attempts++;
        if (attempts === 1) throw { code: 11000 };
        if (attempts === 2) throw { code: 14031 };
      }
      return 'created';
    });
    mockAggregate.mockReturnValue({ toArray: async () => [
      { _id: { email: 'member@example.test' }, keepId: 'current', count: 2 },
    ] });
    mockDeleteMany.mockResolvedValue({ deletedCount: 1 });
    await warmup();
    expect(attempts).toBe(3);
    expect(mockDeleteMany).toHaveBeenCalledWith('users', { email: 'member@example.test', _id: { $ne: 'current' } });
    expect(console.error).not.toHaveBeenCalled();
  });

  it('keeps the newest turn in each duplicate compound-key group before retrying', async () => {
    let attempts = 0;
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (name === 'turns' && 'turn_id' in keys && ++attempts === 1) throw { code: 11000 };
      return 'created';
    });
    const groups = ['first', 'second'].map(id => ({
      _id: { conversation_id: 'example', client_type: 'web', turn_id: id },
      keepId: id,
      count: 2,
    }));
    mockAggregate.mockReturnValue({ toArray: async () => groups });
    mockDeleteMany.mockResolvedValue({ deletedCount: 1 });

    await warmup();

    expect(attempts).toBe(2);
    expect(mockAggregate).toHaveBeenCalledWith('turns', [
      { $sort: { _id: -1 } },
      { $group: {
        _id: { conversation_id: '$conversation_id', client_type: '$client_type', turn_id: '$turn_id' },
        keepId: { $first: '$_id' },
        count: { $sum: 1 },
      } },
      { $match: { count: { $gt: 1 } } },
    ]);
    expect(mockDeleteMany).toHaveBeenCalledTimes(groups.length);
    for (const group of groups) {
      expect(mockDeleteMany).toHaveBeenCalledWith('turns', { ...group._id, _id: { $ne: group.keepId } });
    }
  });

  it('only retries unique indexes on duplicate errors and leaves an empty result untouched', async () => {
    mockCreateIndex.mockImplementation(async name => {
      if (name === 'users') throw { code: 11000 };
      return 'created';
    });

    await warmup();

    expect(mockCreateIndex.mock.calls.filter(([name, keys]) => isUserEmailIndex(name, keys))).toHaveLength(2);
    expect(mockAggregate).toHaveBeenCalledTimes(1);
    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('duplicate-key recovery'), { code: 11000 });
  });

  it.each([85, 86])('preserves handling of existing index conflicts (%s)', async code => {
    let attempts = 0;
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (isUserEmailIndex(name, keys)) { attempts++; throw { code }; }
      return 'created';
    });
    await warmup();
    expect(attempts).toBe(1);
    expect(mockDeleteMany).not.toHaveBeenCalled();
    expect(console.error).not.toHaveBeenCalled();
  });


  it.each(['aggregate', 'deleteMany'])('continues queued indexes when duplicate cleanup fails in %s', async operation => {
    const cleanupError = new Error('Duplicate cleanup failed');
    mockCreateIndex.mockImplementation(async (name, keys) => {
      if (isUserEmailIndex(name, keys)) throw { code: 11000 };
      return 'created';
    });
    if (operation === 'aggregate') {
      mockAggregate.mockReturnValue({ toArray: async () => { throw cleanupError; } });
    } else {
      mockAggregate.mockReturnValue({ toArray: async () => [
        { _id: { email: 'member@example.test' }, keepId: 'current', count: 2 },
      ] });
      mockDeleteMany.mockRejectedValue(cleanupError);
    }

    await warmup();

    expect(mockCreateIndex).toHaveBeenCalledWith('users', { keycloak_sub: 1 }, {});
    expect(mockCreateIndex).toHaveBeenCalledWith('users', { last_login: -1 }, {});
    expect(mockCreateIndex.mock.calls.filter(([name, keys]) => isUserEmailIndex(name, keys))).toHaveLength(1);
    expect(console.error).toHaveBeenCalledTimes(1);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('users'), cleanupError);
  });

});


it('enforces uniqueness only on new keyed saves without deleting chat history on index failure', async () => {
  mockCreateIndexes.mockImplementation(async name => {
    if (name === 'messages') throw { code: 11000 };
    return ['created'];
  });
  mockCreateIndex.mockImplementation(async (name, keys) => {
    if (name === 'messages' && keys.message_id) throw { code: 11000 };
    return 'created';
  });
  const api = await import('../mongodb');
  await expect(api.connectToDatabase()).rejects.toMatchObject({ code: 11000 });
  expect(mockCreateIndex).toHaveBeenCalledWith('messages', { conversation_id: 1, message_id: 1 }, {
    name: 'unique_client_save', unique: true, partialFilterExpression: { client_save: true },
  });
  expect(mockDeleteMany).not.toHaveBeenCalled();
  expect(mockAggregate).not.toHaveBeenCalled();
});
