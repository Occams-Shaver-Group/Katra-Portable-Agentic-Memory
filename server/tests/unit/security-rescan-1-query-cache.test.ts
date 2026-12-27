import { describe, it, expect, beforeEach, vi } from 'vitest';

const h = vi.hoisted(() => ({
  tenant: undefined as { tenant_id: string; database_name: string; plan: string } | undefined,
  caller: { user_id: 'alice', trusted: false, resolved: true } as {
    user_id: string;
    trusted: boolean;
    resolved?: boolean;
  },
  redisStore: new Map<string, string>(),
  redis: {
    get: async (key: string) => h.redisStore.get(key) ?? null,
    setEx: async (key: string, _ttl: number, value: string) => {
      h.redisStore.set(key, value);
    },
  },
}));

vi.mock('../../src/kernel/tenant/tenant-context.js', () => ({
  getTenantContext: () => h.tenant,
}));

vi.mock('../../src/kernel/auth/caller-identity.js', () => ({
  getCaller: () => h.caller,
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: async () => h.redis,
  get_redis_status: () => ({ connected: true }),
}));

vi.mock('../../src/kernel/platform/connection.js', () => ({
  get_database: () => ({}),
  is_database_connected: () => false,
}));

import { DatabaseOptimizationService } from '../../src/kernel/observability/database-optimization-service.js';

const svc = new DatabaseOptimizationService();

beforeEach(() => {
  h.redisStore.clear();
  h.tenant = undefined;
  h.caller = { user_id: 'alice', trusted: false, resolved: true };
});

describe('security rescan — query cache keys are tenant- and caller-scoped', () => {
  it('does not reuse another tenant cache entry for the same query_key', async () => {
    h.tenant = { tenant_id: 'tenant-a', database_name: 'katra_a', plan: 'pro' };
    const a = await svc.cached_query('recent-facts', 'semantic_facts', async () => ['A']);

    h.tenant = { tenant_id: 'tenant-b', database_name: 'katra_b', plan: 'pro' };
    const b = await svc.cached_query('recent-facts', 'semantic_facts', async () => ['B']);

    expect(a).toEqual(['A']);
    expect(b).toEqual(['B']);
    expect(h.redisStore.size).toBe(2);
  });

  it('does not reuse another caller cache entry in the same tenant', async () => {
    h.tenant = { tenant_id: 'tenant-a', database_name: 'katra_a', plan: 'pro' };
    h.caller = { user_id: 'alice', trusted: false, resolved: true };
    const alice = await svc.cached_query('recent-facts', 'semantic_facts', async () => ['alice']);

    h.caller = { user_id: 'bob', trusted: false, resolved: true };
    const bob = await svc.cached_query('recent-facts', 'semantic_facts', async () => ['bob']);

    expect(alice).toEqual(['alice']);
    expect(bob).toEqual(['bob']);
    expect(h.redisStore.size).toBe(2);
  });

  it('still serves a cache hit for the same tenant and caller', async () => {
    h.tenant = { tenant_id: 'tenant-a', database_name: 'katra_a', plan: 'pro' };
    let calls = 0;
    const query = async () => {
      calls += 1;
      return ['cached'];
    };
    const first = await svc.cached_query('same-key', 'semantic_facts', query);
    const second = await svc.cached_query('same-key', 'semantic_facts', query);
    expect(first).toEqual(['cached']);
    expect(second).toEqual(['cached']);
    expect(calls).toBe(1);
  });

  it('separates trusted and untrusted callers with the same user_id', async () => {
    h.tenant = { tenant_id: 'tenant-a', database_name: 'katra_a', plan: 'pro' };
    h.caller = { user_id: 'katra', trusted: false, resolved: true };
    const untrusted = await svc.cached_query('stats', 'semantic_facts', async () => ['untrusted']);

    h.caller = { user_id: 'katra', trusted: true, resolved: true };
    const trusted = await svc.cached_query('stats', 'semantic_facts', async () => ['trusted']);

    expect(untrusted).toEqual(['untrusted']);
    expect(trusted).toEqual(['trusted']);
    expect(h.redisStore.size).toBe(2);
  });
});
