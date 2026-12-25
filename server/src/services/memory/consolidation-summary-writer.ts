/**
 * Consolidation Summary Writer — the Memory API profile-summary side effect.
 *
 * Stores a consolidation profile as a tagged semantic fact for future
 * retrieval. Extracted from ConsolidationOutputBus so the bus is a pure typed
 * fan-out and this writer is registered as a boot-time subscriber.
 */

import { get_database } from '../../database/connection.js';
import { stableContentHash } from '../infrastructure/content-hash-utils.js';
import type { ConsolidationProfile } from '../infrastructure/consolidation-output-bus.js';

export async function writeConsolidationSummary(profile: ConsolidationProfile): Promise<void> {
  try {
    const db = get_database();
    if (!db) return;

    const expertiseDomains = profile.expertiseAreas?.map((e) => e.domain) ?? [];
    const interestAreas = profile.interestAreas?.map((i) => i.topic) ?? [];
    const topEntities = profile.keyEntities?.slice(0, 10).map((e) => e.entityName) ?? [];

    const summary: Record<string, unknown> = {
      type: 'consolidation_output',
      user_id: profile.userId,
      expertise_domains: expertiseDomains,
      interest_areas: interestAreas,
      top_entities: topEntities,
      knowledge_depth_trend: 'stable',
      total_conversation_turns: profile.activityPatterns?.length ?? 0,
      communication_formality: profile.communicationStyle?.formalityLevel ?? 'unknown',
      memory_stats: profile.memoryStats ?? {},
      consolidation_run_at: new Date().toISOString(),
    };

    const factContent = `Consolidation run for ${profile.userId}: ${expertiseDomains.length} expertise areas, ${interestAreas.length} interests, ${topEntities.length} key entities. Knowledge depth trend: ${summary.knowledge_depth_trend}.`;
    // Dedupe via the same stable content hash the semantic-fact manager
    // uses — one row per (user, content), updated in place each run.
    const contentHash = stableContentHash(profile.userId, factContent);
    await db.collection('semantic_facts').findOneAndUpdate(
      { content_hash: contentHash },
      {
        $set: {
          ...summary,
          content: factContent,
          content_hash: contentHash,
          user_id: profile.userId,
          content_length: [...factContent].length,
          category: 'fact',
          source: 'consolidation-output-bus',
          confidence: 0.9,
          tags: ['consolidation-output', 'memory-profile', 'drive-system'],
          updated_at: new Date(),
        },
        $setOnInsert: { created_at: new Date() },
        $inc: { extraction_count: 1 },
      },
      { upsert: true }
    );
  } catch (err) {
    console.error('[ConsolidationOutputBus] semantic fact storage failed:', err);
  }
}
