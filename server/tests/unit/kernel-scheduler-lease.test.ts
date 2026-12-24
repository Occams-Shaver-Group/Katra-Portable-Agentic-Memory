/**
 * Unit tests — F1.5 kernel scheduler registry + leader lease hardening.
 *
 * Covers:
 *  - kernel leader lease: random per-acquire tokens, SET NX EX, held vs
 *    unavailable, atomic compare-and-delete release, compare-and-expire renew,
 *    and Redis errors tolerated as unavailable/false.
 *  - kernel scheduler registry: registration order, per-loop enabled predicate,
 *    idempotent start, awaited + idempotent stop, global kill switch parsing
 *    ('1' / 'true') and status reporting, clear.
 *  - SleepConsolidationService heartbeat: the 30-minute heartbeat interval is
 *    stored and cleared on stop (no leaked timer).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const redisMock = vi.hoisted(() => ({
  get_redis_client: vi.fn(),
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: redisMock.get_redis_client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

const dbHolder = vi.hoisted(() => ({ db: null as any }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => dbHolder.db,
  is_database_connected: () => dbHolder.db !== null,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => null,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

import {
  DEFAULT_LEASE_TTL_SECONDS,
  tryAcquireLease,
  releaseLease,
  renewLease,
} from '../../src/kernel/scheduler/leader-lease.js';
import {
  registerLoop,
  startRegisteredLoops,
  stopRegisteredLoops,
  getLoopStatus,
  clearRegisteredLoops,
} from '../../src/kernel/scheduler/registry.js';
import { SleepConsolidationService } from '../../src/services/processing/sleep-consolidation-service.js';

class FakeRedisClient {
  store = new Map<string, { value: string; ttl: number | null }>();
  setCalls: Array<{
    key: string;
    value: string;
    options: { NX?: boolean; EX?: number } | undefined;
  }> = [];
  evalCalls: Array<{ script: string; keys: string[]; arguments: string[] }> = [];
  failSet = false;
  failEval = false;

  async set(key: string, value: string, options?: { NX?: boolean; EX?: number }) {
    if (this.failSet) throw new Error('redis down');
    this.setCalls.push({ key, value, options });
    if (options?.NX && this.store.has(key)) return null;
    this.store.set(key, { value, ttl: options?.EX ?? null });
    return 'OK';
  }

  async eval(script: string, options: { keys?: string[]; arguments?: string[] }) {
    if (this.failEval) throw new Error('redis eval down');
    const keys = options?.keys ?? [];
    const args = options?.arguments ?? [];
    this.evalCalls.push({ script, keys, arguments: args });
    const key = keys[0];
    const token = args[0];
    const entry = this.store.get(key);
    if (script.includes('EXPIRE')) {
      if (entry && entry.value === token) {
        entry.ttl = Number(args[1]);
        return 1;
      }
      return 0;
    }
    if (script.includes('DEL')) {
      if (entry && entry.value === token) {
        this.store.delete(key);
        return 1;
      }
      return 0;
    }
    throw new Error(`unexpected script: ${script}`);
  }
}

describe('kernel leader lease', () => {
  beforeEach(() => {
    redisMock.get_redis_client.mockReset();
  });

  it('DEFAULT_LEASE_TTL_SECONDS is 2x the 300 s LLM timeout', () => {
    expect(DEFAULT_LEASE_TTL_SECONDS).toBe(600);
  });

  it('acquires via SET NX EX with a random per-acquire token', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const result = await tryAcquireLease('lease:job', 45);
    expect(result.acquired).toBe(true);
    if (!result.acquired) return;

    expect(typeof result.token).toBe('string');
    expect(result.token.length).toBeGreaterThan(0);
    expect(client.setCalls).toHaveLength(1);
    expect(client.setCalls[0]).toEqual({
      key: 'lease:job',
      value: result.token,
      options: { NX: true, EX: 45 },
    });
    expect(client.store.get('lease:job')?.value).toBe(result.token);
    expect(client.store.get('lease:job')?.ttl).toBe(45);
  });

  it('produces a different token on every acquire', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const first = await tryAcquireLease('lease:a', 30);
    const second = await tryAcquireLease('lease:b', 30);
    expect(first.acquired && second.acquired).toBe(true);
    if (!first.acquired || !second.acquired) return;
    expect(first.token).not.toBe(second.token);

    // Re-acquiring the same key after release yields a fresh token too.
    expect(await releaseLease('lease:a', first.token)).toBe(true);
    const third = await tryAcquireLease('lease:a', 30);
    expect(third.acquired).toBe(true);
    if (third.acquired) expect(third.token).not.toBe(first.token);
  });

  it('reports a held lease distinctly from an unavailable Redis', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const first = await tryAcquireLease('lease:held', 30);
    expect(first.acquired).toBe(true);

    const second = await tryAcquireLease('lease:held', 30);
    expect(second).toEqual({ acquired: false, reason: 'held' });
  });

  it('maps missing client, connectivity rejection and set errors to unavailable', async () => {
    redisMock.get_redis_client.mockResolvedValue(null);
    expect(await tryAcquireLease('lease:x', 30)).toEqual({
      acquired: false,
      reason: 'unavailable',
    });

    redisMock.get_redis_client.mockRejectedValue(new Error('connection refused'));
    expect(await tryAcquireLease('lease:x', 30)).toEqual({
      acquired: false,
      reason: 'unavailable',
    });

    const client = new FakeRedisClient();
    client.failSet = true;
    redisMock.get_redis_client.mockResolvedValue(client);
    expect(await tryAcquireLease('lease:x', 30)).toEqual({
      acquired: false,
      reason: 'unavailable',
    });
  });

  it('releaseLease deletes only when the token matches (atomic compare-and-delete)', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const lease = await tryAcquireLease('lease:release', 60);
    if (!lease.acquired) throw new Error('expected lease');

    expect(await releaseLease('lease:release', 'wrong-token')).toBe(false);
    expect(client.store.get('lease:release')?.value).toBe(lease.token);

    expect(await releaseLease('lease:release', lease.token)).toBe(true);
    expect(client.store.has('lease:release')).toBe(false);
    expect(await releaseLease('lease:release', lease.token)).toBe(false);

    expect(client.evalCalls).toHaveLength(3);
    const matchingCall = client.evalCalls[1];
    expect(matchingCall.script).toContain('GET');
    expect(matchingCall.script).toContain('DEL');
    expect(matchingCall.keys).toEqual(['lease:release']);
    expect(matchingCall.arguments).toEqual([lease.token]);
  });

  it('renewLease extends only when the token matches (atomic compare-and-expire)', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const lease = await tryAcquireLease('lease:renew', 60);
    if (!lease.acquired) throw new Error('expected lease');

    expect(await renewLease('lease:renew', 'wrong-token', 120)).toBe(false);
    expect(client.store.get('lease:renew')?.ttl).toBe(60);

    expect(await renewLease('lease:renew', lease.token, 120)).toBe(true);
    expect(client.store.get('lease:renew')?.ttl).toBe(120);
    expect(client.store.get('lease:renew')?.value).toBe(lease.token);

    const matchingCall = client.evalCalls[1];
    expect(matchingCall.script).toContain('GET');
    expect(matchingCall.script).toContain('EXPIRE');
    expect(matchingCall.keys).toEqual(['lease:renew']);
    expect(matchingCall.arguments).toEqual([lease.token, '120']);
  });

  it('releaseLease and renewLease return false for unavailable Redis and Redis errors', async () => {
    redisMock.get_redis_client.mockResolvedValue(null);
    expect(await releaseLease('lease:k', 'token')).toBe(false);
    expect(await renewLease('lease:k', 'token', 60)).toBe(false);

    redisMock.get_redis_client.mockRejectedValue(new Error('down'));
    expect(await releaseLease('lease:k', 'token')).toBe(false);
    expect(await renewLease('lease:k', 'token', 60)).toBe(false);

    const client = new FakeRedisClient();
    client.failEval = true;
    redisMock.get_redis_client.mockResolvedValue(client);
    expect(await releaseLease('lease:k', 'token')).toBe(false);
    expect(await renewLease('lease:k', 'token', 60)).toBe(false);
  });
});

describe('kernel scheduler registry', () => {
  const ORIGINAL_DISABLE = process.env.KATRA_DISABLE_SCHEDULERS;

  beforeEach(() => {
    clearRegisteredLoops();
    delete process.env.KATRA_DISABLE_SCHEDULERS;
  });

  afterEach(() => {
    clearRegisteredLoops();
    if (ORIGINAL_DISABLE === undefined) delete process.env.KATRA_DISABLE_SCHEDULERS;
    else process.env.KATRA_DISABLE_SCHEDULERS = ORIGINAL_DISABLE;
  });

  it('starts enabled loops in registration order and reports status', async () => {
    const started: string[] = [];
    registerLoop({
      name: 'first',
      start: () => {
        started.push('first');
      },
      stop: () => {},
    });
    registerLoop({
      name: 'disabled',
      enabled: () => false,
      start: () => {
        started.push('disabled');
      },
      stop: () => {},
    });
    registerLoop({
      name: 'third',
      enabled: () => true,
      start: async () => {
        await Promise.resolve();
        started.push('third');
      },
      stop: () => {},
    });

    const status = await startRegisteredLoops();
    expect(started).toEqual(['first', 'third']);
    expect(status).toEqual({ first: true, disabled: false, third: true });
    expect(getLoopStatus()).toEqual({ first: true, disabled: false, third: true });
  });

  it('startRegisteredLoops is idempotent', async () => {
    const start = vi.fn();
    registerLoop({ name: 'loop', start, stop: vi.fn() });

    await startRegisteredLoops();
    await startRegisteredLoops();

    expect(start).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toEqual({ loop: true });
  });

  it('concurrent startRegisteredLoops calls start each loop once and both report started', async () => {
    const start = vi.fn(async () => {
      await Promise.resolve();
    });
    registerLoop({ name: 'loop', start, stop: vi.fn() });

    const [first, second] = await Promise.all([startRegisteredLoops(), startRegisteredLoops()]);

    expect(start).toHaveBeenCalledTimes(1);
    expect(first).toEqual({ loop: true });
    expect(second).toEqual({ loop: true });
  });

  it('stopRegisteredLoops awaits async stop hooks, calls each stop once, and is idempotent', async () => {
    const stopped: string[] = [];
    let releaseStop!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });
    const stopA = vi.fn(async () => {
      await gate;
      stopped.push('a');
    });
    const stopB = vi.fn(async () => {
      await Promise.resolve();
      stopped.push('b');
    });

    registerLoop({ name: 'a', start: () => {}, stop: stopA });
    registerLoop({ name: 'b', start: () => {}, stop: stopB });
    await startRegisteredLoops();

    const stopping = stopRegisteredLoops();
    let finished = false;
    void stopping.then(() => {
      finished = true;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    expect(stopped).toEqual([]);

    releaseStop();
    await stopping;
    expect(finished).toBe(true);
    expect(stopped).toEqual(['a', 'b']);
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toEqual({ a: false, b: false });

    await stopRegisteredLoops();
    expect(stopA).toHaveBeenCalledTimes(1);
    expect(stopB).toHaveBeenCalledTimes(1);
  });

  it('KATRA_DISABLE_SCHEDULERS=1 starts nothing and reports status', async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = '1';
    const start = vi.fn();
    registerLoop({ name: 'loop', start, stop: vi.fn() });

    const status = await startRegisteredLoops();
    expect(start).not.toHaveBeenCalled();
    expect(status).toEqual({ loop: false });
    expect(getLoopStatus()).toEqual({ loop: false });
  });

  it("KATRA_DISABLE_SCHEDULERS='true' starts nothing", async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = 'true';
    const start = vi.fn();
    registerLoop({ name: 'loop', enabled: () => true, start, stop: vi.fn() });

    await startRegisteredLoops();
    expect(start).not.toHaveBeenCalled();
  });

  it('does not treat other KATRA_DISABLE_SCHEDULERS values as disabled', async () => {
    for (const value of ['0', 'false', '']) {
      clearRegisteredLoops();
      process.env.KATRA_DISABLE_SCHEDULERS = value;
      const start = vi.fn();
      registerLoop({ name: 'loop', start, stop: vi.fn() });

      await startRegisteredLoops();
      expect(start).toHaveBeenCalledTimes(1);
      await stopRegisteredLoops();
    }
  });

  it('stopRegisteredLoops still stops running loops when the kill switch is set', async () => {
    const stop = vi.fn();
    registerLoop({ name: 'loop', start: vi.fn(), stop });

    await startRegisteredLoops();
    process.env.KATRA_DISABLE_SCHEDULERS = '1';
    await stopRegisteredLoops();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toEqual({ loop: false });
  });

  it('clearRegisteredLoops removes registrations and status', async () => {
    const stop = vi.fn();
    registerLoop({ name: 'loop', start: vi.fn(), stop });
    await startRegisteredLoops();

    clearRegisteredLoops();
    expect(getLoopStatus()).toEqual({});

    await stopRegisteredLoops();
    expect(stop).not.toHaveBeenCalled();
  });

  it('skips a loop whose enabled predicate throws without blocking later loops', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const startBroken = vi.fn();
    registerLoop({
      name: 'broken',
      enabled: () => {
        throw new Error('boom');
      },
      start: startBroken,
      stop: vi.fn(),
    });
    registerLoop({ name: 'ok', start: vi.fn(), stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(startBroken).not.toHaveBeenCalled();
    expect(status).toEqual({ broken: false, ok: true });
    errorSpy.mockRestore();
  });
});

describe('SleepConsolidationService heartbeat', () => {
  beforeEach(() => {
    dbHolder.db = {
      collection: (name: string) => {
        if (name === 'reflective_journals') {
          return { distinct: async () => [] };
        }
        return { find: () => ({ toArray: async () => [] }) };
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('stores the heartbeat interval and clears it on stop (no leaked timer)', () => {
    vi.useFakeTimers();
    // 00:30 is before the 02:00 daily check, so the immediate overdue check
    // does not kick off a consolidation run.
    vi.setSystemTime(new Date(2026, 0, 1, 0, 30, 0));

    const service = SleepConsolidationService.get_instance();
    try {
      service.schedule({
        daily: { hour: 2, minute: 0 },
        weekly: { dayOfWeek: 0, hour: 3, minute: 0 },
        monthly: { dayOfMonth: 1, hour: 4, minute: 0 },
      });

      expect((service as any).heartbeatInterval).not.toBeNull();
      expect(vi.getTimerCount()).toBeGreaterThan(0);

      service.stop();
      expect((service as any).heartbeatInterval).toBeNull();
      expect(vi.getTimerCount()).toBe(0);

      // Stopping again is a no-op and leaves no timers behind.
      expect(() => service.stop()).not.toThrow();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      service.stop();
    }
  });
});
