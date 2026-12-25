/**
 * Unit tests — F4.8: ingestion salience is persisted per identity and consumed
 * by the background processor's attention gate; the dead duplicate
 * SalienceService is gone.
 *
 * Pins the ingestion helpers in salience-service.ts (deterministic parameter
 * derivation, identity-stamped persistence, the processing-directive gate),
 * the background processor's Pass 2 wiring, and the absence of the duplicate
 * SalienceService in orchestration-services.ts.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import type { Db } from 'mongodb';

import {
  MAX_TRACE_READY_INPUTS,
  SALIENCE_INPUT_COLLECTION,
  SalienceService,
  ingestSalienceParams,
  scoreEventSalience,
  shouldUseFullExtraction,
} from '../../src/services/processing/salience-service.js';
import { validateTraceReadySalienceInput } from '../../src/types/memory.js';
import * as orchestration from '../../src/services/orchestration/orchestration-services.js';
import { FakeDb } from '../helpers/fake-mongo.js';

const NOW_MS = Date.UTC(2026, 11, 25, 12, 0, 0);

let db: FakeDb;

beforeEach(() => {
  db = new FakeDb();
  // The service is a process-wide singleton with transient meta-state; pin it
  // so tier expectations are deterministic.
  SalienceService.get_instance().setMetaState('idle');
});

function readSource(relativePath: string): string {
  return readFileSync(new URL(`../../src/${relativePath}`, import.meta.url), 'utf8');
}

describe('ingestSalienceParams — deterministic event parameter derivation', () => {
  it('maps timestamp and emotional tags to the exact salience params', () => {
    const params = ingestSalienceParams(
      {
        timestamp: new Date(NOW_MS - 3 * 60 * 60 * 1000).toISOString(),
        metadata: { emotional_tags: { arousal: 0.9, valence: 0.2 } },
      },
      NOW_MS,
    );
    expect(params).toEqual({
      hoursSinceEvent: 3,
      emotionalIntensity: 0.9,
      goalRelevance: 0,
      novelty: 0.4,
      frequencyRarity: 0.5,
      intensity: 0.2,
      confidence: 0.5,
    });
  });

  it('reads hoursSinceEvent from the event timestamp relative to the injectable nowMs', () => {
    const event = { timestamp: new Date(NOW_MS - 90 * 60 * 1000).toISOString() };
    expect(ingestSalienceParams(event, NOW_MS).hoursSinceEvent).toBeCloseTo(1.5, 6);
    expect(ingestSalienceParams(event, NOW_MS + 30 * 60 * 1000).hoursSinceEvent).toBeCloseTo(2, 6);
  });

  it('clamps future timestamps at 0 and treats absent/invalid timestamps as now', () => {
    const future = ingestSalienceParams(
      { timestamp: new Date(NOW_MS + 60 * 60 * 1000).toISOString() },
      NOW_MS,
    );
    expect(future.hoursSinceEvent).toBe(0);

    expect(ingestSalienceParams({}, NOW_MS).hoursSinceEvent).toBe(0);
    expect(ingestSalienceParams({ timestamp: 'not-a-date' }, NOW_MS).hoursSinceEvent).toBe(0);
    expect(ingestSalienceParams({ timestamp: undefined }, NOW_MS).hoursSinceEvent).toBe(0);
  });

  it('defaults arousal and valence to 0.5 and keeps the fixed constants', () => {
    const params = ingestSalienceParams({}, NOW_MS);
    expect(params.emotionalIntensity).toBe(0.5);
    expect(params.intensity).toBe(0.5);
    expect(params.goalRelevance).toBe(0);
    expect(params.novelty).toBe(0.4);
    expect(params.frequencyRarity).toBe(0.5);
    expect(params.confidence).toBe(0.5);
  });
});

describe('scoreEventSalience — identity-stamped persistence on ingestion', () => {
  it('persists one trace-ready, numbers-only row per identity, stamped for that identity only', async () => {
    const service = SalienceService.get_instance();
    const eventA = {
      timestamp: new Date(NOW_MS - 3600 * 1000).toISOString(),
      user_id: 'agent-a',
      metadata: { emotional_tags: { arousal: 0.3, valence: 0.4 } },
    };
    const eventB = {
      timestamp: new Date(NOW_MS - 7200 * 1000).toISOString(),
      user_id: 'agent-b',
      metadata: { emotional_tags: { arousal: 0.9, valence: 0.8 } },
    };

    const outA = await scoreEventSalience(db.asDb(), eventA, { nowMs: NOW_MS });
    const outB = await scoreEventSalience(db.asDb(), eventB, { nowMs: NOW_MS });

    for (const [out, event] of [[outA, eventA], [outB, eventB]] as const) {
      expect(out.persisted).toBe(true);
      expect(out.input_id).toMatch(/^sal_[0-9a-f]{16}$/);
      const expectedTier = out.result.score > 0.7 ? 'high' : out.result.score >= 0.35 ? 'medium' : 'low';
      expect(out.result.tier).toBe(expectedTier);
      expect(out.directive).toEqual(service.getProcessingDirective(out.result.tier));
      expect(out.directive.compute_embedding).toBe(out.result.tier !== 'low');
    }
    expect(outA.input_id).not.toBe(outB.input_id);

    const rows = db.collection(SALIENCE_INPUT_COLLECTION).docs as Array<Record<string, any>>;
    expect(rows).toHaveLength(2);

    const rowA = rows.find((row) => row.user_id === 'agent-a')!;
    const rowB = rows.find((row) => row.user_id === 'agent-b')!;
    expect(rowA).toBeTruthy();
    expect(rowB).toBeTruthy();

    // Each row is stamped with its own identity, never the other identity, and
    // carries no shared_id.
    expect(rowA.input_id).toBe(outA.input_id);
    expect(rowB.input_id).toBe(outB.input_id);
    expect(rowA.user_id).toBe('agent-a');
    expect(rowB.user_id).toBe('agent-b');
    expect(rowA.shared_id).toBeUndefined();
    expect(rowB.shared_id).toBeUndefined();
    expect(JSON.stringify(rowA)).not.toContain('agent-b');
    expect(JSON.stringify(rowB)).not.toContain('agent-a');

    // The row matches the computed tier/result and is numbers-only.
    expect(rowA.tier).toBe(outA.result.tier);
    expect(rowA.score).toBe(outA.result.score);
    expect(rowA.threshold).toBe(outA.result.threshold);
    expect(rowA.meta_state).toBe(outA.result.meta_state);
    for (const value of [
      ...Object.values(rowA.signals),
      ...Object.values(rowA.weights),
      rowA.score,
      rowA.threshold,
    ]) {
      expect(typeof value).toBe('number');
    }
    expect(validateTraceReadySalienceInput(rowA).valid).toBe(true);
  });

  it('stays bounded per identity on repeated ingestion calls', async () => {
    const total = MAX_TRACE_READY_INPUTS + 3;
    for (let index = 0; index < total; index += 1) {
      await scoreEventSalience(
        db.asDb(),
        {
          timestamp: new Date(NOW_MS - index * 1000).toISOString(),
          user_id: 'agent-a',
          metadata: { emotional_tags: { arousal: 0.5 + index / 1000, valence: 0.5 } },
        },
        { nowMs: NOW_MS },
      );
    }

    const rows = db.collection(SALIENCE_INPUT_COLLECTION).docs as Array<Record<string, any>>;
    const forAgentA = rows.filter((row) => row.user_id === 'agent-a');
    expect(forAgentA.length).toBeLessThanOrEqual(MAX_TRACE_READY_INPUTS);
    expect(forAgentA).toHaveLength(MAX_TRACE_READY_INPUTS);
  });

  it('returns result/directive without persisting when db is null', async () => {
    const out = await scoreEventSalience(null, {
      timestamp: new Date(NOW_MS - 3600 * 1000).toISOString(),
      user_id: 'agent-a',
      metadata: { emotional_tags: { arousal: 0.8, valence: 0.7 } },
    }, { nowMs: NOW_MS });
    expect(out.persisted).toBe(false);
    expect(out.input_id).toBeNull();
    expect(out.result.score).toBeGreaterThanOrEqual(0);
    expect(out.directive).toEqual(SalienceService.get_instance().getProcessingDirective(out.result.tier));
  });

  it('returns result/directive without persisting when user_id is missing or empty', async () => {
    for (const event of [
      { timestamp: new Date(NOW_MS).toISOString() },
      { timestamp: new Date(NOW_MS).toISOString(), user_id: '' },
      { timestamp: new Date(NOW_MS).toISOString(), user_id: '   ' },
    ]) {
      const out = await scoreEventSalience(db.asDb(), event, { nowMs: NOW_MS });
      expect(out.persisted).toBe(false);
      expect(out.input_id).toBeNull();
      expect(out.result.tier).toBeDefined();
      expect(out.directive.compute_embedding).toBe(out.result.tier !== 'low');
    }
    expect(db.collection(SALIENCE_INPUT_COLLECTION).docs).toHaveLength(0);
  });

  it('is non-fatal when persistence fails — logs and still returns result/directive', async () => {
    const brokenDb = {
      collection() {
        throw new Error('db unavailable');
      },
    } as unknown as Db;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const out = await scoreEventSalience(brokenDb, {
        timestamp: new Date(NOW_MS).toISOString(),
        user_id: 'agent-a',
        metadata: { emotional_tags: { arousal: 0.9, valence: 0.9 } },
      }, { nowMs: NOW_MS });
      expect(out.persisted).toBe(false);
      expect(out.input_id).toBeNull();
      expect(out.result.tier).not.toBe('low');
      expect(out.directive).toEqual(
        SalienceService.get_instance().getProcessingDirective(out.result.tier),
      );
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe('shouldUseFullExtraction — the attention gate', () => {
  it('uses the tier directive: high/medium compute_embedding → full, low → lightweight', () => {
    const service = SalienceService.get_instance();
    expect(shouldUseFullExtraction(service.getProcessingDirective('high'))).toBe(true);
    expect(shouldUseFullExtraction(service.getProcessingDirective('medium'))).toBe(true);
    expect(shouldUseFullExtraction(service.getProcessingDirective('low'))).toBe(false);
  });

  it('never demotes a cautious event', () => {
    const low = SalienceService.get_instance().getProcessingDirective('low');
    expect(shouldUseFullExtraction(low, { caution: true })).toBe(true);
    expect(shouldUseFullExtraction(low, { caution: false })).toBe(false);
    expect(shouldUseFullExtraction(low, {})).toBe(false);
  });

  it('demotes a very old, zero-signal event and keeps a fresh high-signal event', async () => {
    const oldEvent = {
      timestamp: new Date(NOW_MS - 100000 * 60 * 60 * 1000).toISOString(),
      user_id: 'agent-a',
      metadata: { emotional_tags: { arousal: 0, valence: 0 } },
    };
    const lowOut = await scoreEventSalience(null, oldEvent, { nowMs: NOW_MS });
    expect(lowOut.result.tier).toBe('low');
    expect(lowOut.directive.compute_embedding).toBe(false);
    expect(shouldUseFullExtraction(lowOut.directive, oldEvent.metadata.emotional_tags)).toBe(false);

    const freshEvent = {
      timestamp: new Date(NOW_MS).toISOString(),
      user_id: 'agent-a',
      metadata: { emotional_tags: { arousal: 1, valence: 1 } },
    };
    const highOut = await scoreEventSalience(null, freshEvent, { nowMs: NOW_MS });
    expect(highOut.result.tier).not.toBe('low');
    expect(highOut.directive.compute_embedding).toBe(true);
    expect(shouldUseFullExtraction(highOut.directive, freshEvent.metadata.emotional_tags)).toBe(true);
  });
});

describe('background-processor — Pass 2 wires the salience gate', () => {
  it('scores and persists salience in Pass 2 and consumes the gate directive', () => {
    const src = readSource('services/processing/background-processor.ts');
    const pass2Start = src.indexOf('Pass 2: Conversation Events');
    const pass2End = src.indexOf('processedCount > 0 || triagedCount > 0');
    expect(pass2Start).toBeGreaterThan(-1);
    expect(pass2End).toBeGreaterThan(pass2Start);
    const pass2 = src.slice(pass2Start, pass2End);

    expect(pass2).toContain('scoreEventSalience(');
    expect(pass2).toContain('shouldUseFullExtraction(');
    expect(pass2).toContain('demote_to_lightweight');
    expect(pass2).toContain('recordOutcome(');
  });

  it('no longer contains the discarded post-extraction computeSalience call', () => {
    const src = readSource('services/processing/background-processor.ts');
    expect(src).not.toContain('computeSalience({');
    // The ACC→Thalamus feedback loop (adaptWeights) stays.
    expect(src).toContain('adaptWeights()');
  });
});

describe('orchestration-services — the dead duplicate is deleted', () => {
  it('no longer exports the duplicate service class or singleton but keeps the other services', () => {
    const deadClassName = ['Salience', 'Service'].join('');
    const deadSingleton = ['salience', 'Service'].join('');
    const exported = Object.keys(orchestration);
    expect(exported).not.toContain(deadClassName);
    expect(exported).not.toContain(deadSingleton);
    expect(exported).toContain('EmotionalContextService');
    expect(exported).toContain('DriveStateService');
    expect(exported).toContain('IdentityKernelService');
    expect(exported).toContain('ActionPolicyService');
    expect(exported).toContain('emotionalContextService');
  });

  it('the source no longer mentions the dead duplicate types or class', () => {
    const src = readSource('services/orchestration/orchestration-services.ts');
    expect(src).not.toContain(['Salience', 'Service'].join(''));
    expect(src).not.toContain(['salience', 'Service'].join(''));
    expect(src).not.toContain('SalienceState');
  });
});
