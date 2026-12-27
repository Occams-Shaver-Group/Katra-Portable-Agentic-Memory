/**
 * Security regression tests — memory services batch:
 *  - resolveSharedId ignores caller-supplied shared_id in shared mode
 *  - working memory persists and enforces tenant_id
 *  - episodic getSessionEvents is user-scoped
 *  - memory-manager session state upsert is ownership-scoped
 *  - skill frontmatter serialization escapes YAML values
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const state = vi.hoisted(() => ({
  db: null as any,
  redis: null as any,
  settingsDoc: null as any,
  lastFilter: null as any,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => state.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => state.db,
  close_connection: async () => {},
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => state.redis,
  is_redis_healthy: async () => Boolean(state.redis),
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => state.db,
  is_database_connected: () => true,
  connect_to_mongodb: async () => state.db,
  close_connection: async () => {},
}));

import {
  resolveSharedId,
  invalidateScopeCache,
} from '../../src/services/memory/memory-scope-service.js';
import { WorkingMemoryService } from '../../src/services/memory/working-memory-service.js';
import { EpisodicEventManager } from '../../src/services/memory/episodic-event-manager.js';
import { MemoryManager } from '../../src/services/memory/memory-manager.js';
import { SkillLoaderService } from '../../src/services/memory/skill-loader-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

function makeMemoryDb(settingsDoc: any = null) {
  return {
    collection: (name: string) => {
      if (name === 'system_settings') {
        return { findOne: async () => settingsDoc };
      }
      return {
        findOne: async () => null,
        insertOne: async () => ({ acknowledged: true }),
        updateOne: async () => ({ acknowledged: true }),
        deleteOne: async () => ({ acknowledged: true, deletedCount: 1 }),
        replaceOne: async (filter: any, doc: any, opts: any) => {
          state.lastFilter = filter;
          return { acknowledged: true, modifiedCount: 1, upsertedCount: 0 };
        },
      };
    },
  };
}

beforeEach(() => {
  state.db = makeMemoryDb();
  state.redis = null;
  state.settingsDoc = null;
  state.lastFilter = null;
  invalidateScopeCache();
});

afterEach(() => {
  invalidateScopeCache();
});

describe('resolveSharedId — shared mode ignores caller-supplied shared_id', () => {
  it('always uses the configured communal shared_id in shared mode', async () => {
    state.db = makeMemoryDb({
      key: 'memory_scope',
      mode: 'shared',
      shared_id: 'communal-team',
      hybrid_visible_user_ids: [],
    });
    invalidateScopeCache();

    await expect(resolveSharedId('attacker-team')).resolves.toBe('communal-team');
    await expect(resolveSharedId(undefined)).resolves.toBe('communal-team');
  });

  it('still honors a supplied shared_id in hybrid mode', async () => {
    state.db = makeMemoryDb({
      key: 'memory_scope',
      mode: 'hybrid',
      shared_id: 'communal-team',
      hybrid_visible_user_ids: [],
    });
    invalidateScopeCache();

    await expect(resolveSharedId('team-y')).resolves.toBe('team-y');
    await expect(resolveSharedId(undefined)).resolves.toBe('communal-team');
  });
});

describe('WorkingMemoryService — tenant_id persistence and enforcement', () => {
  it('persists tenant_id on items and denies cross-tenant retrieve/delete', async () => {
    const redisStore = new Map<string, string>();
    state.redis = {
      get: async (key: string) => redisStore.get(key) ?? null,
      setEx: async (key: string, _ttl: number, value: string) => {
        redisStore.set(key, value);
        return 'OK';
      },
      del: async (key: string) => {
        const had = redisStore.has(key);
        redisStore.delete(key);
        return had ? 1 : 0;
      },
      keys: async () => [],
      info: async () => '',
    };
    const service = new WorkingMemoryService();

    await service.store_session_context('tenant-a', 'sess-1');
    const id = await service.store('tenant-a', 'sess-1', { text: 'hello' });

    const stored = JSON.parse(redisStore.get(`wm:${id}`)!);
    expect(stored.tenant_id).toBe('tenant-a');

    await expect(service.retrieve(id, false, 'tenant-a')).resolves.toMatchObject({
      id,
      tenant_id: 'tenant-a',
    });
    await expect(service.retrieve(id, false, 'tenant-b')).resolves.toBeNull();

    // Legacy items without tenant_id fail closed when a tenant is requested.
    redisStore.set(
      'wm:legacy',
      JSON.stringify({
        id: 'legacy',
        session_id: 'sess-1',
        content: 'legacy',
        metadata: {
          created_at: new Date(),
          updated_at: new Date(),
          access_count: 0,
          last_accessed: new Date(),
        },
      }),
    );
    await expect(service.retrieve('legacy', false, 'tenant-a')).resolves.toBeNull();

    await expect(service.delete(id, 'tenant-b')).resolves.toBe(false);
    expect(redisStore.has(`wm:${id}`)).toBe(true);
    await expect(service.delete(id, 'tenant-a')).resolves.toBe(true);
    expect(redisStore.has(`wm:${id}`)).toBe(false);
  });
});

describe('EpisodicEventManager.getSessionEvents — user scoping', () => {
  it('scopes the query to the caller by default and only honors an explicit userId for trusted callers', async () => {
    state.db = {
      collection: () => ({
        find: (filter: any) => {
          state.lastFilter = filter;
          const cursor: any = {
            sort: () => cursor,
            limit: () => cursor,
            toArray: async () => [],
          };
          return cursor;
        },
      }),
    };
    const manager = new EpisodicEventManager();
    try {
      await runWithCaller({ user_id: 'alice', trusted: false }, () =>
        manager.getSessionEvents('sess-1'),
      );
      expect(state.lastFilter).toEqual({ session_id: 'sess-1', user_id: 'alice' });

      // An untrusted caller cannot name another identity's session.
      await runWithCaller({ user_id: 'alice', trusted: false }, () =>
        manager.getSessionEvents('sess-1', 5, 'bob'),
      );
      expect(state.lastFilter).toEqual({ session_id: 'sess-1', user_id: 'alice' });

      // A trusted caller explicitly naming a user is honored.
      await runWithCaller({ user_id: 'operator', trusted: true }, () =>
        manager.getSessionEvents('sess-1', 5, 'bob'),
      );
      expect(state.lastFilter).toEqual({ session_id: 'sess-1', user_id: 'bob' });
    } finally {
      manager.destroy();
    }
  });
});

describe('MemoryManager.set_session_state — ownership-scoped upsert', () => {
  it('filters replaceOne by session_id AND user_id', async () => {
    const manager = MemoryManager.get_instance();
    await manager.set_session_state('shared-session-id', 'alice', { active: true });
    expect(state.lastFilter).toEqual({ session_id: 'shared-session-id', user_id: 'alice' });
  });
});

describe('SkillLoaderService — YAML frontmatter escaping', () => {
  let dir: string;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it('quotes/escapes scalar values and prevents injected frontmatter keys', () => {
    dir = mkdtempSync(join(tmpdir(), 'katra-skill-security-'));
    const skillDir = join(dir, 'demo');
    mkdirSync(skillDir);
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: demo-skill',
        'title: Demo',
        'category: operational',
        'description: original',
        'status: observed',
        'triggers:',
        '  - alpha',
        '---',
        'Body text',
      ].join('\n'),
    );

    const loader = new (SkillLoaderService as any)(dir);
    expect(loader.load('demo-skill')).not.toBeNull();

    const updated = loader.updateSkillFrontmatter('demo-skill', {
      description: 'ok\nstatus: hacked',
      triggers: ['line1\ninjected: yes'],
      'bad\nkey': 'nope',
    });
    expect(updated).toBe(true);

    const raw = readFileSync(join(skillDir, 'SKILL.md'), 'utf-8');
    expect(raw.split('\n').filter((line) => line.startsWith('status:')).length).toBe(1);
    expect(raw).not.toMatch(/\nstatus: hacked/);
    expect(raw).not.toContain('bad');
    expect(raw).toContain('description: "ok\\nstatus: hacked"');
    expect(raw).toContain('  - "line1\\ninjected: yes"');

    loader.refresh();
    const loaded = loader.load('demo-skill');
    expect(loaded?.metadata.description).toBe('ok\nstatus: hacked');
    expect(loaded?.metadata.status).toBe('observed');
    expect(loaded?.metadata.triggers).toEqual(['line1\ninjected: yes']);
  });
});
