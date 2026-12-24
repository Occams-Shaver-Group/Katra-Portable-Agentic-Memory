/**
 * Unit tests: Memory access — ranked decay maintenance job (F3.2).
 *
 * Covers:
 *  - `MemoryDecayService` lives in the Memory Access block and the old
 *    processing path is a compatibility shim sharing one module instance;
 *  - `runMaintenance()` recomputes retrieval strength from timestamps/access
 *    counts, persists changed strengths, ranks the weakest memories ascending,
 *    supports dry runs, and survives a failing collection;
 *  - `runScheduledMaintenance()` is lease-guarded (held skips, acquired runs
 *    and releases, unavailable still runs), re-entrancy guarded, and always
 *    clears the guard / releases the lease;
 *  - `startDecayMaintenance` honours the disable flag and non-positive
 *    intervals, runs one immediate cycle, ignores double starts, and
 *    `stopDecayMaintenance` clears the timer;
 *  - `background-processor.ts` wires the scheduled cycle into start/stop.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';

const h = vi.hoisted(() => ({
  connected: true,
  db: null as any,
  tryAcquireLease: vi.fn(),
  releaseLease: vi.fn(),
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.connected,
}));

vi.mock('../../src/kernel/scheduler/leader-lease.js', () => ({
  tryAcquireLease: (...args: any[]) => h.tryAcquireLease(...args),
  releaseLease: (...args: any[]) => h.releaseLease(...args),
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { MemoryDecayService } from '../../src/services/memory/memory-decay-service.js';
import * as movedDecay from '../../src/services/memory/memory-decay-service.js';
import * as legacyDecay from '../../src/services/processing/memory-decay-service.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const service = MemoryDecayService.get_instance();

function freshDb(): FakeDb {
  const db = new FakeDb();
  h.db = db;
  h.connected = true;
  return db;
}

beforeEach(() => {
  h.tryAcquireLease.mockReset();
  h.releaseLease.mockReset();
  h.releaseLease.mockResolvedValue(true);
});

afterEach(() => {
  service.stopDecayMaintenance();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('MemoryDecayService.runMaintenance', () => {
  it('returns database_disconnected when the database is down', async () => {
    freshDb();
    h.connected = false;
    const now = new Date('2026-12-24T12:00:00.000Z');

    const report = await service.runMaintenance({ now });

    expect(report).toEqual({
      ran: false,
      reason: 'database_disconnected',
      scanned: 0,
      updated: 0,
      weakest: [],
      generated_at: now.toISOString(),
    });
  });

  it('scans both collections, persists stale strengths, and ranks the weakest ascending', async () => {
    const db = freshDb();
    const now = new Date();
    const daysAgo = (d: number) => new Date(now.getTime() - d * DAY_MS);

    // Expected strengths computed through the service itself (same call shape).
    const epOldStrength = service.computeRetrievalStrength('episodic', daysAgo(120), null, 0);
    const epRecentStrength = service.computeRetrievalStrength('episodic', daysAgo(2), daysAgo(3), 4);
    const semOldStrength = service.computeRetrievalStrength('semantic', daysAgo(60), daysAgo(45), 5);
    const semRecentStrength = service.computeRetrievalStrength('semantic', daysAgo(1), null, 0);
    const rounded = (n: number) => parseFloat(n.toFixed(4));

    const episodic = db.collection('episodic_events');
    episodic.docs.push(
      {
        _id: 'ep_old',
        id: 'ep_old',
        timestamp: daysAgo(120),
        created_at: daysAgo(120),
        access_count: 0,
        retrieval_strength: 0.9999, // stale — must be rewritten
      },
      {
        _id: 'ep_recent',
        id: 'ep_recent',
        timestamp: daysAgo(2),
        created_at: daysAgo(2),
        last_accessed_at: daysAgo(3),
        access_count: 4,
        retrieval_strength: rounded(epRecentStrength), // fresh — within 0.001
      },
    );

    const semantic = db.collection('semantic_facts');
    semantic.docs.push(
      {
        _id: 'sem_old',
        id: 'sem_old',
        created_at: daysAgo(60),
        metadata: { last_accessed_at: daysAgo(45), access_count: 5 },
        // retrieval_strength missing — must be written
      },
      {
        _id: 'sem_recent',
        id: 'sem_recent',
        created_at: daysAgo(1),
        retrieval_strength: rounded(semRecentStrength), // fresh
      },
    );

    const report = await service.runMaintenance({ now });

    expect(report.ran).toBe(true);
    expect(report.reason).toBeUndefined();
    expect(report.scanned).toBe(4);
    expect(report.updated).toBe(2);
    expect(report.generated_at).toBe(now.toISOString());

    const expected = [
      {
        collection: 'episodic_events',
        id: 'ep_old',
        memoryType: 'episodic',
        strength: rounded(epOldStrength),
        accessCount: 0,
        ageDays: 120,
      },
      {
        collection: 'semantic_facts',
        id: 'sem_old',
        memoryType: 'semantic',
        strength: rounded(semOldStrength),
        accessCount: 5,
        ageDays: 45,
      },
      {
        collection: 'episodic_events',
        id: 'ep_recent',
        memoryType: 'episodic',
        strength: rounded(epRecentStrength),
        accessCount: 4,
        ageDays: 3,
      },
      {
        collection: 'semantic_facts',
        id: 'sem_recent',
        memoryType: 'semantic',
        strength: rounded(semRecentStrength),
        accessCount: 0,
        ageDays: 1,
      },
    ].sort((a, b) => a.strength - b.strength);

    expect(report.weakest).toEqual(expected);

    // Stale/missing strengths persisted with the maintenance timestamp.
    const epOld = episodic.docs.find((d) => d._id === 'ep_old')!;
    expect(epOld.retrieval_strength).toBe(rounded(epOldStrength));
    expect(epOld.last_decay_maintenance_at).toEqual(now);

    const semOld = semantic.docs.find((d) => d._id === 'sem_old')!;
    expect(semOld.retrieval_strength).toBe(rounded(semOldStrength));
    expect(semOld.last_decay_maintenance_at).toEqual(now);

    // Fresh docs were not rewritten.
    expect(episodic.docs.find((d) => d._id === 'ep_recent')!.last_decay_maintenance_at).toBeUndefined();
    expect(semantic.docs.find((d) => d._id === 'sem_recent')!.last_decay_maintenance_at).toBeUndefined();
  });

  it('caps the ranked weakest list at the requested count and limit', async () => {
    const db = freshDb();
    const now = new Date();
    const episodic = db.collection('episodic_events');
    for (let i = 0; i < 4; i++) {
      const created = new Date(now.getTime() - (i + 1) * 30 * DAY_MS);
      episodic.docs.push({
        _id: `ep_${i}`,
        id: `ep_${i}`,
        timestamp: created,
        created_at: created,
        access_count: 0,
        retrieval_strength: null,
      });
    }

    const report = await service.runMaintenance({ now, weakest: 2 });

    expect(report.scanned).toBe(4);
    expect(report.weakest).toHaveLength(2);
    // Oldest (weakest) first, then the next weakest.
    expect(report.weakest.map((c) => c.id)).toEqual(['ep_3', 'ep_2']);
    expect(report.weakest[0].strength).toBeLessThan(report.weakest[1].strength);
  });

  it('dryRun reports weaknesses without writing anything', async () => {
    const db = freshDb();
    const now = new Date();
    const episodic = db.collection('episodic_events');
    const created = new Date(now.getTime() - 90 * DAY_MS);
    episodic.docs.push({
      _id: 'ep_dry',
      id: 'ep_dry',
      timestamp: created,
      created_at: created,
      retrieval_strength: 0.9999,
    });

    const epUpdateSpy = vi.spyOn(episodic, 'updateOne');
    const semUpdateSpy = vi.spyOn(db.collection('semantic_facts'), 'updateOne');

    const report = await service.runMaintenance({ now, dryRun: true });

    expect(report.ran).toBe(true);
    expect(report.scanned).toBe(1);
    expect(report.updated).toBe(0);
    expect(report.weakest).toHaveLength(1);
    expect(epUpdateSpy).not.toHaveBeenCalled();
    expect(semUpdateSpy).not.toHaveBeenCalled();
    expect(episodic.docs[0].retrieval_strength).toBe(0.9999);
    expect(episodic.docs[0].last_decay_maintenance_at).toBeUndefined();
  });

  it('keeps going when one collection read fails', async () => {
    const db = freshDb();
    const now = new Date();
    db.collection('episodic_events').docs.push({
      _id: 'ep_ok',
      id: 'ep_ok',
      timestamp: now,
      created_at: now,
      retrieval_strength: 1,
    });
    vi.spyOn(db.collection('semantic_facts'), 'find').mockImplementation(() => {
      throw new Error('collection unavailable');
    });

    const report = await service.runMaintenance({ now });

    expect(report.ran).toBe(true);
    expect(report.scanned).toBe(1);
    expect(report.weakest.map((c) => c.id)).toEqual(['ep_ok']);
  });
});

describe('MemoryDecayService.runScheduledMaintenance', () => {
  it('skips (returns null) when the lease is held and does not run maintenance', async () => {
    freshDb();
    h.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'held' });
    const runSpy = vi.spyOn(service, 'runMaintenance');

    const report = await service.runScheduledMaintenance();

    expect(report).toBeNull();
    expect(h.tryAcquireLease).toHaveBeenCalledWith('katra:decay-maintenance', 600);
    expect(runSpy).not.toHaveBeenCalled();
    expect(h.releaseLease).not.toHaveBeenCalled();
  });

  it('runs maintenance and releases the lease when acquired', async () => {
    const db = freshDb();
    const now = new Date();
    db.collection('episodic_events').docs.push({
      _id: 'ep_lease',
      id: 'ep_lease',
      timestamp: now,
      created_at: now,
      retrieval_strength: 1,
    });
    h.tryAcquireLease.mockResolvedValue({ acquired: true, token: 'lease-token-1' });

    const report = await service.runScheduledMaintenance();

    expect(report).not.toBeNull();
    expect(report!.ran).toBe(true);
    expect(report!.scanned).toBe(1);
    expect(h.tryAcquireLease).toHaveBeenCalledWith('katra:decay-maintenance', 600);
    expect(h.releaseLease).toHaveBeenCalledWith('katra:decay-maintenance', 'lease-token-1');
  });

  it('still runs when the lease service is unavailable (idempotent maintenance)', async () => {
    freshDb();
    h.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'unavailable' });

    const report = await service.runScheduledMaintenance();

    expect(report).not.toBeNull();
    expect(report!.ran).toBe(true);
    expect(h.releaseLease).not.toHaveBeenCalled();
  });

  it('clears the guard and releases the lease when maintenance throws', async () => {
    freshDb();
    h.tryAcquireLease.mockResolvedValue({ acquired: true, token: 'tok-err' });
    const runSpy = vi.spyOn(service, 'runMaintenance').mockRejectedValueOnce(new Error('boom'));

    const failed = await service.runScheduledMaintenance();

    expect(failed).toBeNull();
    expect(h.releaseLease).toHaveBeenCalledWith('katra:decay-maintenance', 'tok-err');

    runSpy.mockRestore();
    h.releaseLease.mockClear();
    h.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'unavailable' });
    const second = await service.runScheduledMaintenance();
    expect(second).not.toBeNull();
    expect(second!.ran).toBe(true);
  });

  it('returns null when a cycle is already running (re-entrancy guard)', async () => {
    freshDb();
    h.tryAcquireLease.mockResolvedValue({ acquired: false, reason: 'unavailable' });
    let releaseRun!: (report: any) => void;
    const gate = new Promise<any>((resolve) => {
      releaseRun = resolve;
    });
    const runSpy = vi.spyOn(service, 'runMaintenance').mockReturnValue(gate as any);

    const first = service.runScheduledMaintenance();
    const second = await service.runScheduledMaintenance();
    expect(second).toBeNull();
    expect(h.tryAcquireLease).toHaveBeenCalledTimes(1);

    releaseRun({ ran: true, scanned: 0, updated: 0, weakest: [], generated_at: new Date().toISOString() });
    const firstReport = await first;
    expect(firstReport?.ran).toBe(true);
    runSpy.mockRestore();
  });
});

describe('MemoryDecayService scheduled lifecycle', () => {
  it('is disabled by KATRA_DISABLE_DECAY_MAINTENANCE=1 or =true', () => {
    const setSpy = vi.spyOn(globalThis as any, 'setInterval').mockReturnValue(111 as any);
    const runSpy = vi.spyOn(service, 'runScheduledMaintenance').mockResolvedValue(null);

    vi.stubEnv('KATRA_DISABLE_DECAY_MAINTENANCE', '1');
    service.startDecayMaintenance(1000);
    expect(setSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();

    vi.stubEnv('KATRA_DISABLE_DECAY_MAINTENANCE', 'true');
    service.startDecayMaintenance(1000);
    expect(setSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('treats a non-positive interval as disabled', () => {
    const setSpy = vi.spyOn(globalThis as any, 'setInterval').mockReturnValue(111 as any);
    const runSpy = vi.spyOn(service, 'runScheduledMaintenance').mockResolvedValue(null);

    service.startDecayMaintenance(0);
    service.startDecayMaintenance(-5000);

    expect(setSpy).not.toHaveBeenCalled();
    expect(runSpy).not.toHaveBeenCalled();
  });

  it('runs one immediate cycle, sets the 6h default interval, ignores double start, and stop clears the timer', () => {
    vi.stubEnv('KATRA_DECAY_MAINTENANCE_INTERVAL_MS', '');
    const setSpy = vi.spyOn(globalThis as any, 'setInterval').mockReturnValue(4242 as any);
    const clearSpy = vi.spyOn(globalThis as any, 'clearInterval').mockImplementation(() => {});
    const runSpy = vi.spyOn(service, 'runScheduledMaintenance').mockResolvedValue(null);

    service.startDecayMaintenance();

    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0][1]).toBe(21600000);

    service.startDecayMaintenance();
    expect(runSpy).toHaveBeenCalledTimes(1);
    expect(setSpy).toHaveBeenCalledTimes(1);

    service.stopDecayMaintenance();
    expect(clearSpy).toHaveBeenCalledWith(4242);
    expect(clearSpy).toHaveBeenCalledTimes(1);

    service.stopDecayMaintenance();
    expect(clearSpy).toHaveBeenCalledTimes(1);
  });

  it('uses KATRA_DECAY_MAINTENANCE_INTERVAL_MS when positive', () => {
    vi.stubEnv('KATRA_DECAY_MAINTENANCE_INTERVAL_MS', '45000');
    const setSpy = vi.spyOn(globalThis as any, 'setInterval').mockReturnValue(777 as any);
    vi.spyOn(globalThis as any, 'clearInterval').mockImplementation(() => {});
    vi.spyOn(service, 'runScheduledMaintenance').mockResolvedValue(null);

    service.startDecayMaintenance();

    expect(setSpy).toHaveBeenCalledTimes(1);
    expect(setSpy.mock.calls[0][1]).toBe(45000);
  });
});

describe('decay service relocation — source and module identity', () => {
  function readSource(relativePath: string): string {
    return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
  }

  it('background-processor starts decay maintenance in start() and stops it in stop()', () => {
    const src = readSource('services/processing/background-processor.ts');

    const startIdx = src.indexOf('start(intervalMs');
    const sweepIdx = src.indexOf('async sweepMissionTriggers');
    expect(startIdx).toBeGreaterThan(-1);
    expect(sweepIdx).toBeGreaterThan(startIdx);
    expect(src.slice(startIdx, sweepIdx)).toContain(
      'MemoryDecayService.get_instance().startDecayMaintenance()',
    );

    const stopIdx = src.indexOf('stop(): void');
    const processIdx = src.indexOf('async processUnprocessedEvents');
    expect(stopIdx).toBeGreaterThan(-1);
    expect(processIdx).toBeGreaterThan(stopIdx);
    expect(src.slice(stopIdx, processIdx)).toContain(
      'MemoryDecayService.get_instance().stopDecayMaintenance()',
    );
  });

  it('memory-manager imports the Memory Access implementation', () => {
    const src = readSource('services/memory/memory-manager.ts');
    expect(src).toContain("from './memory-decay-service.js'");
    expect(src).not.toContain('processing/memory-decay-service.js');
  });

  it('the old processing path is a compatibility shim', () => {
    const src = readSource('services/processing/memory-decay-service.ts');
    expect(src).toContain("export * from '../memory/memory-decay-service.js';");
  });

  it('the same class and singleton are reachable from both paths', () => {
    expect(legacyDecay.MemoryDecayService).toBe(movedDecay.MemoryDecayService);
    expect(legacyDecay.MemoryDecayService.get_instance()).toBe(
      movedDecay.MemoryDecayService.get_instance(),
    );
  });
});
