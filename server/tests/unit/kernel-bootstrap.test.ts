/**
 * Unit tests: Kernel platform + bootstrap (F1.2)
 *
 * Covers the index-provider registry, the migration-runner wiring, the
 * database/self-model compatibility shims (single module instance), and the
 * kernel `dedupeAgentBeliefs` extraction from the processing service.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import { FakeDb } from '../helpers/fake-mongo.js';

import * as kernelConnection from '../../src/kernel/platform/connection.js';
import * as legacyConnection from '../../src/database/connection.js';
import * as kernelRedis from '../../src/kernel/platform/redis-connection.js';
import * as legacyRedis from '../../src/database/redis-connection.js';
import * as kernelMigrations from '../../src/kernel/bootstrap/migrations.js';
import * as legacyMigrations from '../../src/database/migrations.js';
import * as kernelIndexManagement from '../../src/kernel/bootstrap/index-management.js';
import * as legacyIndexManagement from '../../src/database/index-management.js';
import * as kernelSelfModelCollections from '../../src/kernel/bootstrap/self-model-collections.js';
import * as legacySelfModelCollections from '../../src/services/processing/self-model-collections.js';
import * as kernelDedupe from '../../src/kernel/bootstrap/agent-beliefs-dedupe.js';
import * as selfModelService from '../../src/services/processing/self-model-service.js';
import {
  registerIndexProvider,
  listRegisteredIndexProviders,
  runRegisteredIndexProviders,
  clearRegisteredIndexProviders,
} from '../../src/kernel/bootstrap/index-bootstrap.js';

const BELIEFS = 'agent_beliefs';

describe('index-provider registry', () => {
  beforeEach(() => clearRegisteredIndexProviders());
  afterEach(() => clearRegisteredIndexProviders());

  it('registers providers and lists them in deterministic insertion order', () => {
    expect(listRegisteredIndexProviders()).toEqual([]);

    registerIndexProvider('beta', async () => {});
    registerIndexProvider('alpha', async () => {});
    registerIndexProvider('gamma', async () => {});

    expect(listRegisteredIndexProviders()).toEqual(['beta', 'alpha', 'gamma']);
  });

  it('dedupes by name: re-registering replaces the provider in place', async () => {
    const calls: string[] = [];
    registerIndexProvider('first', async () => {
      calls.push('first-v1');
    });
    registerIndexProvider('second', async () => {
      calls.push('second');
    });
    registerIndexProvider('first', async () => {
      calls.push('first-v2');
    });

    // Same name appears once, at its original position, with the new provider.
    expect(listRegisteredIndexProviders()).toEqual(['first', 'second']);

    const result = await runRegisteredIndexProviders({} as any);
    expect(result).toEqual({ ran: ['first', 'second'], failed: [] });
    expect(calls).toEqual(['first-v2', 'second']);
  });

  it('runs every provider once with the database, in insertion order', async () => {
    const db = { marker: 'db' } as any;
    const seen: Array<{ name: string; db: unknown }> = [];

    registerIndexProvider('one', async (passed) => {
      seen.push({ name: 'one', db: passed });
    });
    registerIndexProvider('two', async (passed) => {
      seen.push({ name: 'two', db: passed });
    });

    const result = await runRegisteredIndexProviders(db);

    expect(result).toEqual({ ran: ['one', 'two'], failed: [] });
    expect(seen).toEqual([
      { name: 'one', db },
      { name: 'two', db },
    ]);
  });

  it('catches a throwing provider, reports it, and continues with the rest', async () => {
    const calls: string[] = [];
    const db = {} as any;

    registerIndexProvider('before', async () => {
      calls.push('before');
    });
    registerIndexProvider('broken', async () => {
      throw new Error('index build exploded');
    });
    registerIndexProvider('after', async () => {
      calls.push('after');
    });

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof runRegisteredIndexProviders>>;
    try {
      result = await runRegisteredIndexProviders(db);
    } finally {
      quiet.mockRestore();
    }

    expect(calls).toEqual(['before', 'after']);
    expect(result!.ran).toEqual(['before', 'after']);
    expect(result!.failed).toEqual([{ name: 'broken', error: 'index build exploded' }]);
  });

  it('stringifies a non-Error throw and never rejects', async () => {
    const db = {} as any;
    registerIndexProvider('weird', async () => {
      throw 'plain string failure';
    });
    registerIndexProvider('ok', async () => {});

    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    let result: Awaited<ReturnType<typeof runRegisteredIndexProviders>>;
    try {
      result = await runRegisteredIndexProviders(db);
    } finally {
      quiet.mockRestore();
    }

    expect(result!.ran).toEqual(['ok']);
    expect(result!.failed).toEqual([{ name: 'weird', error: 'plain string failure' }]);
  });

  it('clear works: removes all providers and a later run touches nothing', async () => {
    const calls: string[] = [];
    registerIndexProvider('a', async () => {
      calls.push('a');
    });
    registerIndexProvider('b', async () => {
      calls.push('b');
    });

    clearRegisteredIndexProviders();

    expect(listRegisteredIndexProviders()).toEqual([]);
    const result = await runRegisteredIndexProviders({} as any);
    expect(result).toEqual({ ran: [], failed: [] });
    expect(calls).toEqual([]);
  });
});

describe('runDatabaseMigrations invokes registered index providers', () => {
  beforeEach(() => clearRegisteredIndexProviders());
  afterEach(() => clearRegisteredIndexProviders());

  it('runs providers after index init + scope defaults and logs ran/failed counts', async () => {
    const db = new FakeDb();
    // Pre-create every declared index so validation succeeds immediately and
    // the test does not wait on IndexManager's per-index pauses.
    for (const [collectionName, definitions] of Object.entries(
      kernelIndexManagement.MEMORY_SYSTEM_INDEXES,
    )) {
      for (const definition of definitions) {
        await db.collection(collectionName).createIndex(definition.keys, definition.options);
      }
    }

    const calls: string[] = [];
    let seenDb: unknown;
    registerIndexProvider('alpha', async (passed) => {
      seenDb = passed;
      calls.push('alpha');
    });
    registerIndexProvider('broken', async () => {
      calls.push('broken');
      throw new Error('provider failed');
    });
    registerIndexProvider('omega', async () => {
      calls.push('omega');
    });

    const asDb = db.asDb();
    const logs: string[] = [];
    const spies = (['log', 'warn', 'error'] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logs.push(args.map(String).join(' '));
      }),
    );
    try {
      await kernelMigrations.runDatabaseMigrations(asDb);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }

    expect(seenDb).toBe(asDb);
    expect(calls).toEqual(['alpha', 'broken', 'omega']);
    expect(logs.join('\n')).toMatch(/Index providers: 2 ran, 1 failed/);
    expect(await db.collection('system_settings').findOne({ key: 'memory_scope' })).toMatchObject({
      mode: 'personal',
    });
  });
});

describe('legacy import shims share the kernel module instance', () => {
  it('database/connection shim re-exports the kernel platform exports', () => {
    expect(legacyConnection.get_database).toBe(kernelConnection.get_database);
    expect(legacyConnection.connect_to_mongodb).toBe(kernelConnection.connect_to_mongodb);
    expect(legacyConnection.is_database_connected).toBe(kernelConnection.is_database_connected);
    expect(legacyConnection.get_connection_error).toBe(kernelConnection.get_connection_error);
    expect(legacyConnection.get_pool_health).toBe(kernelConnection.get_pool_health);
    expect(legacyConnection.close_connection).toBe(kernelConnection.close_connection);
    expect(legacyConnection.get_client).toBe(kernelConnection.get_client);
  });

  it('database/redis-connection shim re-exports the kernel platform exports', () => {
    expect(legacyRedis.normalize_redis_url).toBe(kernelRedis.normalize_redis_url);
    expect(legacyRedis.get_redis_client).toBe(kernelRedis.get_redis_client);
    expect(legacyRedis.is_redis_healthy).toBe(kernelRedis.is_redis_healthy);
    expect(legacyRedis.close_redis_connection).toBe(kernelRedis.close_redis_connection);
    expect(legacyRedis.get_redis_status).toBe(kernelRedis.get_redis_status);
  });

  it('database/migrations shim re-exports the single runDatabaseMigrations instance', () => {
    expect(legacyMigrations.runDatabaseMigrations).toBe(kernelMigrations.runDatabaseMigrations);
  });

  it('database/index-management shim re-exports the same constants, class and initialiser', () => {
    expect(legacyIndexManagement.MEMORY_SYSTEM_INDEXES).toBe(
      kernelIndexManagement.MEMORY_SYSTEM_INDEXES,
    );
    expect(legacyIndexManagement.IndexManager).toBe(kernelIndexManagement.IndexManager);
    expect(legacyIndexManagement.initializeMemorySystemIndexes).toBe(
      kernelIndexManagement.initializeMemorySystemIndexes,
    );
  });

  it('self-model-collections shim re-exports the kernel self-model contract', () => {
    expect(legacySelfModelCollections.SELF_MODEL_COLLECTIONS).toBe(
      kernelSelfModelCollections.SELF_MODEL_COLLECTIONS,
    );
    expect(legacySelfModelCollections.AGENT_BELIEFS_UNIQUE_INDEX).toBe(
      kernelSelfModelCollections.AGENT_BELIEFS_UNIQUE_INDEX,
    );
    expect(legacySelfModelCollections.AGENT_BELIEFS_UNIQUE_KEYS).toBe(
      kernelSelfModelCollections.AGENT_BELIEFS_UNIQUE_KEYS,
    );
    expect(legacySelfModelCollections.ensureSelfModelIndexes).toBe(
      kernelSelfModelCollections.ensureSelfModelIndexes,
    );
  });

  it('dedupeAgentBeliefs is exported from the kernel module and re-exported identically by the service', () => {
    expect(typeof kernelDedupe.dedupeAgentBeliefs).toBe('function');
    expect(selfModelService.dedupeAgentBeliefs).toBe(kernelDedupe.dedupeAgentBeliefs);
  });
});

describe('kernel dedupeAgentBeliefs', () => {
  it('collapses duplicate belief keys deterministically and creates the unique index', async () => {
    const db = new FakeDb();
    const beliefs = db.collection(BELIEFS);
    beliefs.docs.push(
      {
        _id: 'low',
        user_id: 'u1',
        entity_name: 'alice',
        proposition: 'prefers brevity',
        confidence: 0.4,
        last_updated: new Date('2026-01-01T00:00:00Z'),
      },
      {
        _id: 'high',
        user_id: 'u1',
        entity_name: 'alice',
        proposition: 'prefers brevity',
        confidence: 0.9,
        last_updated: new Date('2026-01-01T00:00:00Z'),
      },
      {
        _id: 'other-identity',
        user_id: 'u2',
        entity_name: 'alice',
        proposition: 'prefers brevity',
        confidence: 0.5,
        last_updated: new Date('2026-01-01T00:00:00Z'),
      },
    );

    const lines: string[] = [];
    const result = await kernelDedupe.dedupeAgentBeliefs(db.asDb(), (message) => lines.push(message));

    expect(result).toMatchObject({
      groups_scanned: 2,
      duplicate_groups: 1,
      duplicates_found: 1,
      documents_removed: 1,
      groups_touched: 1,
      index_name: 'user_entity_proposition_unique',
      index_created: true,
      index_present: true,
      errors: [],
    });
    expect(beliefs.docs.map((doc) => doc._id).sort()).toEqual(['high', 'other-identity']);
    expect(await beliefs.indexes()).toContainEqual(
      expect.objectContaining({ name: 'user_entity_proposition_unique', unique: true }),
    );
    expect(lines.length).toBeGreaterThan(0);
  });
});
