/**
 * Unit tests: consolidation output bus typed + consumers registered at boot
 * (F4.2 / K24).
 *
 * Covers:
 *  - the bus as a pure typed pub/sub (lastProfile / lastRun, fan-out,
 *    throwing-subscriber survival, subscriberCount);
 *  - the pure consolidationDriveInput mapper (real field names, formality
 *    buckets, knowledge evolution trend, memory stats);
 *  - registerConsolidationConsumers idempotence and the three boot-time
 *    consumers (drive, emotional context, semantic-fact summary writer);
 *  - EmotionalContextService.subscribeToConsolidationBus reading real profile
 *    fields and registering exactly one subscriber;
 *  - sleep consolidation publishing typed profiles with keyEntities populated
 *    on both the daily and batched paths, and affect consolidation running for
 *    weekly/monthly periods too.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { ConsolidationProfile } from '../../src/services/infrastructure/consolidation-output-bus.js';

const h = vi.hoisted(() => ({
  db: null as any,
  consolidate: vi.fn<(userId: string) => Promise<{ damped: boolean; baseline_moved: boolean }>>(),
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => h.db !== null,
  connect_to_mongodb: async () => h.db,
  close_connection: async () => {},
}));

vi.mock('../../src/services/processing/affect-engine.js', () => ({
  affectEngine: {
    consolidate: (userId: string) => h.consolidate(userId),
  },
  stimulusFromContent: () => null,
}));

function makeProfile(overrides: Partial<ConsolidationProfile> = {}): ConsolidationProfile {
  return {
    userId: 'user-1',
    profileCreated: new Date('2026-01-01T00:00:00Z'),
    lastUpdated: new Date('2026-01-02T00:00:00Z'),
    totalSessions: 4,
    totalMessages: 12,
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
      totalEpisodicEvents: 12,
      totalSemanticFacts: 2,
      totalKnowledgeNodes: 3,
      averageSessionQuality: 0.7,
      memoryRetentionRate: 0.8,
      crossSessionConnections: 1,
    },
    ...overrides,
  };
}

function sleepProfile(overrides: Partial<ConsolidationProfile> = {}): ConsolidationProfile {
  return makeProfile({
    communicationStyle: {
      formalityLevel: 0,
      technicalDepth: 0,
      questionFrequency: 0,
      avgMessageLength: 0,
      preferredResponseLength: 'brief',
      commonPhrases: [],
    },
    memoryStats: {
      // Real sleep-consolidation synthetic shape: legacy profile-summary
      // counters on memoryStats (as published since the first version).
      totalEvents: 9,
      totalSessions: 3,
      totalFacts: 0,
      totalNodes: 0,
      avgConfidence: 0,
      oldestMemory: new Date('2026-01-01T00:00:00Z'),
      newestMemory: new Date('2026-01-02T00:00:00Z'),
    } as unknown as ConsolidationProfile['memoryStats'],
    keyEntities: [
      {
        entityId: '',
        entityName: 'Bitcoin',
        entityType: 'concept',
        mentionCount: 0,
        relationship: 'interest',
        lastInteraction: new Date('2026-01-02T00:00:00Z'),
        contextSummary: '',
      },
    ],
    __sleep_consolidation: {
      period: 'daily',
      narrative: 'A quiet day watching the market.',
      emotionalArcs: { dominant_emotion: 'curious', intensity: 0.4, trajectory: 'stable' },
    },
    ...overrides,
  });
}

function makeFakeDb() {
  const semanticFindOneAndUpdate = vi.fn(async () => ({ acknowledged: true }));
  const reflectionUpdateOne = vi.fn(async () => ({ acknowledged: true }));
  const db = {
    collection: vi.fn((name: string) => {
      if (name === 'semantic_facts') return { findOneAndUpdate: semanticFindOneAndUpdate };
      if (name === 'reflection_nodes') return { updateOne: reflectionUpdateOne };
      return {
        updateOne: vi.fn(async () => ({ acknowledged: true })),
        find: vi.fn(() => ({ toArray: async () => [] })),
      };
    }),
  };
  return { db, semanticFindOneAndUpdate, reflectionUpdateOne };
}

beforeEach(() => {
  vi.resetModules();
  h.db = null;
  h.consolidate.mockReset();
  h.consolidate.mockResolvedValue({ damped: true, baseline_moved: false });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('ConsolidationOutputBus (typed pub/sub)', () => {
  it('publish sets lastProfile/lastRun, fans out to every subscriber, and survives a thrower', async () => {
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    expect(bus.subscriberCount()).toBe(0);

    const calls: string[] = [];
    bus.onConsolidationComplete(async (profile) => {
      calls.push(`first:${profile.userId}`);
    });
    bus.onConsolidationComplete(() => {
      throw new Error('subscriber boom');
    });
    bus.onConsolidationComplete((profile) => {
      calls.push(`last:${profile.userId}`);
    });
    expect(bus.subscriberCount()).toBe(3);

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const profile = makeProfile({ userId: 'pub-user' });
    const before = Date.now();
    await expect(bus.publish(profile)).resolves.toBeUndefined();
    const after = Date.now();

    expect(bus.getLastProfile()).toBe(profile);
    const lastRun = bus.getLastRun();
    expect(lastRun).toBeInstanceOf(Date);
    expect(lastRun!.getTime()).toBeGreaterThanOrEqual(before);
    expect(lastRun!.getTime()).toBeLessThanOrEqual(after);

    // The throwing subscriber did not stop the subscribers after it.
    expect(calls).toEqual(['first:pub-user', 'last:pub-user']);
    expect(errorSpy).toHaveBeenCalledWith(
      '[ConsolidationOutputBus] subscriber error:',
      expect.any(Error),
    );
  });
});

describe('consolidationDriveInput mapper', () => {
  it('maps real profile field names onto MotivationalEngine counts and activity', async () => {
    const { consolidationDriveInput } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );
    const profile = makeProfile({
      totalSessions: 7,
      expertiseAreas: [
        { domain: 'crypto', confidenceLevel: 0.9, evidenceCount: 2, keyTerms: [], relatedProjects: [], knowledgeDepth: 'advanced' },
        { domain: 'systems', confidenceLevel: 0.8, evidenceCount: 1, keyTerms: [], relatedProjects: [], knowledgeDepth: 'intermediate' },
      ],
      interestAreas: [
        { topic: 'markets', interestLevel: 0.8, engagementHistory: [], relatedQuestions: [], learningProgression: [] },
        { topic: 'sleep', interestLevel: 0.5, engagementHistory: [], relatedQuestions: [], learningProgression: [] },
        { topic: 'memory', interestLevel: 0.4, engagementHistory: [], relatedQuestions: [], learningProgression: [] },
      ],
      keyEntities: [
        { entityId: '', entityName: 'Bitcoin', entityType: 'concept', mentionCount: 1, relationship: 'interest', lastInteraction: new Date(), contextSummary: '' },
        { entityId: '', entityName: 'Katra', entityType: 'project', mentionCount: 1, relationship: 'project', lastInteraction: new Date(), contextSummary: '' },
      ],
    });

    const input = consolidationDriveInput(profile);
    expect(input.expertiseCount).toBe(2);
    expect(input.interestCount).toBe(3);
    expect(input.entityCount).toBe(2);
    expect(input.activityPatterns).toEqual([{ total_conversations: 7 }]);
    expect(input.knowledgeEvolution).toBeNull();
  });

  it('buckets formalityLevel into high/medium/low on communicationStyle.formality', async () => {
    const { consolidationDriveInput } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );
    const at = (formalityLevel: number) =>
      consolidationDriveInput(
        makeProfile({
          communicationStyle: {
            formalityLevel,
            technicalDepth: 0,
            questionFrequency: 0,
            avgMessageLength: 0,
            preferredResponseLength: 'brief',
            commonPhrases: [],
          },
        }),
      ).communicationStyle;

    expect(at(0.9)).toEqual({ formality: 'high' });
    expect(at(0.5)).toEqual({ formality: 'medium' });
    expect(at(0.1)).toEqual({ formality: 'low' });
    expect(at(0.3)).toEqual({ formality: 'low' });
    expect(at(0.7)).toEqual({ formality: 'medium' });
    expect(at(0.71)).toEqual({ formality: 'high' });
  });

  it('derives knowledgeEvolution as null / deepening / stable', async () => {
    const { consolidationDriveInput } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );
    const withSkills = (skillDevelopment: Array<{ skill: string; startLevel: number; currentLevel: number; evidence: string[]; milestones: Date[] }>) =>
      consolidationDriveInput(
        makeProfile({
          knowledgeEvolution: [
            {
              domain: 'crypto',
              timelineSessions: [],
              progressionPoints: [],
              skillDevelopment,
            },
          ],
        }),
      ).knowledgeEvolution;

    expect(consolidationDriveInput(makeProfile({ knowledgeEvolution: [] })).knowledgeEvolution).toBeNull();
    expect(withSkills([{ skill: 'analysis', startLevel: 0.2, currentLevel: 0.6, evidence: [], milestones: [] }]))
      .toEqual({ trend: 'deepening' });
    expect(withSkills([{ skill: 'analysis', startLevel: 0.5, currentLevel: 0.5, evidence: [], milestones: [] }]))
      .toEqual({ trend: 'stable' });
    expect(withSkills([])).toEqual({ trend: 'stable' });
  });

  it('maps memoryStats to null when absent and to a plain numeric record when present', async () => {
    const { consolidationDriveInput } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );

    const absent = makeProfile({ memoryStats: undefined as unknown as ConsolidationProfile['memoryStats'] });
    expect(consolidationDriveInput(absent).memoryStats).toBeNull();

    const legacy = consolidationDriveInput(sleepProfile()).memoryStats;
    expect(legacy).toEqual({
      totalEvents: 9,
      totalSessions: 3,
      totalFacts: 0,
      totalNodes: 0,
      avgConfidence: 0,
    });
    for (const value of Object.values(legacy!)) expect(typeof value).toBe('number');

    // Undefined / non-numeric fields are omitted; real MemoryStatistics-only
    // shapes yield an empty (but non-null) numeric record.
    const partial = makeProfile({
      memoryStats: { totalEvents: 4, avgConfidence: undefined, totalFacts: 'n/a' } as unknown as ConsolidationProfile['memoryStats'],
    });
    expect(consolidationDriveInput(partial).memoryStats).toEqual({ totalEvents: 4 });
    expect(consolidationDriveInput(makeProfile()).memoryStats).toEqual({});
  });
});

describe('registerConsolidationConsumers', () => {
  it('registers exactly three consumers once and is idempotent', async () => {
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { registerConsolidationConsumers } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );

    expect(bus.subscriberCount()).toBe(0);
    expect(await registerConsolidationConsumers()).toBe(true);
    expect(bus.subscriberCount()).toBe(3);

    // Repeated registration registers nothing and reports false.
    expect(await registerConsolidationConsumers()).toBe(false);
    expect(bus.subscriberCount()).toBe(3);
  });

  it('a published sleep profile triggers one drive update and one semantic_facts upsert, surviving a thrower', async () => {
    const fake = makeFakeDb();
    h.db = fake.db;

    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { registerConsolidationConsumers } = await import(
      '../../src/composition/adapters/consolidation-consumers.js'
    );
    const { MotivationalEngine } = await import(
      '../../src/services/processing/motivational-engine.js'
    );
    const driveSpy = vi
      .spyOn(MotivationalEngine.get_instance(), 'receiveConsolidationResult')
      .mockImplementation(() => {});

    await registerConsolidationConsumers();
    // Add a hostile subscriber AFTER registration so the three boot consumers
    // are already in place; publish must still reach them.
    bus.onConsolidationComplete(() => {
      throw new Error('hostile subscriber');
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    const profile = sleepProfile({
      expertiseAreas: [
        { domain: 'crypto', confidenceLevel: 0.9, evidenceCount: 2, keyTerms: [], relatedProjects: [], knowledgeDepth: 'advanced' },
      ],
      interestAreas: [
        { topic: 'markets', interestLevel: 0.8, engagementHistory: [], relatedQuestions: [], learningProgression: [] },
      ],
    });

    await expect(bus.publish(profile)).resolves.toBeUndefined();

    expect(errorSpy).toHaveBeenCalledWith(
      '[ConsolidationOutputBus] subscriber error:',
      expect.any(Error),
    );

    // Drive: exactly one call, mapped through consolidationDriveInput.
    expect(driveSpy).toHaveBeenCalledTimes(1);
    expect(driveSpy).toHaveBeenCalledWith({
      expertiseCount: 1,
      interestCount: 1,
      entityCount: 1,
      knowledgeEvolution: null,
      activityPatterns: [{ total_conversations: 4 }],
      communicationStyle: { formality: 'low' },
      memoryStats: {
        totalEvents: 9,
        totalSessions: 3,
        totalFacts: 0,
        totalNodes: 0,
        avgConfidence: 0,
      },
    });

    // Memory API summary writer: exactly one semantic_facts upsert.
    expect(fake.semanticFindOneAndUpdate).toHaveBeenCalledTimes(1);
    const [filter, update, options] = fake.semanticFindOneAndUpdate.mock.calls[0] as any[];
    expect(filter).toEqual({ content_hash: expect.any(String) });
    expect(options).toEqual({ upsert: true });
    expect(update.$set).toMatchObject({
      type: 'consolidation_output',
      user_id: 'user-1',
      expertise_domains: ['crypto'],
      interest_areas: ['markets'],
      top_entities: ['Bitcoin'],
      source: 'consolidation-output-bus',
      category: 'fact',
      confidence: 0.9,
      tags: ['consolidation-output', 'memory-profile', 'drive-system'],
    });
    expect(update.$set.content_hash).toBe(filter.content_hash);
    expect(update.$inc).toEqual({ extraction_count: 1 });
    expect(update.$setOnInsert).toHaveProperty('created_at');
  });

  it('writeConsolidationSummary returns quietly when the database is disconnected', async () => {
    h.db = null;
    const { writeConsolidationSummary } = await import(
      '../../src/services/memory/consolidation-summary-writer.js'
    );
    await expect(writeConsolidationSummary(sleepProfile())).resolves.toBeUndefined();
  });
});

describe('EmotionalContextService.subscribeToConsolidationBus', () => {
  it('reads real profile fields, uses formalityLevel, and registers exactly one subscriber', async () => {
    const fake = makeFakeDb();
    h.db = fake.db;
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { EmotionalContextService } = await import(
      '../../src/services/orchestration/orchestration-services.js'
    );
    const service = EmotionalContextService.get_instance();
    const updateSpy = vi.spyOn(service, 'updateEmotionalResponse').mockResolvedValue(undefined);

    await service.subscribeToConsolidationBus();
    await service.subscribeToConsolidationBus();
    expect(bus.subscriberCount()).toBe(1);

    const profile = makeProfile({
      expertiseAreas: [
        { domain: 'crypto', confidenceLevel: 0.9, evidenceCount: 2, keyTerms: [], relatedProjects: [], knowledgeDepth: 'advanced' },
      ],
      interestAreas: [
        { topic: 'markets', interestLevel: 0.8, engagementHistory: [], relatedQuestions: [], learningProgression: [] },
      ],
      keyEntities: [
        { entityId: '', entityName: 'Bitcoin', entityType: 'concept', mentionCount: 1, relationship: 'interest', lastInteraction: new Date(), contextSummary: '' },
      ],
      communicationStyle: {
        formalityLevel: 0.9,
        technicalDepth: 0.5,
        questionFrequency: 0.2,
        avgMessageLength: 40,
        preferredResponseLength: 'brief',
        commonPhrases: [],
      },
    });

    await bus.publish(profile);

    expect(updateSpy).toHaveBeenCalledTimes(3);
    for (const entity of ['crypto', 'markets', 'Bitcoin']) {
      expect(updateSpy).toHaveBeenCalledWith(entity, { emotion: 'engaged', intensity: 0.3 });
    }

    // Low formality maps to 'curious'.
    updateSpy.mockClear();
    await bus.publish(
      makeProfile({
        expertiseAreas: profile.expertiseAreas,
        interestAreas: [],
        keyEntities: [],
        communicationStyle: { ...profile.communicationStyle, formalityLevel: 0.2 },
      }),
    );
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(updateSpy).toHaveBeenCalledWith('crypto', { emotion: 'curious', intensity: 0.3 });
  });
});

describe('SleepConsolidationService', () => {
  const gathered = {
    period_start: new Date(),
    period_end: new Date(),
    event_count: 4,
    session_count: 2,
    conversation_summaries: 'conversation text',
    semantic_facts: 'fact text',
    active_entities: 'concept: Bitcoin\nconcept: Katra',
    prior_journal_narrative: null,
    unresolved_threads: [],
  };

  function stubDaily(service: any) {
    vi.spyOn(service, 'gatherData').mockResolvedValue(gathered);
    vi.spyOn(service, 'buildReflectionPrompt').mockReturnValue('prompt');
    vi.spyOn(service, 'callLLM').mockResolvedValue({
      narrative: 'A quiet day watching the market.',
      emotional_arc: { dominant_emotion: 'curious', intensity: 0.4, trajectory: 'stable' },
    });
    vi.spyOn(service, 'storeResults').mockResolvedValue({
      success: true,
      period_type: 'daily',
      period_start: new Date(),
      period_end: new Date(),
      nodes_upserted: 1,
      edges_upserted: 0,
      insights_upserted: 0,
      narrative_preview: 'A quiet day watching the market.',
    });
    vi.spyOn(service, 'recordEntityReflectionOutcomes').mockImplementation(() => {});
    vi.spyOn(service, 'persistLastRun').mockResolvedValue(undefined);
  }

  it('daily path publishes a typed profile with keyEntities and runs affect consolidation once', async () => {
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { SleepConsolidationService } = await import(
      '../../src/services/processing/sleep-consolidation-service.js'
    );
    const service = SleepConsolidationService.get_instance() as any;
    stubDaily(service);

    const publishSpy = vi.spyOn(bus, 'publish');
    const result = await service.consolidate('daily', 'user-1', { user_id: 'user-1', trusted: false });

    expect(result.success).toBe(true);
    expect(h.consolidate).toHaveBeenCalledTimes(1);
    expect(h.consolidate).toHaveBeenCalledWith('user-1');

    expect(publishSpy).toHaveBeenCalledTimes(1);
    const published = publishSpy.mock.calls[0][0] as ConsolidationProfile;
    expect(published.userId).toBe('user-1');
    expect(published.totalSessions).toBe(2);
    expect(published.totalMessages).toBe(4);
    expect(published.keyEntities.map((e) => e.entityName)).toEqual([
      'concept: Bitcoin',
      'concept: Katra',
    ]);
    expect(published.memoryStats).toMatchObject({ totalEvents: 4, totalSessions: 2 });
    expect(published.__sleep_consolidation).toMatchObject({
      period: 'daily',
      narrative: 'A quiet day watching the market.',
    });
  });

  it('daily no-activity early return publishes nothing and does not consolidate affect', async () => {
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { SleepConsolidationService } = await import(
      '../../src/services/processing/sleep-consolidation-service.js'
    );
    const service = SleepConsolidationService.get_instance() as any;
    vi.spyOn(service, 'gatherData').mockResolvedValue({
      ...gathered,
      event_count: 0,
      session_count: 0,
    });
    vi.spyOn(service, 'persistLastRun').mockResolvedValue(undefined);
    const publishSpy = vi.spyOn(bus, 'publish');

    const result = await service.consolidate('daily', 'user-1', { user_id: 'user-1', trusted: false });

    expect(result.success).toBe(true);
    expect(result.narrative_preview).toBe('No activity this period.');
    expect(publishSpy).not.toHaveBeenCalled();
    expect(h.consolidate).not.toHaveBeenCalled();
  });

  it('weekly batched path publishes distinct keyEntities and consolidates affect once', async () => {
    const { consolidationOutputBus: bus } = await import(
      '../../src/services/infrastructure/consolidation-output-bus.js'
    );
    const { SleepConsolidationService } = await import(
      '../../src/services/processing/sleep-consolidation-service.js'
    );
    const service = SleepConsolidationService.get_instance() as any;

    let batchCall = 0;
    vi.spyOn(service, 'gatherData').mockImplementation(async () => {
      batchCall += 1;
      const active =
        batchCall === 1
          ? 'concept: Alpha\nconcept: Beta'
          : batchCall === 2
            ? 'concept: Beta\nconcept: Gamma'
            : 'concept: Gamma';
      return {
        ...gathered,
        event_count: 1,
        session_count: 1,
        active_entities: active,
      };
    });
    vi.spyOn(service, 'buildReflectionPrompt').mockReturnValue('prompt');
    vi.spyOn(service, 'callLLM').mockResolvedValue({
      narrative: 'Batch narrative.',
      emotional_arc: { dominant_emotion: 'steady', intensity: 0.3, trajectory: 'stable' },
    });
    vi.spyOn(service, 'synthesizeBatches').mockResolvedValue({
      narrative: 'Weekly synthesis.',
      emotional_arc: { dominant_emotion: 'steady', intensity: 0.3, trajectory: 'stable' },
      entity_reflections: [],
      relationships: [],
      philosophical_insight: null,
      identity_delta: null,
      unresolved_threads: [],
    });
    vi.spyOn(service, 'storeResults').mockResolvedValue({
      success: true,
      period_type: 'weekly',
      period_start: new Date(),
      period_end: new Date(),
      nodes_upserted: 0,
      edges_upserted: 0,
      insights_upserted: 0,
      narrative_preview: 'Weekly synthesis.',
    });
    vi.spyOn(service, 'persistLastRun').mockResolvedValue(undefined);

    const publishSpy = vi.spyOn(bus, 'publish');
    const result = await service.consolidate('weekly', 'user-1', { user_id: 'user-1', trusted: false });

    expect(result.success).toBe(true);
    expect(h.consolidate).toHaveBeenCalledTimes(1);
    expect(h.consolidate).toHaveBeenCalledWith('user-1');

    expect(publishSpy).toHaveBeenCalledTimes(1);
    const published = publishSpy.mock.calls[0][0] as ConsolidationProfile;
    expect(published.keyEntities.map((e) => e.entityName)).toEqual([
      'concept: Alpha',
      'concept: Beta',
      'concept: Gamma',
    ]);
    expect(published.__sleep_consolidation).toMatchObject({
      period: 'weekly',
      narrative: 'Weekly synthesis.',
    });
    expect(published.memoryStats).toMatchObject({ totalEvents: batchCall, totalSessions: batchCall });
  });

  it('monthly path runs affect consolidation exactly once after the batched result', async () => {
    const { SleepConsolidationService } = await import(
      '../../src/services/processing/sleep-consolidation-service.js'
    );
    const service = SleepConsolidationService.get_instance() as any;
    const batchedResult = {
      success: true,
      period_type: 'monthly',
      period_start: new Date(),
      period_end: new Date(),
      nodes_upserted: 0,
      edges_upserted: 0,
      insights_upserted: 0,
      narrative_preview: 'Monthly synthesis.',
    };
    const batchedSpy = vi.spyOn(service, 'runBatchedConsolidation').mockResolvedValue(batchedResult);

    const result = await service.consolidate('monthly', 'user-1', { user_id: 'user-1', trusted: false });

    expect(result).toBe(batchedResult);
    expect(batchedSpy).toHaveBeenCalledTimes(1);
    expect(h.consolidate).toHaveBeenCalledTimes(1);
    expect(h.consolidate).toHaveBeenCalledWith('user-1');
  });
});
