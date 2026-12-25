/**
 * Consolidation output bus consumers — registered at boot by the composition
 * root (F4.2).
 *
 * The bus itself is a pure typed fan-out. The three consumers live here (or in
 * the services they delegate to):
 *   1. Drive State — MotivationalEngine drive update
 *   2. Emotional Context — EmotionalContextService profile-driven updates
 *   3. Memory API summary writer — semantic-fact upsert
 *
 * `consolidationDriveInput` is a pure mapper from the typed
 * ConsolidationProfile onto the input shape MotivationalEngine expects,
 * fixing the old field-name mismatch (formalityLevel vs formality).
 */

import {
  consolidationOutputBus,
  type ConsolidationProfile,
} from '../../services/infrastructure/consolidation-output-bus.js';
import { MotivationalEngine } from '../../services/processing/motivational-engine.js';
import { EmotionalContextService } from '../../services/orchestration/orchestration-services.js';
import { writeConsolidationSummary } from '../../services/memory/consolidation-summary-writer.js';

const MEMORY_STAT_KEYS = [
  'totalEvents',
  'totalSessions',
  'totalFacts',
  'totalNodes',
  'avgConfidence',
] as const;

export function consolidationDriveInput(profile: ConsolidationProfile): {
  expertiseCount: number;
  interestCount: number;
  entityCount: number;
  knowledgeEvolution: { trend: 'deepening' | 'stable' } | null;
  activityPatterns: { total_conversations?: number }[];
  communicationStyle: { formality: string } | null;
  memoryStats: Record<string, number> | null;
} {
  const formalityLevel = profile.communicationStyle?.formalityLevel ?? 0;
  const formality = formalityLevel > 0.7 ? 'high' : formalityLevel > 0.3 ? 'medium' : 'low';

  const evolution = profile.knowledgeEvolution;
  const knowledgeEvolution =
    !evolution || evolution.length === 0
      ? null
      : evolution.some((entry) =>
          entry.skillDevelopment?.some((skill) => skill.currentLevel > skill.startLevel),
        )
        ? { trend: 'deepening' as const }
        : { trend: 'stable' as const };

  // Sleep consolidation publishes legacy profile-summary counters on
  // memoryStats; read only the numeric ones the engine understands.
  const rawStats = profile.memoryStats as unknown as Record<string, unknown> | null | undefined;
  let memoryStats: Record<string, number> | null = null;
  if (rawStats) {
    memoryStats = {};
    for (const key of MEMORY_STAT_KEYS) {
      const value = rawStats[key];
      if (typeof value === 'number') memoryStats[key] = value;
    }
  }

  return {
    expertiseCount: profile.expertiseAreas?.length ?? 0,
    interestCount: profile.interestAreas?.length ?? 0,
    entityCount: profile.keyEntities?.length ?? 0,
    knowledgeEvolution,
    activityPatterns: [{ total_conversations: profile.totalSessions }],
    communicationStyle: { formality },
    memoryStats,
  };
}

let consumersRegistered = false;

/**
 * Register the three consolidation consumers on the output bus. Idempotent:
 * the first call registers exactly three subscribers and returns true; later
 * calls register nothing and return false.
 */
export async function registerConsolidationConsumers(): Promise<boolean> {
  if (consumersRegistered) return false;
  consumersRegistered = true;

  // 1. Drive State — MotivationalEngine
  consolidationOutputBus.onConsolidationComplete((profile) => {
    try {
      MotivationalEngine.get_instance().receiveConsolidationResult(consolidationDriveInput(profile));
    } catch (err) {
      console.error('[ConsolidationConsumers] drive state update failed:', err);
    }
  });

  // 2. Emotional Context — EmotionalContextService
  await EmotionalContextService.get_instance().subscribeToConsolidationBus();

  // 3. Memory API summary writer — semantic-fact upsert
  consolidationOutputBus.onConsolidationComplete(async (profile) => {
    try {
      await writeConsolidationSummary(profile);
    } catch (err) {
      console.error('[ConsolidationConsumers] summary writer failed:', err);
    }
  });

  return true;
}
