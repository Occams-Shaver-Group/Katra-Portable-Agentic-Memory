/**
 * Unit tests — F6.7 scheduler leader election + multi-replica lock.
 *
 * Covers:
 *  - registry without `leaderLease`: unchanged behaviour, Redis never touched,
 *    leader status unconfigured;
 *  - acquiring the leader lease starts loops; a held lease or unavailable Redis
 *    starts nothing (fail-closed, truthful status); the kill switch is honoured
 *    before any Redis call;
 *  - renewal keeps the lease; losing leadership stops the loops and clears the
 *    timer; stop releases the lease and clears the timer; clear resets state;
 *  - the lease layer itself: concurrent acquires on one key yield exactly one
 *    winner, the loser cannot release or renew the winner's lease, and release
 *    lets the next acquire succeed.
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

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: redisMock.get_redis_client,
  is_redis_healthy: async () => false,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: false }),
  normalize_redis_url: () => undefined,
}));

import {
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
  getLeaderLeaseStatus,
} from '../../src/kernel/scheduler/registry.js';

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

const LEADER_KEY = 'katra:scheduler:leader';
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('scheduler registry leader election (F6.7)', () => {
  const ORIGINAL_DISABLE = process.env.KATRA_DISABLE_SCHEDULERS;

  beforeEach(() => {
    clearRegisteredLoops();
    delete process.env.KATRA_DISABLE_SCHEDULERS;
    redisMock.get_redis_client.mockReset();
  });

  afterEach(() => {
    clearRegisteredLoops();
    if (ORIGINAL_DISABLE === undefined) delete process.env.KATRA_DISABLE_SCHEDULERS;
    else process.env.KATRA_DISABLE_SCHEDULERS = ORIGINAL_DISABLE;
  });

  it('no leaderLease keeps existing behaviour and never touches Redis', async () => {
    const started: string[] = [];
    registerLoop({ name: 'a', start: () => started.push('a'), stop: vi.fn() });
    registerLoop({ name: 'b', start: () => started.push('b'), stop: vi.fn() });

    const status = await startRegisteredLoops();

    expect(started).toEqual(['a', 'b']);
    expect(status).toEqual({ a: true, b: true });
    expect(redisMock.get_redis_client).not.toHaveBeenCalled();
    expect(getLeaderLeaseStatus()).toEqual({
      configured: false,
      key: null,
      held: false,
      reason: null,
    });
  });

  it('acquires the lease and starts loops in registration order', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);
    const order: string[] = [];

    registerLoop({
      name: 'first',
      start: () => {
        order.push('first');
      },
      stop: vi.fn(),
    });
    registerLoop({
      name: 'second',
      start: async () => {
        await Promise.resolve();
        order.push('second');
      },
      stop: vi.fn(),
    });

    const status = await startRegisteredLoops({
      leaderLease: { key: LEADER_KEY, ttlSeconds: 30, renewalMs: 20 },
    });

    expect(order).toEqual(['first', 'second']);
    expect(status).toEqual({ first: true, second: true });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: true,
      reason: 'acquired',
    });

    const entry = client.store.get(LEADER_KEY);
    expect(entry).toBeDefined();
    expect(entry!.value.length).toBeGreaterThan(0);
    expect(entry!.ttl).toBe(30);
    expect(client.setCalls).toHaveLength(1);
    expect(client.setCalls[0]).toMatchObject({
      key: LEADER_KEY,
      options: { NX: true, EX: 30 },
    });
    expect(client.setCalls[0].value).toBe(entry!.value);

    // Already holding the lease: start is idempotent, no second acquire.
    await startRegisteredLoops({ leaderLease: { key: LEADER_KEY, ttlSeconds: 30 } });
    expect(client.setCalls).toHaveLength(1);
    expect(order).toEqual(['first', 'second']);
  });

  it('second replica does not start loops when another instance holds the lease', async () => {
    const client = new FakeRedisClient();
    client.store.set(LEADER_KEY, { value: 'other-replica-token', ttl: 30 });
    redisMock.get_redis_client.mockResolvedValue(client);
    const start = vi.fn();
    registerLoop({ name: 'loop', start, stop: vi.fn() });

    const status = await startRegisteredLoops({ leaderLease: { key: LEADER_KEY } });

    expect(start).not.toHaveBeenCalled();
    expect(status).toEqual({ loop: false });
    expect(getLoopStatus()).toEqual({ loop: false });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'held',
    });
    expect(client.setCalls).toHaveLength(1);
    expect(client.setCalls[0].options).toMatchObject({ NX: true, EX: 600 });
    expect(client.store.get(LEADER_KEY)?.value).toBe('other-replica-token');
  });

  it('fails closed when Redis is unavailable (null client or connection rejection)', async () => {
    redisMock.get_redis_client.mockResolvedValue(null);
    const start1 = vi.fn();
    registerLoop({ name: 'loop1', start: start1, stop: vi.fn() });

    const status1 = await startRegisteredLoops({ leaderLease: { key: LEADER_KEY } });

    expect(start1).not.toHaveBeenCalled();
    expect(status1).toEqual({ loop1: false });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'unavailable',
    });

    clearRegisteredLoops();
    redisMock.get_redis_client.mockRejectedValue(new Error('connection refused'));
    const start2 = vi.fn();
    registerLoop({ name: 'loop2', start: start2, stop: vi.fn() });

    const status2 = await startRegisteredLoops({ leaderLease: { key: LEADER_KEY } });

    expect(start2).not.toHaveBeenCalled();
    expect(status2).toEqual({ loop2: false });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'unavailable',
    });
  });

  it('honours the kill switch before any Redis call', async () => {
    process.env.KATRA_DISABLE_SCHEDULERS = '1';
    const start = vi.fn();
    registerLoop({ name: 'loop', start, stop: vi.fn() });

    const status = await startRegisteredLoops({ leaderLease: { key: LEADER_KEY } });

    expect(start).not.toHaveBeenCalled();
    expect(status).toEqual({ loop: false });
    expect(redisMock.get_redis_client).not.toHaveBeenCalled();
    expect(getLeaderLeaseStatus()).toEqual({
      configured: false,
      key: null,
      held: false,
      reason: null,
    });
  });

  it('renews the lease and stops loops when leadership is lost', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);
    const stop = vi.fn();
    registerLoop({ name: 'loop', start: vi.fn(), stop });

    await startRegisteredLoops({
      leaderLease: { key: LEADER_KEY, ttlSeconds: 30, renewalMs: 15 },
    });
    const token = client.store.get(LEADER_KEY)!.value;

    await wait(60);
    expect(client.evalCalls.length).toBeGreaterThanOrEqual(1);
    expect(client.store.get(LEADER_KEY)?.value).toBe(token);
    expect(client.store.get(LEADER_KEY)?.ttl).toBe(30);
    expect(
      client.evalCalls.every(
        (call) =>
          call.keys[0] === LEADER_KEY &&
          call.arguments[0] === token &&
          call.arguments[1] === '30',
      ),
    ).toBe(true);
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: true,
      reason: 'acquired',
    });
    expect(getLoopStatus()).toEqual({ loop: true });

    // Another replica takes the key: our next renew compares tokens and loses.
    client.store.set(LEADER_KEY, { value: 'other-replica-token', ttl: 30 });
    await wait(60);

    expect(stop).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toEqual({ loop: false });
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'lost',
    });

    const evalsAfterLoss = client.evalCalls.length;
    await wait(50);
    expect(client.evalCalls.length).toBe(evalsAfterLoss);
  });

  it('stop releases the lease and clears the renewal timer', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);
    const stop = vi.fn();
    registerLoop({ name: 'loop', start: vi.fn(), stop });

    await startRegisteredLoops({
      leaderLease: { key: LEADER_KEY, ttlSeconds: 30, renewalMs: 15 },
    });
    const token = client.store.get(LEADER_KEY)!.value;

    await stopRegisteredLoops();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(getLoopStatus()).toEqual({ loop: false });
    expect(client.store.has(LEADER_KEY)).toBe(false);
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'released',
    });
    const releaseCall = client.evalCalls.at(-1);
    expect(releaseCall?.keys).toEqual([LEADER_KEY]);
    expect(releaseCall?.arguments).toEqual([token]);

    const evalsAfterStop = client.evalCalls.length;
    await wait(50);
    expect(client.evalCalls.length).toBe(evalsAfterStop);

    // Idempotent: a second stop does not re-stop loops or re-release.
    await stopRegisteredLoops();
    expect(stop).toHaveBeenCalledTimes(1);
    expect(client.evalCalls.length).toBe(evalsAfterStop);
    expect(getLeaderLeaseStatus()).toEqual({
      configured: true,
      key: LEADER_KEY,
      held: false,
      reason: 'released',
    });
  });

  it('multi-replica lock: one concurrent winner; loser cannot release or renew', async () => {
    const client = new FakeRedisClient();
    redisMock.get_redis_client.mockResolvedValue(client);

    const results = await Promise.all([
      tryAcquireLease('lock:multi', 30),
      tryAcquireLease('lock:multi', 30),
    ]);
    const winners = results.filter((r) => r.acquired);
    const losers = results.filter((r) => !r.acquired);

    expect(winners).toHaveLength(1);
    expect(losers).toEqual([{ acquired: false, reason: 'held' }]);
    if (!winners[0].acquired) throw new Error('expected a winner');
    const winnerToken = winners[0].token;

    // While the winner holds, another acquire is held.
    expect(await tryAcquireLease('lock:multi', 30)).toEqual({
      acquired: false,
      reason: 'held',
    });

    // The loser cannot release or renew the winner's lease.
    expect(await releaseLease('lock:multi', 'wrong-token')).toBe(false);
    expect(await renewLease('lock:multi', 'wrong-token', 30)).toBe(false);
    expect(client.store.get('lock:multi')?.value).toBe(winnerToken);
    expect(client.store.get('lock:multi')?.ttl).toBe(30);

    // Releasing with the winner token lets the next acquire succeed.
    expect(await releaseLease('lock:multi', winnerToken)).toBe(true);
    expect(client.store.has('lock:multi')).toBe(false);
    const next = await tryAcquireLease('lock:multi', 30);
    expect(next.acquired).toBe(true);
    if (next.acquired) {
      expect(next.token).not.toBe(winnerToken);
      expect(client.store.get('lock:multi')?.value).toBe(next.token);
    }
  });
});
