/**
 * Unit tests: Memory Access outcome port + composition adapter registry (F3.3).
 *
 * Covers:
 *  - source boundaries: Working Memory no longer imports the processing
 *    DecisionActionService and routes eviction outcomes through the port; the
 *    composition adapter wires the real service; bootstrap registers the ports;
 *  - behaviour: the working-memory service calls the registered port for
 *    eviction outcomes (regret and capacity-eviction paths); the composition
 *    adapter forwards to DecisionActionService.recordOutcome with the same
 *    arguments; reset restores the no-op default.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({
  redis: {
    get: vi.fn(),
    del: vi.fn(),
    zAdd: vi.fn(),
    zCard: vi.fn(),
    zRange: vi.fn(),
    setEx: vi.fn(),
    zRemRangeByRank: vi.fn(),
    expire: vi.fn(),
  },
  recordOutcome: vi.fn(),
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => h.redis,
  is_redis_healthy: async () => true,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => {
    throw new Error('unexpected database access in port test');
  },
  is_database_connected: () => false,
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: {
    get_instance: () => ({ recordOutcome: h.recordOutcome }),
  },
}));

import { working_memory_service } from '../../src/services/memory/working-memory-service.js';
import {
  getWorkingMemoryOutcomePort,
  resetWorkingMemoryOutcomePort,
  setWorkingMemoryOutcomePort,
} from '../../src/services/memory/working-memory-outcome-port.js';
import { registerMemoryPorts } from '../../src/composition/adapters/memory-ports.js';

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

beforeEach(() => {
  vi.clearAllMocks();
  resetWorkingMemoryOutcomePort();
  h.redis.get.mockResolvedValue(null);
  h.redis.del.mockResolvedValue(1);
  h.redis.zAdd.mockResolvedValue(1);
  h.redis.zCard.mockResolvedValue(0);
  h.redis.zRange.mockResolvedValue([]);
  h.redis.setEx.mockResolvedValue('OK');
  h.redis.zRemRangeByRank.mockResolvedValue(0);
  h.redis.expire.mockResolvedValue(true);
});

afterEach(() => {
  resetWorkingMemoryOutcomePort();
});

describe('memory access ports — source boundaries', () => {
  it('working-memory-service uses the outcome port and not decision-action-service', () => {
    const src = readSource('services/memory/working-memory-service.ts');
    expect(src).not.toContain('decision-action-service');
    expect(src).not.toContain('DecisionActionService');
    expect(src).toContain("from './working-memory-outcome-port.js'");
    expect(src).toContain('getWorkingMemoryOutcomePort()');
    expect(src.match(/wm_eviction:/g)?.length).toBe(2);
    expect(src.match(/recordEvictionOutcome\(/g)?.length).toBe(2);
  });

  it('composition adapters wire the real DecisionActionService through the port', () => {
    const src = readSource('composition/adapters/memory-ports.ts');
    expect(src).toContain("from '../../services/processing/decision-action-service.js'");
    expect(src).toContain('DecisionActionService');
    expect(src).toContain('setWorkingMemoryOutcomePort');
    expect(src).toContain('recordEvictionOutcome');
  });

  it('bootstrap imports and calls registerMemoryPorts()', () => {
    const src = readSource('composition/bootstrap.ts');
    expect(src).toContain("from './adapters/memory-ports.js'");
    expect(src).toContain('registerMemoryPorts();');
  });
});

describe('working-memory outcome port — behaviour', () => {
  it('detectRegret reports the regret outcome through the port and returns true', async () => {
    const spy = vi.fn();
    setWorkingMemoryOutcomePort({ recordEvictionOutcome: spy });
    h.redis.get.mockResolvedValue(JSON.stringify({ id: 'item-1' }));
    h.redis.del.mockResolvedValue(1);

    const result = await working_memory_service.detectRegret('tenant-a', 'item-1', 'session-9');

    expect(result).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('wm_eviction:session-9', 'item-1', 0.7, 0.15);
    expect(h.redis.get).toHaveBeenCalledWith('evicted:tenant-a:item-1');
    expect(h.redis.del).toHaveBeenCalledWith('evicted:tenant-a:item-1');
  });

  it('detectRegret does not call the port when no eviction is recorded', async () => {
    const spy = vi.fn();
    setWorkingMemoryOutcomePort({ recordEvictionOutcome: spy });
    h.redis.get.mockResolvedValue(null);

    const result = await working_memory_service.detectRegret('tenant-a', 'item-1', 'session-9');

    expect(result).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(h.redis.del).not.toHaveBeenCalled();
  });

  it('addToActiveSet reports the capacity eviction outcome through the port', async () => {
    const spy = vi.fn();
    setWorkingMemoryOutcomePort({ recordEvictionOutcome: spy });
    const items = [1, 2, 3, 4, 5, 6].map((n) => ({
      id: `item-${n}`,
      content: `c${n}`,
      salience: n / 10,
      strength: 1.0,
      addedAt: 1,
      lastRehearsedAt: 1,
      tags: [],
    }));
    h.redis.zCard.mockResolvedValue(6);
    h.redis.zRange.mockResolvedValue(items.map((item) => JSON.stringify(item)));

    await working_memory_service.addToActiveSet('tenant-a', 'session-9', 'payload');

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith('wm_eviction:session-9', 'item-1', 0.7, 0.5);
  });

  it('registerMemoryPorts forwards eviction outcomes to DecisionActionService.recordOutcome', () => {
    registerMemoryPorts();

    getWorkingMemoryOutcomePort().recordEvictionOutcome('wm_eviction:s', 'i1', 0.7, 0.5);

    expect(h.recordOutcome).toHaveBeenCalledTimes(1);
    expect(h.recordOutcome).toHaveBeenCalledWith('wm_eviction:s', 'i1', 0.7, 0.5);
  });

  it('resetWorkingMemoryOutcomePort restores the no-op default', () => {
    registerMemoryPorts();
    resetWorkingMemoryOutcomePort();

    expect(() =>
      getWorkingMemoryOutcomePort().recordEvictionOutcome('wm_eviction:s', 'i1', 0.7, 0.5),
    ).not.toThrow();
    expect(h.recordOutcome).not.toHaveBeenCalled();
  });
});
