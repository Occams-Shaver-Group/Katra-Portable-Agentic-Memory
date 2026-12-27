/**
 * Unit tests: thin REST route slice — health, asset and graph routes (F2.4).
 *
 * Covers:
 *  - source assertions: the three route modules no longer touch the database
 *    directly (`get_database` / `.collection(`) and asset-routes no longer
 *    imports from `services/infrastructure`;
 *  - kernel health-service probes: ping_database / get_latest_event_probe
 *    against a mocked kernel connection (true / doc / false on ping error);
 *  - asset-memory-service: insert_asset_upload_event inserts the given
 *    document verbatim into episodic_events, and the memory facade re-exports
 *    the same function;
 *  - SemanticMemoryService: getSemanticFactsForGraphBuild scopes by user,
 *    sorts and limits the facts, and countMemoryNodes counts memory_nodes.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import { FakeDb } from '../helpers/fake-mongo.js';

const state = vi.hoisted(() => ({
  db: null as any,
  db_connected: true,
  redis_healthy: true,
  admin_pings: 0,
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  connect_to_mongodb: async () => null,
  is_database_connected: () => state.db_connected,
  get_database: () => {
    if (!state.db) throw new Error('Database not connected. Call connect_to_mongodb() first.');
    return state.db;
  },
  get_connection_error: () => null,
  get_pool_health: () => ({ connected: state.db_connected }),
  close_connection: async () => {},
  get_client: () => null,
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  is_redis_healthy: async () => state.redis_healthy,
  get_redis_status: () => ({}),
  get_redis_client: async () => null,
  close_redis_connection: async () => {},
}));

import {
  ping_database,
  get_latest_event_probe,
  is_database_connected,
  is_redis_healthy,
} from '../../src/kernel/observability/health-service.js';
import { insert_asset_upload_event } from '../../src/kernel/storage/asset-memory-service.js';
import { insert_asset_upload_event as insert_asset_upload_event_facade } from '../../src/services/memory/asset-memory-service.js';
import { SemanticMemoryService } from '../../src/services/memory/semantic-memory-service.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const healthRoutesSource = readSource('src/routes/health-routes.ts');
const assetRoutesSource = readSource('src/routes/asset-routes.ts');
const graphRoutesSource = readSource('src/routes/graph-routes.ts');

describe('source assertions — thin routes have no direct DB access', () => {
  it('none of the three route files contains get_database or .collection(', () => {
    for (const [name, source] of [
      ['health-routes.ts', healthRoutesSource],
      ['asset-routes.ts', assetRoutesSource],
      ['graph-routes.ts', graphRoutesSource],
    ] as const) {
      expect(source, name).not.toContain('get_database');
      expect(source, name).not.toMatch(/\.collection\(/);
    }
  });

  it('asset-routes.ts does not import services/infrastructure', () => {
    expect(assetRoutesSource).not.toMatch(/from\s+['"][^'"]*services\/infrastructure/);
    expect(assetRoutesSource).toContain('../kernel/storage/s3-asset-service.js');
    expect(assetRoutesSource).toContain('../kernel/storage/asset-memory-service.js');
  });

  it('health-routes delegates database probes to the kernel health service', () => {
    expect(healthRoutesSource).toContain('../kernel/observability/health-service.js');
    expect(healthRoutesSource).toContain('ping_database');
    expect(healthRoutesSource).toContain('get_latest_event_probe');
    expect(healthRoutesSource).not.toMatch(/database\/(connection|redis-connection)\.js/);
  });

  it('graph-routes delegates facts and node counts to SemanticMemoryService', () => {
    expect(graphRoutesSource).toContain('getSemanticFactsForGraphBuild');
    expect(graphRoutesSource).toContain('countMemoryNodes');
    expect(graphRoutesSource).not.toMatch(/database\/connection\.js/);
  });
});

describe('kernel health-service probes', () => {
  let fake: FakeDb;

  beforeEach(() => {
    fake = new FakeDb();
    state.db = fake.asDb();
    state.db_connected = true;
    state.redis_healthy = true;
    state.admin_pings = 0;
    (state.db as any).admin = () => ({
      ping: async () => {
        state.admin_pings++;
        return { ok: 1 };
      },
    });
  });

  it('ping_database resolves true when admin().ping() succeeds', async () => {
    await expect(ping_database()).resolves.toBe(true);
    expect(state.admin_pings).toBe(1);
  });

  it('ping_database resolves false when the ping rejects', async () => {
    (state.db as any).admin = () => ({
      ping: async () => {
        throw new Error('connection refused');
      },
    });
    await expect(ping_database()).resolves.toBe(false);
  });

  it('ping_database resolves false when the database is not connected', async () => {
    state.db = null;
    await expect(ping_database()).resolves.toBe(false);
  });

  it('get_latest_event_probe returns only liveness fields for the most recent event', async () => {
    await fake.collection('episodic_events').insertOne({
      _id: 'old',
      timestamp: new Date('2026-01-01T00:00:00Z'),
      content: { message: 'old secret' },
      user_id: 'alice',
    });
    await fake.collection('episodic_events').insertOne({
      _id: 'new',
      timestamp: new Date('2026-06-01T00:00:00Z'),
      content: { message: 'PRIVATE-USER-CONTENT' },
      user_id: 'alice',
      session_id: 'sess-secret',
    });

    const probe = await get_latest_event_probe();
    expect(probe).toMatchObject({
      _id: 'new',
      timestamp: new Date('2026-06-01T00:00:00Z'),
    });
    expect(probe).not.toHaveProperty('content');
    expect(probe).not.toHaveProperty('user_id');
    expect(probe).not.toHaveProperty('session_id');
    expect(JSON.stringify(probe)).not.toContain('PRIVATE-USER-CONTENT');
  });

  it('get_latest_event_probe returns null when no events exist', async () => {
    await expect(get_latest_event_probe()).resolves.toBeNull();
  });

  it('get_latest_event_probe propagates database errors to the route catch', async () => {
    state.db = null;
    await expect(get_latest_event_probe()).rejects.toThrow(/Database not connected/);
  });

  it('passes through connection status helpers from the kernel platform', async () => {
    state.db_connected = false;
    state.redis_healthy = false;
    expect(is_database_connected()).toBe(false);
    await expect(is_redis_healthy()).resolves.toBe(false);

    state.db_connected = true;
    state.redis_healthy = true;
    expect(is_database_connected()).toBe(true);
    await expect(is_redis_healthy()).resolves.toBe(true);
  });
});

describe('asset-memory-service', () => {
  let fake: FakeDb;

  beforeEach(() => {
    fake = new FakeDb();
    state.db = fake.asDb();
  });

  it('insert_asset_upload_event calls insertOne with the given document', async () => {
    const doc: Record<string, unknown> = {
      id: 'asset-event-1',
      user_id: 'demo-user',
      session_id: 'upload-1',
      event_type: 'file_upload',
      content: {
        message: 'Uploaded file: report.pdf (1.5 KB, application/pdf)',
        filename: 'report.pdf',
        file_size: 1536,
        content_type: 'application/pdf',
        asset_id: 'asset-1',
        s3_key: 'assets/asset-1',
      },
      content_hash: 'hash-1',
      idempotency_key: 'upload-1_file_upload_hash-1',
      metadata: { processed: false },
      timestamp: new Date('2026-06-01T00:00:00Z'),
    };

    await insert_asset_upload_event(doc);

    const stored = fake.collection('episodic_events').docs;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toEqual(doc);
  });

  it('insert_asset_upload_event propagates insert failures to the route catch', async () => {
    state.db = null;
    await expect(
      insert_asset_upload_event({ id: 'asset-event-2', event_type: 'file_upload' }),
    ).rejects.toThrow(/Database not connected/);
  });

  it('memory facade re-exports the same kernel function instance', () => {
    expect(insert_asset_upload_event_facade).toBe(insert_asset_upload_event);
  });
});

describe('SemanticMemoryService — graph build helpers', () => {
  let fake: FakeDb;
  let sms: SemanticMemoryService;

  beforeEach(() => {
    fake = new FakeDb();
    sms = new SemanticMemoryService(fake.asDb());
  });

  it('getSemanticFactsForGraphBuild scopes facts by user, sorts newest first and limits', async () => {
    const facts = fake.collection('semantic_facts');
    await facts.insertOne({
      _id: 'f1',
      user_id: 'alice',
      content: 'old alice fact',
      created_at: new Date('2026-01-01T00:00:00Z'),
      timestamp: new Date('2026-01-01T00:00:00Z'),
    });
    await facts.insertOne({
      _id: 'f2',
      user_id: 'alice',
      content: 'new alice fact',
      created_at: new Date('2026-06-01T00:00:00Z'),
      timestamp: new Date('2026-06-01T00:00:00Z'),
    });
    await facts.insertOne({
      _id: 'f3',
      user_id: 'alice',
      content: 'tie older timestamp',
      created_at: new Date('2026-03-01T00:00:00Z'),
      timestamp: new Date('2026-03-01T00:00:00Z'),
    });
    await facts.insertOne({
      _id: 'f4',
      user_id: 'alice',
      content: 'tie newer timestamp',
      created_at: new Date('2026-03-01T00:00:00Z'),
      timestamp: new Date('2026-03-02T00:00:00Z'),
    });
    await facts.insertOne({
      _id: 'f5',
      user_id: 'bob',
      content: 'bob fact must not leak',
      created_at: new Date('2026-12-01T00:00:00Z'),
      timestamp: new Date('2026-12-01T00:00:00Z'),
    });

    const rows = await sms.getSemanticFactsForGraphBuild('alice', 3);
    expect(rows.map((r) => r._id)).toEqual(['f2', 'f4', 'f3']);
    expect(rows.every((r) => r.user_id === 'alice')).toBe(true);
  });

  it('getSemanticFactsForGraphBuild defaults to a limit of 100', async () => {
    const facts = fake.collection('semantic_facts');
    for (let i = 0; i < 105; i++) {
      await facts.insertOne({
        _id: `f${i}`,
        user_id: 'alice',
        content: `fact ${i}`,
        created_at: new Date(2026, 0, 1, 0, i),
        timestamp: new Date(2026, 0, 1, 0, i),
      });
    }

    const rows = await sms.getSemanticFactsForGraphBuild('alice');
    expect(rows).toHaveLength(100);
  });

  it('getSemanticFactsForGraphBuild rejects an empty user id', async () => {
    await expect(sms.getSemanticFactsForGraphBuild('')).rejects.toThrow(/user_id is required/);
  });

  it('countMemoryNodes counts knowledge_nodes across all users', async () => {
    const nodes = fake.collection('knowledge_nodes');
    expect(await sms.countMemoryNodes()).toBe(0);

    await nodes.insertOne({ id: 'node_alice_1', user_id: 'alice', name: 'A' });
    await nodes.insertOne({ id: 'node_alice_2', user_id: 'alice', name: 'B' });
    await nodes.insertOne({ id: 'node_bob_1', user_id: 'bob', name: 'C' });

    await expect(sms.countMemoryNodes()).resolves.toBe(3);
  });
});
