/**
 * Security rescan regression tests: admin memory-search scope collision and
 * LLM provider API key at-rest protection through the admin path.
 *
 *  - hybrid-mode buildScopeFilter returns a top-level `$or`; the keyword filter
 *    must be combined with `$and` for every collection so the keyword `$or`
 *    can never overwrite the scope predicate.
 *  - PUT /llm-config encrypts the provider key before MongoDB persistence and
 *    never writes the plaintext key to system_settings.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => {
  const scopeFilter = {
    $or: [{ user_id: 'alice' }, { shared_id: 'team-x' }],
  } as Record<string, any>;

  const FIXTURES: Record<string, any[]> = {
    episodic_events: [
      { _id: 'e1', user_id: 'alice', timestamp: new Date('2026-12-01T00:00:00Z'), content: { message: 'SECRET-MARKER alice memory' } },
      { _id: 'e2', user_id: 'bob', timestamp: new Date('2026-12-01T00:00:00Z'), content: { message: 'SECRET-MARKER bob memory' } },
      { _id: 'e3', user_id: 'charlie', shared_id: 'team-x', timestamp: new Date('2026-12-01T00:00:00Z'), content: { message: 'SECRET-MARKER shared memory' } },
    ],
  };

  const matchesFilter = (doc: any, filter: any): boolean => {
    if (!filter || Object.keys(filter).length === 0) return true;
    if (filter.$and) {
      if (!filter.$and.every((f: any) => matchesFilter(doc, f))) return false;
    }
    if (filter.$or) {
      if (!filter.$or.some((f: any) => matchesFilter(doc, f))) return false;
    }
    for (const [k, v] of Object.entries(filter)) {
      if (k === '$and' || k === '$or' || k === '$text') continue;
      const val = k.split('.').reduce((acc: any, part: string) => (acc == null ? undefined : acc[part]), doc);
      if (v && typeof v === 'object' && '$regex' in (v as any)) {
        const re = new RegExp((v as any).$regex, (v as any).$options || '');
        if (typeof val !== 'string' || !re.test(val)) return false;
      } else if (val !== v) {
        return false;
      }
    }
    return true;
  };

  const chain = (items: any[]) => ({
    sort: () => chain(items),
    limit: () => chain(items),
    toArray: async () => items,
  });

  return {
    scopeFilter,
    filters: [] as Array<{ collection: string; filter: any }>,
    settings: new Map<string, any>(),
    FIXTURES,
    matchesFilter,
    chain,
  };
});

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => {
      if (name === 'system_settings') {
        return {
          findOne: async (filter: any) => h.settings.get(filter?.key) ?? null,
          updateOne: async (filter: any, update: any, opts?: any) => {
            const key = filter?.key ?? update?.$set?.key;
            const prev = opts?.upsert ? (h.settings.get(key) ?? {}) : (h.settings.get(key) ?? {});
            h.settings.set(key, {
              ...prev,
              ...(filter?.key ? { key: filter.key } : {}),
              ...(update?.$set ?? {}),
            });
            return { acknowledged: true };
          },
        };
      }
      return {
        find: (filter: any) => {
          h.filters.push({ collection: name, filter });
          if (filter?.$text) throw new Error('text index required');
          const docs = (h.FIXTURES[name] ?? []).filter((d) => h.matchesFilter(d, filter));
          return h.chain(docs);
        },
      };
    },
  }),
  is_database_connected: () => true,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  getMemoryScope: async () => ({
    mode: 'hybrid',
    shared_id: 'team-x',
    hybrid_visible_user_ids: [],
  }),
  buildScopeFilter: async (user_id?: string) => user_id ? h.scopeFilter : h.scopeFilter,
  invalidateScopeCache: () => {},
  DEFAULT_USER_ID: 'katra',
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    isReady: false,
    searchSimilar: vi.fn(async () => []),
  },
}));

import {
  getMemorySearch,
  putLlmConfig,
} from '../../src/services/orchestration/admin-service.js';
import { get_llm_config_from_db, llmService } from '../../src/services/infrastructure/llm-service.js';

const ENV_KEYS = [
  'KATRA_LLM_CONFIG_ENCRYPTION_KEY',
  'KATRA_VAULT_MASTER_KEY',
  'KATRA_CONFIG_ENCRYPTION_KEY',
  'OPENAI_API_KEY',
];
let savedEnv: Map<string, string | undefined>;

beforeEach(() => {
  h.filters = [];
  h.settings.clear();
  savedEnv = new Map(ENV_KEYS.map((k) => [k, process.env[k]]));
  for (const k of ENV_KEYS) delete process.env[k];
});

afterEach(() => {
  for (const k of ENV_KEYS) {
    const value = savedEnv.get(k);
    if (value === undefined) delete process.env[k];
    else process.env[k] = value;
  }
  vi.restoreAllMocks();
});

describe('admin memory-search — scope filter cannot be overwritten by keyword $or', () => {
  it('combines a hybrid top-level $or scope with keyword clauses under $and', async () => {
    const res = await getMemorySearch(
      { query: 'SECRET-MARKER', collection: 'episodic', limit: '20' },
      { caller: { user_id: 'alice', trusted: false, resolved: true }, isAdmin: false },
    );

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const ids = res.body.results.map((r: any) => r._id);
    expect(ids).toContain('e1');
    expect(ids).toContain('e3');
    expect(ids).not.toContain('e2');
    expect(JSON.stringify(res.body.results)).not.toContain('bob memory');

    const keywordFilters = h.filters.filter((f) => JSON.stringify(f.filter).includes('$regex'));
    expect(keywordFilters.length).toBeGreaterThan(0);
    for (const { filter } of keywordFilters) {
      expect(filter).not.toHaveProperty('$or');
      expect(Array.isArray(filter.$and)).toBe(true);
      expect(filter.$and[0]).toEqual(h.scopeFilter);
    }
  });
});

describe('admin llm-config — provider API key is encrypted at rest', () => {
  const config = {
    provider: 'openai',
    api_key: 'sk-super-secret-provider-key',
    base_url: 'https://api.openai.com/v1',
    model: 'gpt-4o',
  };

  it('putLlmConfig never persists the plaintext key and decrypts it on read', async () => {
    process.env.KATRA_LLM_CONFIG_ENCRYPTION_KEY = 'b'.repeat(64);
    const applySpy = vi.spyOn(llmService, 'apply_config').mockReturnValue(true);

    const res = await putLlmConfig(config);

    expect(res.status).toBe(200);
    expect(res.body.config.api_key).toBe('••••••••');
    expect(applySpy).toHaveBeenCalledWith(config);

    const doc = h.settings.get('llm_config');
    expect(doc).toBeTruthy();
    expect(JSON.stringify(doc)).not.toContain(config.api_key);
    expect(doc.value.api_key).toBeUndefined();
    expect(doc.value.api_key_enc).toBeTruthy();
    expect(doc.value.api_key_storage).toBe('aes-256-gcm');

    const read = await get_llm_config_from_db();
    expect(read).toEqual(config);
  });

  it('without a server secret no plaintext key is persisted and env resolves on read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const applySpy = vi.spyOn(llmService, 'apply_config').mockReturnValue(true);
    process.env.OPENAI_API_KEY = 'env-provider-key';

    const res = await putLlmConfig(config);

    expect(res.status).toBe(200);
    expect(applySpy).toHaveBeenCalled();

    const doc = h.settings.get('llm_config');
    expect(JSON.stringify(doc)).not.toContain(config.api_key);
    expect(doc.value.api_key).toBeUndefined();
    expect(doc.value.api_key_enc).toBeUndefined();

    const read = await get_llm_config_from_db();
    expect(read?.api_key).toBe('env-provider-key');
    warn.mockRestore();
  });

  it('rejects a non-string api_key before saving or applying', async () => {
    const applySpy = vi.spyOn(llmService, 'apply_config').mockReturnValue(true);
    const res = await putLlmConfig({
      provider: 'openai',
      api_key: { $ne: null },
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    });
    expect(res.status).toBe(400);
    expect(h.settings.has('llm_config')).toBe(false);
    expect(applySpy).not.toHaveBeenCalled();
  });
});
