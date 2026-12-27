/**
 * Security rescan #3 regressions:
 *  - debug write handlers require a trusted caller and pin the demo target
 *  - caller-auth fails closed without a configured API key unless
 *    KATRA_ALLOW_OPEN_ACCESS=true
 *  - diagnostic endpoints require a trusted caller, are rate-limited, and
 *    strip environment/provider/error hints
 *  - get_database() fails closed in multi-tenant mode without a tenant or
 *    explicit system-database scope
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.KATRA_ENABLE_DEBUG_ENDPOINTS = 'true';
});

const dbState = vi.hoisted(() => ({
  db: null as any,
  getDbCalls: 0,
}));

const redisState = vi.hoisted(() => ({
  client: null as any,
}));

const authState = vi.hoisted(() => ({
  configured: false,
  adminKey: 'katra-admin-rescan3-test-key',
  clientKeys: new Map<string, string>(),
}));

const healthState = vi.hoisted(() => ({
  ping: async () => true,
  probe: async (): Promise<any> => null,
  llm: {
    available: true,
    provider: 'test-provider',
    model: 'test-model',
    providers: ['test-provider(ready)'],
  } as Record<string, any>,
  healthReport: { status: 200, body: { status: 'ok' } },
}));

const workingState = vi.hoisted(() => ({
  storeCalls: [] as any[][],
}));

const connState = vi.hoisted(() => ({
  databases: new Map<string, any>(),
  migrationsSystemScoped: null as boolean | null,
}));

vi.mock('mongodb', () => ({
  MongoClient: class {
    on() {}
    async connect() {}
    async close() {}
    db(name: string) {
      if (!connState.databases.has(name)) {
        connState.databases.set(name, { databaseName: name });
      }
      return connState.databases.get(name);
    }
  },
}));

vi.mock('../../src/kernel/bootstrap/migrations.js', () => ({
  runDatabaseMigrations: vi.fn(async () => {
    const { isSystemDbContext } = await import('../../src/kernel/tenant/tenant-context.js');
    connState.migrationsSystemScoped = isSystemDbContext();
  }),
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => {
    dbState.getDbCalls += 1;
    if (!dbState.db) throw new Error('fake db not initialized');
    return dbState.db;
  },
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => redisState.client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

vi.mock('../../src/services/memory/working-memory-service.js', () => ({
  working_memory_service: {
    store: vi.fn(async (...args: any[]) => {
      workingState.storeCalls.push(args);
      return 'wm-1';
    }),
    get_session_memory: vi.fn(async () => []),
    delete: vi.fn(async () => true),
  },
}));

vi.mock('../../src/services/processing/learning-feedback-service.js', () => ({
  learning_feedback_service: {
    process_interaction_outcome: vi.fn(async () => ({
      learning_extracted: 0,
      quality_updates: 0,
      patterns_identified: 0,
      consolidation_triggered: false,
    })),
    get_learning_analytics: vi.fn(async () => ({})),
    consolidate_memories_from_patterns: vi.fn(async () => ({})),
  },
  AuthorizationError: class extends Error {},
}));

vi.mock('../../src/services/infrastructure/database-optimization-service.js', () => ({
  database_optimization_service: { get_performance_statistics: async () => ({}) },
}));

vi.mock('../../src/services/orchestration/health-routes-service.js', () => ({
  getHealthReport: async () => healthState.healthReport,
  getLlmServiceStatus: () => healthState.llm,
}));

vi.mock('../../src/kernel/observability/health-service.js', () => ({
  ping_database: () => healthState.ping(),
  get_latest_event_probe: () => healthState.probe(),
}));

vi.mock('../../src/kernel/auth/api-key-manager.js', () => ({
  isKatraAuthConfigured: () => authState.configured,
  validateKatraKey: (token: string) => token === authState.adminKey,
  extractPresentedKey: (headers: Record<string, any>) => {
    const x = headers?.['x-mcp-auth'] ?? headers?.['X-MCP-Auth'];
    const auth = headers?.authorization ?? headers?.Authorization;
    const raw = typeof x === 'string' && x.trim()
      ? x
      : typeof auth === 'string'
        ? auth
        : '';
    if (!raw) return undefined;
    if (raw.startsWith('Bearer ')) return raw.slice(7).trim();
    return raw.trim();
  },
  resolveCallerIdentity: async (req: any) => {
    const h = req?.headers ?? {};
    const x = h['x-mcp-auth'] ?? h['X-MCP-Auth'];
    const auth = h.authorization ?? h.Authorization;
    let token = '';
    if (typeof x === 'string' && x.trim()) token = x.trim();
    else if (typeof auth === 'string' && auth.trim()) {
      token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : auth.trim();
    }
    if (!token) return null;
    if (token === authState.adminKey) {
      return { user_id: 'katra', trusted: true, resolved: true };
    }
    const mapped = authState.clientKeys.get(token);
    if (mapped) return { user_id: mapped, trusted: false, resolved: true };
    return null;
  },
}));

vi.mock('../../src/kernel/tenant/tenant-service.js', () => ({
  resolveTenant: vi.fn(async (apiKey: string) => {
    if (apiKey === 'tenant-a-key') {
      return { tenant_id: 'tnt_a', database_name: 'katra_tnt_a', plan: 'pro' };
    }
    return null;
  }),
}));

import { Hono } from 'hono';
import { FakeDb } from '../helpers/fake-mongo.js';
import { createCallerAuthMiddleware } from '../../src/middleware/caller-auth.js';
import { withMcpTenant } from '../../src/middleware/mcp-tenant.js';
import { create_diagnostic_routes } from '../../src/routes/health-routes.js';
import {
  createTestSessionData,
  repairUserIds,
  runCompleteDemo,
} from '../../src/services/orchestration/memory-routes-service.js';
import { runWithCaller, type CallerIdentity } from '../../src/kernel/auth/caller-identity.js';
import {
  getTenantContext,
  isSystemDbContext,
  runWithSystemDb,
  runWithTenant,
} from '../../src/kernel/tenant/tenant-context.js';
import {
  close_connection,
  connect_to_mongodb,
  get_database,
} from '../../src/kernel/platform/connection.js';

const ADMIN_KEY = 'katra-admin-rescan3-test-key';
const TENANT_KEY = 'tenant-a-key';
const CLIENT_KEY = 'katra-client-rescan3-test-key';

const ALICE: CallerIdentity = { user_id: 'alice', trusted: false, resolved: true };
const OPERATOR: CallerIdentity = { user_id: 'operator', trusted: true, resolved: true };

function installFakeDb(): FakeDb {
  const raw = new FakeDb();
  const db: any = {
    collection(name: string) {
      const collection: any = raw.collection(name);
      if (!collection.insertMany) {
        collection.insertMany = async (docs: any[]) => {
          for (const doc of docs) await collection.insertOne(doc);
          return { acknowledged: true, insertedCount: docs.length };
        };
      }
      if (!collection.aggregate) collection.aggregate = () => ({ toArray: async () => [] });
      if (!collection.distinct) collection.distinct = async () => [];
      return collection;
    },
    reset: () => raw.reset(),
  };
  dbState.db = db;
  return raw;
}

beforeAll(async () => {
  process.env.MONGODB_URI = 'mongodb://rescan3-test';
  process.env.DATABASE_NAME = 'katra';
  const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
  await connect_to_mongodb();
  logSpy.mockRestore();
});

afterAll(async () => {
  await close_connection();
  delete process.env.MONGODB_URI;
  delete process.env.DATABASE_NAME;
  delete process.env.KATRA_ENABLE_DEBUG_ENDPOINTS;
});

beforeEach(() => {
  dbState.getDbCalls = 0;
  dbState.db = null;
  redisState.client = null;
  workingState.storeCalls = [];
  authState.configured = false;
  authState.adminKey = ADMIN_KEY;
  authState.clientKeys.clear();
  delete process.env.MULTI_TENANT;
  delete process.env.KATRA_ALLOW_OPEN_ACCESS;
  healthState.ping = async () => true;
  healthState.probe = async () => null;
  healthState.llm = {
    available: true,
    provider: 'test-provider',
    model: 'test-model',
    providers: ['test-provider(ready)'],
  };
  healthState.healthReport = { status: 200, body: { status: 'ok' } };
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.MULTI_TENANT;
  delete process.env.KATRA_ALLOW_OPEN_ACCESS;
});

// ── 1. Debug write handlers ────────────────────────────────────────────────

describe('debug write handlers — trusted caller gate and target pinning', () => {
  let fake: FakeDb;

  beforeEach(() => {
    fake = installFakeDb();
  });

  it('refuses untrusted callers with 403 and touches no database', async () => {
    const demo = await runWithCaller(ALICE, () =>
      runCompleteDemo({ user_id: 'bob', session_id: 's1', message: 'hi' }),
    );
    const testData = await runWithCaller(ALICE, () =>
      createTestSessionData({ session_id: 's2' }),
    );
    const repair = await runWithCaller(ALICE, () =>
      repairUserIds({ target_user_id: 'repaired' }),
    );

    for (const result of [demo, testData, repair]) {
      expect(result.status).toBe(403);
      expect(result.body.success).toBe(false);
      expect(result.body.error).toMatch(/Forbidden/);
    }
    expect(dbState.getDbCalls).toBe(0);
    expect(fake.collection('episodic_events').docs).toHaveLength(0);
  });

  it('allows a trusted caller and pins the demo target through resolveUserId', async () => {
    const result = await runWithCaller(OPERATOR, () =>
      runCompleteDemo({ user_id: 'bob', session_id: 'sess-1', message: 'hello demo' }),
    );

    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    const docs = fake.collection('episodic_events').docs;
    expect(docs).toHaveLength(1);
    expect(docs[0].user_id).toBe('bob');
    expect(workingState.storeCalls[0][0]).toBe('bob');
  });

  it('guards a missing demo body and attributes to the resolved caller', async () => {
    const result = await runWithCaller(OPERATOR, () =>
      runCompleteDemo(undefined as any),
    );
    expect(result.status).toBe(200);
    expect(fake.collection('episodic_events').docs[0].user_id).toBe('operator');
  });

  it('allows a trusted caller to create test session data', async () => {
    const result = await runWithCaller(OPERATOR, () =>
      createTestSessionData({ session_id: 'test-sess' }),
    );
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(fake.collection('episodic_events').docs).toHaveLength(2);
    expect(fake.collection('knowledge_nodes').docs).toHaveLength(2);
    expect(fake.collection('knowledge_relationships').docs).toHaveLength(1);
    expect(fake.collection('working_memory_sessions').docs).toHaveLength(1);
  });

  it('allows a trusted caller to repair user ids', async () => {
    fake.collection('episodic_events').docs.push({ id: 'evt-missing-user' });
    const result = await runWithCaller(OPERATOR, () =>
      repairUserIds({ target_user_id: 'repaired' }),
    );
    expect(result.status).toBe(200);
    expect(result.body.success).toBe(true);
    expect(fake.collection('episodic_events').docs[0].user_id).toBe('repaired');
  });
});

// ── 2. Caller-auth fail-closed open access ─────────────────────────────────

function makeAuthApp() {
  const app = new Hono();
  app.use('/api/*', createCallerAuthMiddleware());
  app.get('/api/v1/ping', (c) => {
    let dbName: string | null = null;
    let dbError: string | null = null;
    try {
      dbName = (get_database() as any).databaseName ?? null;
    } catch (error) {
      dbError = error instanceof Error ? error.message : String(error);
    }
    return c.json({
      ok: true,
      system: isSystemDbContext(),
      tenant: getTenantContext()?.tenant_id ?? null,
      dbName,
      dbError,
    });
  });
  return app;
}

describe('caller-auth — no-key open access requires explicit opt-in', () => {
  it('fails closed with 401 when no API key is configured', async () => {
    authState.configured = false;
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await makeAuthApp().request('http://localhost/api/v1/ping');
    expect(res.status).toBe(401);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('allows open access only with KATRA_ALLOW_OPEN_ACCESS=true and warns', async () => {
    authState.configured = false;
    process.env.KATRA_ALLOW_OPEN_ACCESS = 'true';
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const res = await makeAuthApp().request('http://localhost/api/v1/ping');
    expect(res.status).toBe(200);
    expect(warnSpy).toHaveBeenCalled();
    expect(String(warnSpy.mock.calls[0][0])).toContain('OPEN ACCESS MODE');
  });

  it('rejects unauthenticated requests when auth is configured', async () => {
    authState.configured = true;
    const res = await makeAuthApp().request('http://localhost/api/v1/ping');
    expect(res.status).toBe(401);
  });

  it('trusted-admin read paths reject untrusted client keys', async () => {
    authState.configured = true;
    authState.clientKeys.set(CLIENT_KEY, 'alice');
    const app = new Hono();
    app.use('/api/*', createCallerAuthMiddleware());
    app.get('/api/v1/ingestion-timeout', (c) => c.json({ ok: true }));

    const untrusted = await app.request('http://localhost/api/v1/ingestion-timeout', {
      headers: { Authorization: `Bearer ${CLIENT_KEY}` },
    });
    expect(untrusted.status).toBe(401);

    const admin = await app.request('http://localhost/api/v1/ingestion-timeout', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(admin.status).toBe(200);
  });
});

// ── 3. Diagnostic endpoints ────────────────────────────────────────────────

function makeDiagnosticApp() {
  const app = new Hono();
  app.route('/api/v1', create_diagnostic_routes());
  return app;
}

describe('diagnostic routes — trusted caller, rate limit, sanitized output', () => {
  it('rejects untrusted callers on both diagnostic endpoints with 403', async () => {
    const app = makeDiagnosticApp();
    const getRes = await app.request('http://localhost/api/v1/ingestion-timeout');
    expect(getRes.status).toBe(403);
    expect(await getRes.json()).toMatchObject({ success: false });

    const postRes = await app.request('http://localhost/api/v1/test-ingestion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'hi' }),
    });
    expect(postRes.status).toBe(403);
  });

  it('sanitizes diagnostics output and strips env/provider/error details', async () => {
    healthState.llm = {
      available: false,
      provider: 'none',
      model: 'secret-model-xyz',
      providers: ['moonshot(unavailable)'],
    };
    healthState.probe = async () => {
      throw new Error('db-internal-secret-xyz');
    };
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('outbound-secret-xyz');
    }));

    const app = makeDiagnosticApp();
    const res = await runWithCaller(OPERATOR, () =>
      app.request('http://localhost/api/v1/ingestion-timeout'),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('MOONSHOT_API_KEY');
    expect(text).not.toContain('ANTHROPIC_API_KEY');
    expect(text).not.toContain('secret-model-xyz');
    expect(text).not.toContain('db-internal-secret-xyz');
    expect(text).not.toContain('outbound-secret-xyz');

    const body = JSON.parse(text);
    expect(body.diagnostics.tests.database.status).toBe('ok');
    expect(body.diagnostics.tests.llm_service.details).toBeUndefined();
    expect(body.diagnostics.tests.llm_service.model).toBeUndefined();
    expect(body.diagnostics.tests.llm_service.providers).toBeUndefined();
  });

  it('sanitizes /test-ingestion errors and response data', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new Error('fetch-secret-xyz');
    }));

    const app = makeDiagnosticApp();
    const res = await runWithCaller(OPERATOR, () =>
      app.request('http://localhost/api/v1/test-ingestion', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: 'hello' }),
      }),
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('fetch-secret-xyz');
    const body = JSON.parse(text);
    for (const config of body.results.test_configurations) {
      expect(config.data).toBeUndefined();
      expect(config.error).toBeUndefined();
    }
  });

  it('rate-limits both diagnostic endpoints to 5 requests per minute per key', async () => {
    const counts = new Map<string, number>();
    redisState.client = {
      eval: async (_script: string, opts: { keys: string[] }) => {
        const key = opts.keys[0];
        const next = (counts.get(key) ?? 0) + 1;
        counts.set(key, next);
        return next;
      },
      get: async (key: string) => {
        const value = counts.get(key);
        return value === undefined ? null : String(value);
      },
    };
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));

    const app = makeDiagnosticApp();
    const getStatuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await runWithCaller(OPERATOR, () =>
        app.request('http://localhost/api/v1/ingestion-timeout', {
          headers: { Authorization: 'Bearer diag-key' },
        }),
      );
      getStatuses.push(res.status);
      if (i === 5) {
        expect(res.headers.get('X-RateLimit-Limit')).toBe('5');
      }
    }
    expect(getStatuses).toEqual([200, 200, 200, 200, 200, 429]);

    const postStatuses: number[] = [];
    for (let i = 0; i < 6; i++) {
      const res = await runWithCaller(OPERATOR, () =>
        app.request('http://localhost/api/v1/test-ingestion', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer diag-key',
          },
          body: JSON.stringify({ text: 'hello' }),
        }),
      );
      postStatuses.push(res.status);
    }
    expect(postStatuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

// ── 4. Multi-tenant DB fail-closed + explicit system scope ─────────────────

describe('get_database — multi-tenant fail-closed', () => {
  it('runs boot migrations in explicit system-database scope', () => {
    expect(connState.migrationsSystemScoped).toBe(true);
  });

  it('throws in multi-tenant mode without tenant or system context', () => {
    process.env.MULTI_TENANT = 'true';
    expect(isSystemDbContext()).toBe(false);
    expect(() => get_database()).toThrow(/Tenant context missing/);
  });

  it('returns the default database only inside runWithSystemDb', () => {
    process.env.MULTI_TENANT = 'true';
    const defaultDb = connState.databases.get('katra');
    const seen = runWithSystemDb(() => {
      expect(isSystemDbContext()).toBe(true);
      return get_database();
    });
    expect(seen).toBe(defaultDb);
    expect(isSystemDbContext()).toBe(false);
    expect(() => get_database()).toThrow(/Tenant context missing/);
  });

  it('returns the tenant database inside runWithTenant', () => {
    process.env.MULTI_TENANT = 'true';
    const tenantDb = runWithTenant(
      { tenant_id: 'tnt_a', database_name: 'katra_tnt_a', plan: 'pro' },
      () => get_database(),
    );
    expect((tenantDb as any).databaseName).toBe('katra_tnt_a');
    expect(tenantDb).toBe(connState.databases.get('katra_tnt_a'));
  });

  it('keeps single-tenant behavior (default database without scope)', () => {
    delete process.env.MULTI_TENANT;
    expect(get_database()).toBe(connState.databases.get('katra'));
  });
});

describe('multi-tenant admin paths — explicit system-db scope', () => {
  beforeEach(() => {
    process.env.MULTI_TENANT = 'true';
    authState.configured = true;
    authState.adminKey = ADMIN_KEY;
  });

  it('caller-auth runs admin-key requests in system scope with the default database', async () => {
    const res = await makeAuthApp().request('http://localhost/api/v1/ping', {
      headers: { Authorization: `Bearer ${ADMIN_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.system).toBe(true);
    expect(body.tenant).toBeNull();
    expect(body.dbName).toBe('katra');
    expect(body.dbError).toBeNull();
  });

  it('caller-auth runs tenant-key requests inside the tenant database', async () => {
    const res = await makeAuthApp().request('http://localhost/api/v1/ping', {
      headers: { Authorization: `Bearer ${TENANT_KEY}` },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.system).toBe(false);
    expect(body.tenant).toBe('tnt_a');
    expect(body.dbName).toBe('katra_tnt_a');
    expect(body.dbError).toBeNull();
  });

  it('withMcpTenant runs admin-key requests in system scope with the default database', async () => {
    const result = await withMcpTenant(
      { headers: { authorization: `Bearer ${ADMIN_KEY}` } },
      async () => {
        await Promise.resolve();
        return {
          system: isSystemDbContext(),
          tenant: getTenantContext()?.tenant_id ?? null,
          dbName: (get_database() as any).databaseName,
        };
      },
    );
    expect(result).toEqual({
      ok: true,
      result: { system: true, tenant: null, dbName: 'katra' },
    });
  });

  it('withMcpTenant runs tenant-key requests inside the tenant database', async () => {
    const result = await withMcpTenant(
      { headers: { 'x-mcp-auth': TENANT_KEY } },
      async () => ({
        system: isSystemDbContext(),
        tenant: getTenantContext()?.tenant_id ?? null,
        dbName: (get_database() as any).databaseName,
      }),
    );
    expect(result).toEqual({
      ok: true,
      result: { system: false, tenant: 'tnt_a', dbName: 'katra_tnt_a' },
    });
  });
});
