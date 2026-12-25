/**
 * Unit tests: Mission Event Consumer — durable outbox drain (F4.4, K25).
 *
 * The mission event rail writes `mission_events` and publishes to an advisory
 * Redis channel, but nothing read the durable outbox back: no consumer, so a
 * `trigger.fired` event never woke the Autonomous Executive. These tests pin
 * the drain contract: oldest-first, idempotent, per-event waker failure
 * isolation with retry, limit bounds, non-trigger consumption, the background
 * sweep wiring, and the executive's stopped-no-op wake hook.
 */
import { describe, it, expect, afterEach, vi } from 'vitest';

// Hermetic: the advisory event rail points at a dead port and redis is disabled.
process.env.REDIS_URL = 'redis://127.0.0.1:6399';

vi.mock('redis', () => ({
  createClient: () => {
    throw new Error('redis disabled in unit tests');
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => FAKE_DB,
  is_database_connected: () => true,
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { drainMissionEvents } from '../../src/services/mission-cognition/mission-event-consumer.js';
import { BackgroundProcessor } from '../../src/services/processing/background-processor.js';
import { AutonomousExecutive } from '../../src/services/processing/autonomous-executive.js';

const FAKE_DB = new FakeDb();
const db = FAKE_DB.asDb();

const NOW = Date.parse('2026-12-25T12:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

let seeded = 0;

function seedEvent(overrides: Record<string, any> = {}): void {
  seeded += 1;
  FAKE_DB.collection('mission_events').docs.push({
    event_id: `ev_${seeded}`,
    mission_id: 'm_1',
    event_type: 'trigger.fired',
    version: 3,
    summary: '1 trigger(s) fired: mission_stalled',
    created_at: new Date(NOW - 60_000).toISOString(),
    ...overrides,
  });
}

const events = () => FAKE_DB.collection('mission_events').docs;

afterEach(() => {
  FAKE_DB.reset();
  seeded = 0;
  vi.restoreAllMocks();
});

describe('drainMissionEvents', () => {
  it('drains unconsumed trigger.fired events oldest-first, waking once per event and marking them consumed', async () => {
    // Insert out of created_at order to prove the drain sorts by created_at asc.
    seedEvent({ event_id: 'ev_late', created_at: new Date(NOW - 1_000).toISOString() });
    seedEvent({ event_id: 'ev_early', created_at: new Date(NOW - 9_000).toISOString() });
    seedEvent({ event_id: 'ev_mid', created_at: new Date(NOW - 5_000).toISOString() });

    const wake = vi.fn();
    const result = await drainMissionEvents(db, { wake, now: NOW });

    expect(result).toEqual({ scanned: 3, consumed: 3, failed: 0, errors: [] });
    expect(wake).toHaveBeenCalledTimes(3);
    expect(wake.mock.calls.map((call) => call[0].event_id)).toEqual([
      'ev_early',
      'ev_mid',
      'ev_late',
    ]);

    // Consumed events remain readable (only a marker is added, never deleted).
    expect(events()).toHaveLength(3);
    for (const doc of events()) {
      expect(doc.consumed_at).toBe(NOW_ISO);
      expect(doc.consumed_by).toBe('mission-event-consumer');
    }
  });

  it('is idempotent: a second drain consumes nothing, calls no waker, and leaves consumed_at unchanged', async () => {
    seedEvent({ event_id: 'ev_once', created_at: NOW_ISO });
    const wake = vi.fn();

    const first = await drainMissionEvents(db, { wake, now: NOW });
    expect(first).toEqual({ scanned: 1, consumed: 1, failed: 0, errors: [] });
    expect(wake).toHaveBeenCalledTimes(1);

    const second = await drainMissionEvents(db, { wake, now: NOW + 60_000 });

    expect(second).toEqual({ scanned: 0, consumed: 0, failed: 0, errors: [] });
    expect(wake).toHaveBeenCalledTimes(1);
    expect(events()[0].consumed_at).toBe(NOW_ISO);
  });

  it('consumes non-trigger event types without calling the waker', async () => {
    seedEvent({
      event_id: 'ev_delta',
      event_type: 'delta.accepted',
      summary: 'state delta accepted',
      created_at: NOW_ISO,
    });
    const wake = vi.fn();

    const result = await drainMissionEvents(db, { wake, now: NOW });

    expect(result).toEqual({ scanned: 1, consumed: 1, failed: 0, errors: [] });
    expect(wake).not.toHaveBeenCalled();
    expect(events()[0].consumed_at).toBe(NOW_ISO);
    expect(events()[0].consumed_by).toBe('mission-event-consumer');
  });

  it('consumes events without crashing when no wake callback is provided', async () => {
    seedEvent({ event_id: 'ev_a', created_at: new Date(NOW - 2_000).toISOString() });
    seedEvent({ event_id: 'ev_b', created_at: new Date(NOW - 1_000).toISOString() });

    const result = await drainMissionEvents(db, { now: NOW });

    expect(result).toEqual({ scanned: 2, consumed: 2, failed: 0, errors: [] });
    for (const doc of events()) {
      expect(doc.consumed_at).toBe(NOW_ISO);
      expect(doc.consumed_by).toBe('mission-event-consumer');
    }
  });

  it('isolates a throwing waker: the event stays unconsumed and is retried by the next drain', async () => {
    seedEvent({ event_id: 'ev_bad', created_at: new Date(NOW - 3_000).toISOString() });
    seedEvent({ event_id: 'ev_ok_1', created_at: new Date(NOW - 2_000).toISOString() });
    seedEvent({ event_id: 'ev_ok_2', created_at: new Date(NOW - 1_000).toISOString() });

    const wake = vi.fn(async (event: { event_id: string }) => {
      if (event.event_id === 'ev_bad') throw new Error('waker exploded');
    });
    const first = await drainMissionEvents(db, { wake, now: NOW });

    expect(first).toEqual({
      scanned: 3,
      consumed: 2,
      failed: 1,
      errors: [{ event_id: 'ev_bad', error: 'waker exploded' }],
    });
    // The failing event never blocked the rest of the batch.
    expect(wake.mock.calls.map((call) => call[0].event_id)).toEqual([
      'ev_bad',
      'ev_ok_1',
      'ev_ok_2',
    ]);

    const badDoc = events().find((doc) => doc.event_id === 'ev_bad')!;
    expect('consumed_at' in badDoc).toBe(false);
    expect(events().find((doc) => doc.event_id === 'ev_ok_1')!.consumed_at).toBe(NOW_ISO);
    expect(events().find((doc) => doc.event_id === 'ev_ok_2')!.consumed_at).toBe(NOW_ISO);

    // Next drain retries only the failed event, and succeeds.
    const retryWake = vi.fn(async () => {});
    const second = await drainMissionEvents(db, { wake: retryWake, now: NOW + 30_000 });

    expect(second).toEqual({ scanned: 1, consumed: 1, failed: 0, errors: [] });
    expect(retryWake).toHaveBeenCalledTimes(1);
    expect(retryWake.mock.calls[0][0].event_id).toBe('ev_bad');
    expect(events().find((doc) => doc.event_id === 'ev_bad')!.consumed_at).toBe(
      new Date(NOW + 30_000).toISOString(),
    );
  });

  it('limit caps how many events a drain processes; the next drain consumes the remainder', async () => {
    for (let i = 0; i < 3; i++) {
      seedEvent({
        event_id: `ev_${i}`,
        created_at: new Date(NOW - (3 - i) * 1_000).toISOString(),
      });
    }
    const wake = vi.fn();

    const first = await drainMissionEvents(db, { limit: 2, wake, now: NOW });

    expect(first).toEqual({ scanned: 2, consumed: 2, failed: 0, errors: [] });
    expect(wake.mock.calls.map((call) => call[0].event_id)).toEqual(['ev_0', 'ev_1']);
    expect(events().find((doc) => doc.event_id === 'ev_2')!.consumed_at).toBeUndefined();

    const second = await drainMissionEvents(db, { limit: 2, wake, now: NOW + 1_000 });

    expect(second).toEqual({ scanned: 1, consumed: 1, failed: 0, errors: [] });
    expect(wake.mock.calls.map((call) => call[0].event_id)).toEqual(['ev_0', 'ev_1', 'ev_2']);
    expect(events().every((doc) => typeof doc.consumed_at === 'string')).toBe(true);
  });

  it('caps limit at 500 and defaults to 100', async () => {
    for (let i = 0; i < 505; i++) {
      seedEvent({
        event_id: `ev_cap_${i}`,
        created_at: new Date(NOW - (505 - i) * 1_000).toISOString(),
      });
    }

    const capped = await drainMissionEvents(db, { limit: 999, now: NOW });
    expect(capped.scanned).toBe(500);
    expect(capped.consumed).toBe(500);

    const rest = await drainMissionEvents(db, { now: NOW });
    expect(rest.scanned).toBe(5);
    expect(rest.consumed).toBe(5);

    for (let i = 0; i < 105; i++) {
      seedEvent({
        event_id: `ev_default_${i}`,
        created_at: new Date(NOW + (i + 1) * 1_000).toISOString(),
      });
    }
    const defaulted = await drainMissionEvents(db, { now: NOW });
    expect(defaulted.scanned).toBe(100);
    expect(defaulted.consumed).toBe(100);
  });
});

describe('BackgroundProcessor.sweepMissionTriggers drains mission events', () => {
  it('marks a seeded trigger.fired event consumed and wakes the executive without throwing', async () => {
    seedEvent({ event_id: 'ev_sweep', created_at: NOW_ISO });
    const exec = AutonomousExecutive.get_instance();
    const requestTick = vi.spyOn(exec, 'requestTick').mockImplementation(() => {});

    const proc = BackgroundProcessor.get_instance();
    await expect(proc.sweepMissionTriggers()).resolves.toBeUndefined();

    expect(requestTick).toHaveBeenCalledTimes(1);
    expect(events()).toHaveLength(1);
    expect(events()[0].consumed_by).toBe('mission-event-consumer');
    expect(typeof events()[0].consumed_at).toBe('string');
    expect(Number.isFinite(Date.parse(events()[0].consumed_at))).toBe(true);
    // The sweep still ran and persisted its snapshot over the empty portfolio.
    expect(FAKE_DB.collection('trigger_sweeps').docs).toHaveLength(1);
  });
});

describe('AutonomousExecutive.requestTick', () => {
  it('is a no-op when stopped (never started): does not tick and does not throw', () => {
    const exec = AutonomousExecutive.get_instance();
    const tick = vi.spyOn(exec as any, 'tick');
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(() => exec.requestTick()).not.toThrow();

    expect(tick).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('requests a tick when running and swallows a tick rejection', async () => {
    const exec = AutonomousExecutive.get_instance();
    const tick = vi.spyOn(exec as any, 'tick').mockRejectedValue(new Error('tick blew up'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    // Pretend the loop is running without touching real timers.
    (exec as any).interval = {} as any;
    try {
      exec.requestTick();
      await Promise.resolve();
      await Promise.resolve();

      expect(tick).toHaveBeenCalledTimes(1);
      expect(error).toHaveBeenCalledWith('Executive tick failed:', expect.any(Error));
    } finally {
      (exec as any).interval = null;
    }
  });
});
