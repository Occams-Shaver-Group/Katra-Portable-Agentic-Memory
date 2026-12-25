/**
 * Unit tests: F4.9 — the unreachable MemoryConsolidator producer is gone
 * (K24 residual) while the profile type family and the consolidation bus
 * remain intact.
 *
 * Covers:
 *  - `services/memory/memory-consolidator.js` has NO runtime exports (the
 *    module is types-only, so every export is erased at compile time);
 *  - `query-orchestration-service.ts` no longer imports the dead module;
 *  - the consolidation output bus still accepts a typed profile, delivers it
 *    to subscribers, and records it as `lastProfile` / `lastRun`.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi } from 'vitest';
import {
  consolidationOutputBus,
  type ConsolidationProfile,
} from '../../src/services/infrastructure/consolidation-output-bus.js';
import type { UserMemoryProfile } from '../../src/services/memory/memory-consolidator.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(HERE, '../..');

function makeProfile(overrides: Partial<UserMemoryProfile> = {}): UserMemoryProfile {
  return {
    userId: 'user-f49',
    profileCreated: new Date('2026-01-01T00:00:00Z'),
    lastUpdated: new Date('2026-01-02T00:00:00Z'),
    totalSessions: 2,
    totalMessages: 6,
    avgSessionLength: 3,
    preferredTopics: [],
    communicationStyle: {
      formalityLevel: 0.5,
      technicalDepth: 0.5,
      questionFrequency: 0.2,
      avgMessageLength: 40,
      preferredResponseLength: 'brief',
      commonPhrases: [],
    },
    expertiseAreas: [],
    interestAreas: [],
    keyEntities: [],
    activityPatterns: [],
    knowledgeEvolution: [],
    memoryStats: {
      totalEpisodicEvents: 6,
      totalSemanticFacts: 1,
      totalKnowledgeNodes: 2,
      averageSessionQuality: 0.7,
      memoryRetentionRate: 0.8,
      crossSessionConnections: 1,
    },
    ...overrides,
  };
}

describe('F4.9 — MemoryConsolidator dead code removal', () => {
  it('memory-consolidator module exposes no runtime exports (types only)', async () => {
    const mod = await import('../../src/services/memory/memory-consolidator.js');
    expect(Object.keys(mod)).toEqual([]);
  });

  it('query-orchestration-service.ts no longer imports memory-consolidator', () => {
    const source = readFileSync(
      path.join(SERVER_ROOT, 'src/services/infrastructure/query-orchestration-service.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/memory-consolidator/);
    expect(source).not.toMatch(/memoryConsolidator/);
  });

  it('consolidation bus delivers a typed profile to subscribers and records lastProfile', async () => {
    const received: ConsolidationProfile[] = [];
    const subscriber = vi.fn((profile: ConsolidationProfile) => {
      received.push(profile);
    });
    const before = consolidationOutputBus.subscriberCount();
    consolidationOutputBus.onConsolidationComplete(subscriber);
    expect(consolidationOutputBus.subscriberCount()).toBe(before + 1);

    const profile: ConsolidationProfile = makeProfile({
      __sleep_consolidation: {
        period: 'daily',
        narrative: 'A quiet day.',
      },
    });

    const beforePublish = Date.now();
    await consolidationOutputBus.publish(profile);

    expect(subscriber).toHaveBeenCalledTimes(1);
    expect(received).toHaveLength(1);
    expect(received[0]).toBe(profile);
    expect(consolidationOutputBus.getLastProfile()).toBe(profile);
    const lastRun = consolidationOutputBus.getLastRun();
    expect(lastRun).toBeInstanceOf(Date);
    expect(lastRun!.getTime()).toBeGreaterThanOrEqual(beforePublish);
  });
});
