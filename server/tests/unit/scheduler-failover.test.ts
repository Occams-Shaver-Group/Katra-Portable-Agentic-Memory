/**
 * F7.7 — standby leader re-election (found on thebrick in the multi-replica
 * staging test, 2026-12-26): a replica that starts while another holds the
 * scheduler lease stayed `held: false, reason: 'held'` forever, even after the
 * leader died and the lease key expired. The registry now arms a retry tick
 * while it is not the leader so a standby takes over once the lease expires.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const redisMock = vi.hoisted(() => ({ get_redis_client: vi.fn() }));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: redisMock.get_redis_client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

import {
  registerLoop,
  startRegisteredLoops,
  stopRegisteredLoops,
  clearRegisteredLoops,
  getLoopStatus,
  getLeaderLeaseStatus,
} from '../../src/kernel/scheduler/registry.js';

class FakeRedis {
  store = new Map<string, { value: string; ttl: number | null }>();
  setCalls = 0;
  async set(key: string, value: string, options?: { NX?: boolean; EX?: number }) {
    this.setCalls++;
    if (options?.NX && this.store.has(key)) return null;
    this.store.set(key, { value, ttl: options?.EX ?? null });
    return 'OK';
  }
  async eval(script: string, options: { keys?: string[]; arguments?: string[] }) {
    const keys = options?.keys ?? [];
    const args = options?.arguments ?? [];
    const entry = this.store.get(keys[0]);
    if (script.includes('EXPIRE')) {
      if (entry && entry.value === args[0]) {
        entry.ttl = Number(args[1]);
        return 1;
      }
      return 0;
    }
    if (script.includes('DEL')) {
      if (entry && entry.value === args[0]) {
        this.store.delete(keys[0]);
        return 1;
      }
      return 0;
    }
    throw new Error(`unexpected script: ${script}`);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('scheduler standby re-election (F7.7)', () => {
  let client: FakeRedis;
  let started: string[];
  let stopped: string[];

  beforeEach(() => {
    client = new FakeRedis();
    redisMock.get_redis_client.mockReset();
    redisMock.get_redis_client.mockResolvedValue(client);
    started = [];
    stopped = [];
    clearRegisteredLoops();
    registerLoop({
      name: 'demo',
      start: () => { started.push('demo'); },
      stop: () => { stopped.push('demo'); },
    });
  });

  afterEach(() => {
    clearRegisteredLoops();
  });

  it('a standby takes over when the leader lease expires (no restart needed)', async () => {
    client.store.set('katra:scheduler:leader', { value: 'other-replica-token', ttl: 25 });

    await startRegisteredLoops({
      leaderLease: { key: 'katra:scheduler:leader', ttlSeconds: 30, retryMs: 10, renewalMs: 5000 },
    });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: false,
      reason: 'held',
    });
    expect(getLoopStatus()).toEqual({ demo: false });
    expect(started).toEqual([]);

    // The leader dies and the lease key expires.
    client.store.delete('katra:scheduler:leader');
    await wait(60);

    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: true,
      reason: 'acquired',
    });
    expect(getLoopStatus()).toEqual({ demo: true });
    expect(started).toEqual(['demo']);
    expect(client.store.has('katra:scheduler:leader')).toBe(true);

    await stopRegisteredLoops();
    expect(stopped).toEqual(['demo']);
    expect(client.store.has('katra:scheduler:leader')).toBe(false);
  });

  it('re-acquires after an unavailable Redis at start once Redis is back', async () => {
    redisMock.get_redis_client.mockResolvedValue(null);

    await startRegisteredLoops({
      leaderLease: { key: 'katra:scheduler:leader', ttlSeconds: 30, retryMs: 10, renewalMs: 5000 },
    });
    expect(getLeaderLeaseStatus().reason).toBe('unavailable');
    expect(started).toEqual([]);

    redisMock.get_redis_client.mockResolvedValue(client);
    await wait(60);

    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: 'katra:scheduler:leader',
      held: true,
      reason: 'acquired',
    });
    expect(getLoopStatus()).toEqual({ demo: true });
    expect(started).toEqual(['demo']);
  });

  it('stopRegisteredLoops clears the retry timer while still a standby', async () => {
    client.store.set('katra:scheduler:leader', { value: 'other-replica-token', ttl: 25 });
    await startRegisteredLoops({
      leaderLease: { key: 'katra:scheduler:leader', ttlSeconds: 30, retryMs: 10, renewalMs: 5000 },
    });
    expect(getLeaderLeaseStatus().held).toBe(false);

    await stopRegisteredLoops();
    const setsBefore = client.setCalls;
    client.store.delete('katra:scheduler:leader');
    await wait(50);

    expect(client.setCalls).toBe(setsBefore);
    expect(getLoopStatus()).toEqual({ demo: false });
    expect(getLeaderLeaseStatus().held).toBe(false);
  });
});
