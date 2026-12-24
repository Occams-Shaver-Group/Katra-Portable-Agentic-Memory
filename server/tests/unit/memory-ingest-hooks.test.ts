/**
 * Unit tests: Memory Access ingest-hooks port + composition adapter wiring (F3.5).
 *
 * Covers:
 *  - source boundaries: EpisodicEventManager no longer imports affect-engine,
 *    agmt-affect-client or background-processor and routes ingest side effects
 *    through the port; the composition adapter wires the real modules;
 *  - behaviour: default hooks are silent no-ops; registered hooks are consulted
 *    by createEvent (observe, shouldPin, pinAffect, markPinned) and the
 *    debounced background trigger; reset restores the no-op; registerMemoryPorts
 *    replaces the active hooks object and forwards to the real implementations.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({
  db: null as any,
  redis: {
    set: vi.fn(async () => 'OK'),
    eval: vi.fn(async () => 1),
    publish: vi.fn(async () => 1),
  },
  pinAffectSpy: vi.fn(async () => ({ ok: true })),
  observeSpy: vi.fn(async () => null),
  getStateSpy: vi.fn(async () => ({ enabled: true, bands: {}, at: new Date().toISOString() })),
  shouldPinSpy: vi.fn(() => ({ pin: false })),
  signatureForSpy: vi.fn(() => null),
  markPinnedSpy: vi.fn(),
  stimulusFromContentSpy: vi.fn(() => null),
  processUnprocessedEventsSpy: vi.fn(),
  recordOutcomeSpy: vi.fn(),
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.db !== null,
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  get_redis_client: async () => h.redis,
  is_redis_healthy: async () => true,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: true }),
}));

vi.mock('../../src/kernel/platform/redis-connection.js', () => ({
  get_redis_client: async () => h.redis,
  is_redis_healthy: async () => true,
  close_redis_connection: async () => {},
  get_redis_status: () => ({ connected: true }),
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: {
    get_instance: () => ({ recordOutcome: h.recordOutcomeSpy }),
  },
}));

vi.mock('../../src/services/processing/affect-engine.js', () => ({
  affectEngine: {
    observe: h.observeSpy,
    getState: h.getStateSpy,
    shouldPin: h.shouldPinSpy,
    signatureFor: h.signatureForSpy,
    markPinned: h.markPinnedSpy,
  },
  stimulusFromContent: h.stimulusFromContentSpy,
}));

vi.mock('../../src/services/integration/agmt-affect-client.js', () => ({
  pinAffect: h.pinAffectSpy,
}));

vi.mock('../../src/services/processing/background-processor.js', () => ({
  backgroundProcessor: {
    processUnprocessedEvents: h.processUnprocessedEventsSpy,
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { EpisodicEventManager } from '../../src/services/memory/episodic-event-manager.js';
import {
  getMemoryIngestHooks,
  resetMemoryIngestHooks,
  setMemoryIngestHooks,
  type MemoryIngestHooks,
} from '../../src/services/memory/memory-ingest-hooks.js';
import { registerMemoryPorts } from '../../src/composition/adapters/memory-ports.js';

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

beforeEach(() => {
  vi.clearAllMocks();
  resetMemoryIngestHooks();
  h.db = new FakeDb().asDb();
  h.redis.set.mockResolvedValue('OK');
  h.redis.eval.mockResolvedValue(1);
  h.pinAffectSpy.mockResolvedValue({ ok: true });
  h.observeSpy.mockResolvedValue(null);
  h.getStateSpy.mockResolvedValue({ enabled: true, bands: {}, at: new Date().toISOString() });
  h.shouldPinSpy.mockReturnValue({ pin: false });
  h.signatureForSpy.mockReturnValue(null);
  h.stimulusFromContentSpy.mockReturnValue(null);
});

afterEach(() => {
  vi.useRealTimers();
  resetMemoryIngestHooks();
});

describe('memory ingest hooks — source boundaries', () => {
  it('episodic-event-manager routes ingest side effects through the port only', () => {
    const src = readSource('services/memory/episodic-event-manager.ts');
    expect(src).not.toContain('affect-engine');
    expect(src).not.toContain('agmt-affect-client');
    expect(src).not.toContain('background-processor');
    expect(src).toContain("from './memory-ingest-hooks.js'");
    expect(src).toContain('getMemoryIngestHooks()');
    expect(src).toContain('ingestHooks.observeAffect(');
    expect(src).toContain('ingestHooks.shouldPin(');
    expect(src).toContain('ingestHooks.pinAffect(');
    expect(src).toContain('ingestHooks.markPinned(');
    expect(src).toContain('triggerBackgroundProcessing()');
  });

  it('composition adapters wire the real affect, pin and background modules', () => {
    const src = readSource('composition/adapters/memory-ports.ts');
    expect(src).toContain("from '../../services/memory/memory-ingest-hooks.js'");
    expect(src).toContain('setMemoryIngestHooks');
    expect(src).toContain('setMemoryIngestHooks(');
    expect(src).toContain("from '../../services/processing/affect-engine.js'");
    expect(src).toContain('affectEngine');
    expect(src).toContain('stimulusFromContent');
    expect(src).toContain("from '../../services/integration/agmt-affect-client.js'");
    expect(src).toContain('pinAffect');
    expect(src).toContain("from '../../services/processing/background-processor.js'");
    expect(src).toContain('backgroundProcessor');
  });
});

describe('memory ingest hooks — default no-op port', () => {
  it('defaults to silent no-ops', async () => {
    const hooks = getMemoryIngestHooks();
    expect(await hooks.observeAffect('u1', 'hello')).toBeNull();
    expect(hooks.shouldPin({})).toEqual({ pin: false });
    expect(hooks.signatureFor({})).toBeNull();
    expect(() => hooks.markPinned({})).not.toThrow();
    expect(await hooks.pinAffect('katra:event_1', null, {})).toEqual({ ok: false, code: 'disabled' });
    expect(() => hooks.triggerBackgroundProcessing()).not.toThrow();
  });

  it('resetMemoryIngestHooks restores the no-op after a custom hook is set', async () => {
    const spy = vi.fn(async () => ({ enabled: true }));
    setMemoryIngestHooks({ ...getMemoryIngestHooks(), observeAffect: spy });
    await getMemoryIngestHooks().observeAffect('u1', 'x');
    expect(spy).toHaveBeenCalledTimes(1);

    resetMemoryIngestHooks();

    expect(await getMemoryIngestHooks().observeAffect('u1', 'x')).toBeNull();
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('memory ingest hooks — episodic ingest behaviour', () => {
  it('consults the registered hooks for observation, pinning and background processing', async () => {
    vi.useFakeTimers();
    const snapshot = {
      enabled: true,
      identity: 'u1',
      bands: { delta: 0, theta: 1, alpha_l: 1, alpha_r: 1, beta: 1, gamma: 1 },
      at: new Date('2026-12-24T10:00:00Z').toISOString(),
    };
    const signature = { bands: snapshot.bands, engine: 'test' };

    const observeAffect = vi.fn(async () => snapshot);
    const shouldPin = vi.fn(() => ({ pin: true }));
    const signatureFor = vi.fn(() => signature);
    const markPinned = vi.fn();
    const pinAffect = vi.fn(async () => ({ ok: true }));
    const triggerBackgroundProcessing = vi.fn();
    const hooks: MemoryIngestHooks = {
      observeAffect,
      shouldPin,
      signatureFor,
      markPinned,
      pinAffect,
      triggerBackgroundProcessing,
    };
    setMemoryIngestHooks(hooks);

    const manager = new EpisodicEventManager();
    try {
      const result = await manager.createEvent({
        user_id: 'u1',
        shared_id: 'team-a',
        session_id: 'session-1',
        event_type: 'user_message',
        content: { role: 'user', message: 'hello from the edge' },
      });

      expect(result.was_duplicate).toBe(false);
      expect(result.event.metadata.affect).toEqual(snapshot);
      expect(observeAffect).toHaveBeenCalledTimes(1);
      expect(observeAffect).toHaveBeenCalledWith('u1', 'hello from the edge');
      expect(shouldPin).toHaveBeenCalledWith(snapshot);
      expect(signatureFor).toHaveBeenCalledWith(snapshot);
      expect(pinAffect).toHaveBeenCalledTimes(1);
      expect(pinAffect).toHaveBeenCalledWith(
        `katra:${result.event.id}`,
        signature,
        { user_id: 'u1', shared_id: 'team-a' },
      );

      // pinAffect resolution settles on the microtask queue.
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
      expect(markPinned).toHaveBeenCalledTimes(1);
      expect(markPinned).toHaveBeenCalledWith(snapshot);

      // The debounce timer fires 5s after the event is created.
      expect(triggerBackgroundProcessing).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(5000);
      expect(triggerBackgroundProcessing).toHaveBeenCalledTimes(1);
    } finally {
      manager.destroy();
    }
  });

  it('does not pin or store affect when the engine is off', async () => {
    vi.useFakeTimers();
    const disabled = { enabled: false };
    const observeAffect = vi.fn(async () => disabled);
    const shouldPin = vi.fn(() => ({ pin: true }));
    const pinAffect = vi.fn(async () => ({ ok: true }));
    const markPinned = vi.fn();
    const triggerBackgroundProcessing = vi.fn();
    setMemoryIngestHooks({
      observeAffect,
      shouldPin,
      signatureFor: vi.fn(() => null),
      markPinned,
      pinAffect,
      triggerBackgroundProcessing,
    });

    const manager = new EpisodicEventManager();
    try {
      const result = await manager.createEvent({
        user_id: 'u2',
        session_id: 'session-2',
        event_type: 'user_message',
        content: { role: 'user', message: 'plain text, engine disabled' },
      });

      expect(result.event.metadata.affect).toBeUndefined();
      expect(shouldPin).not.toHaveBeenCalled();
      expect(pinAffect).not.toHaveBeenCalled();
      expect(markPinned).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(5000);
      expect(triggerBackgroundProcessing).toHaveBeenCalledTimes(1);
    } finally {
      manager.destroy();
    }
  });
});

describe('memory ingest hooks — composition adapter', () => {
  it('registerMemoryPorts replaces the active hooks object', () => {
    const before = getMemoryIngestHooks();
    registerMemoryPorts();
    const after = getMemoryIngestHooks();

    expect(after).not.toBe(before);
    expect(getMemoryIngestHooks()).toBe(after);

    registerMemoryPorts();
    expect(getMemoryIngestHooks()).not.toBe(after);
  });

  it('registered hooks forward to the real affect, pin and background modules', async () => {
    registerMemoryPorts();
    const hooks = getMemoryIngestHooks();

    h.stimulusFromContentSpy.mockReturnValue({ source: 'content', valence: 0.1, arousal: 0.2 });
    await hooks.observeAffect('u1', 'some text');
    expect(h.stimulusFromContentSpy).toHaveBeenCalledWith('some text');
    expect(h.observeSpy).toHaveBeenCalledWith('u1', { source: 'content', valence: 0.1, arousal: 0.2 });

    h.stimulusFromContentSpy.mockReturnValue(null);
    await hooks.observeAffect('u1', 'neutral text');
    expect(h.getStateSpy).toHaveBeenCalledWith('u1');

    const snapshot = { enabled: true, bands: {} };
    hooks.shouldPin(snapshot);
    expect(h.shouldPinSpy).toHaveBeenCalledWith(snapshot);
    hooks.signatureFor(snapshot);
    expect(h.signatureForSpy).toHaveBeenCalledWith(snapshot);
    hooks.markPinned(snapshot);
    expect(h.markPinnedSpy).toHaveBeenCalledWith(snapshot);

    const signature = { bands: { delta: 0 } };
    const pinResult = await hooks.pinAffect('katra:event_9', signature, { user_id: 'u1', shared_id: 's' });
    expect(h.pinAffectSpy).toHaveBeenCalledWith('katra:event_9', signature, { user_id: 'u1', shared_id: 's' });
    expect(pinResult).toEqual({ ok: true });

    hooks.triggerBackgroundProcessing();
    expect(h.processUnprocessedEventsSpy).toHaveBeenCalledTimes(1);
  });
});
