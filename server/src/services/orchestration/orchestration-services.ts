/**
 * Service Orchestration Layer — Dedicated service classes for the four missing
 * orchestrators identified in the Graphify gap analysis.
 *
 * Each follows the singleton pattern (EmbeddingService / ReflectionStore convention),
 * stores metadata in MongoDB for Graphify extraction, and exposes a clean API for
 * the MCP server to delegate to.
 *
 * Services:
 *  1. DriveStateService — homeostatic drive orchestration (wraps MotivationalEngine)
 *  2. EmotionalContextService — emotional metadata index
 *  3. IdentityKernelService — identity integrity validation
 *  4. ActionPolicyService — learned Q-value policy access (wraps DecisionActionService)
 */

import { get_database } from '../../database/connection.js';
import { resolveUserId, runWithCaller } from '../../kernel/auth/caller-identity.js';
import { escape_regex } from '../../utils/regex-escape.js';
import { DecisionActionService } from '../processing/decision-action-service.js';
import type { ConsolidationProfile } from '../infrastructure/consolidation-output-bus.js';

// ──────────────────────────────────────────────────────────────────────────────
// 1. DRIVE STATE SERVICE
// ──────────────────────────────────────────────────────────────────────────────

export interface DriveStateSnapshot {
  drives: Record<string, { current: number; target: number; strength: number; trend: string }>;
  dominant: string;
  timestamp: string;
}

export class DriveStateService {
  private static instance: DriveStateService;

  private constructor() {}

  static get_instance(): DriveStateService {
    if (!DriveStateService.instance) {
      DriveStateService.instance = new DriveStateService();
    }
    return DriveStateService.instance;
  }

  /** Delegate to MotivationalEngine for current drive state. */
  async getDriveState(): Promise<DriveStateSnapshot> {
    // Lazy import to avoid circular dependency at module load time
    const { MotivationalEngine } = await import('../processing/motivational-engine.js');
    const engine = MotivationalEngine.get_instance();
    const snapshot = engine.tick();
    const dominant = engine.getDominantDrive();
    return {
      drives: snapshot.drives as Record<string, any>,
      dominant,
      timestamp: snapshot.timestamp.toISOString(),
    };
  }

  /** Recalculate drives from recent events. Used by the consolidation bus. */
  async recalculateFromEvents(userId: string): Promise<void> {
    try {
      const db = get_database();
      if (!db) return;

      const { MotivationalEngine } = await import('../processing/motivational-engine.js');
      const engine = MotivationalEngine.get_instance();

      // Caller-pinned: an untrusted caller may only recount its own events.
      const scopedUserId = resolveUserId(userId);

      // Count recent events as a proxy for activity level
      const recentWindow = new Date(Date.now() - 24 * 60 * 60 * 1000);
      const eventCount = await db.collection('episodic_events').countDocuments({
        user_id: scopedUserId,
        timestamp: { $gte: recentWindow },
      });

      const factCount = await db.collection('semantic_facts').countDocuments({
        user_id: scopedUserId,
        created_at: { $gte: recentWindow },
      });

      if (eventCount > 10) engine.replenishDrive('connection', 0.02);
      if (factCount > 5) engine.replenishDrive('coherence', 0.02);
      if (eventCount > 50) engine.replenishDrive('novelty', 0.01);
    } catch (err) {
      console.error('[DriveStateService] recalculateFromEvents failed:', err);
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 2. EMOTIONAL CONTEXT SERVICE
// ──────────────────────────────────────────────────────────────────────────────

export interface EmotionalContext {
  entity: string;
  dominant_emotion: string;
  intensity: number;
  trajectory: 'rising' | 'falling' | 'stable';
  sentiment_ratio: number;
  associated_entities: string[];
}

export class EmotionalContextService {
  private static instance: EmotionalContextService;
  private consolidationSubscribed = false;

  private constructor() {}

  static get_instance(): EmotionalContextService {
    if (!EmotionalContextService.instance) {
      EmotionalContextService.instance = new EmotionalContextService();
    }
    return EmotionalContextService.instance;
  }

  /** Subscribe to ConsolidationOutputBus for profile-driven emotional updates. */
  async subscribeToConsolidationBus(): Promise<void> {
    if (this.consolidationSubscribed) return;
    this.consolidationSubscribed = true;
    try {
      const { consolidationOutputBus } = await import('../infrastructure/consolidation-output-bus.js');
      consolidationOutputBus.onConsolidationComplete(async (profile: ConsolidationProfile) => {
        // Update emotional context for key entities from the consolidation profile
        const entities = [
          ...(profile.expertiseAreas?.map((e) => e.domain) ?? []),
          ...(profile.interestAreas?.map((i) => i.topic) ?? []),
          ...(profile.keyEntities?.slice(0, 5).map((e) => e.entityName) ?? []),
        ];
        const formalityLevel = profile.communicationStyle?.formalityLevel ?? 0;
        const emotion = formalityLevel > 0.7 ? 'engaged' : 'curious';
        const targetUserId =
          typeof profile.userId === 'string' && profile.userId.trim().length > 0
            ? profile.userId.trim()
            : resolveUserId();
        for (const entity of entities) {
          if (entity) {
            await runWithCaller(
              { user_id: targetUserId, trusted: false },
              () =>
                this.updateEmotionalResponse(entity, {
                  emotion,
                  intensity: 0.3,
                }),
            );
          }
        }
      });
    } catch (err) {
      this.consolidationSubscribed = false;
      console.error('[EmotionalContextService] bus subscription failed:', err);
    }
  }

  async getEmotionalContext(entity: string, userId?: string): Promise<EmotionalContext | null> {
    try {
      const db = get_database();
      if (!db) return null;

      const safeEntity =
        typeof entity === 'string' ? entity.trim().slice(0, 200) : String(entity ?? '').trim().slice(0, 200);
      if (!safeEntity) return null;
      const scopedUserId = resolveUserId(userId);

      // Exact, case-insensitive match on an ESCAPED regex (never raw entity
      // text), scoped to the calling user so another identity's node is not
      // readable.
      const escaped = escape_regex(safeEntity);
      const reflectionNode = await db.collection('reflection_nodes').findOne({
        user_id: scopedUserId,
        name: { $regex: `^${escaped}$`, $options: 'i' },
      });

      if (!reflectionNode) {
        return {
          entity: safeEntity,
          dominant_emotion: 'neutral',
          intensity: 0,
          trajectory: 'stable',
          sentiment_ratio: 0.5,
          associated_entities: [],
        };
      }

      return {
        entity: safeEntity,
        dominant_emotion: reflectionNode.properties?.dominant_emotion || 'neutral',
        intensity: reflectionNode.properties?.emotional_intensity || 0,
        trajectory: reflectionNode.properties?.trajectory || 'stable',
        sentiment_ratio: reflectionNode.properties?.sentiment_ratio || 0.5,
        associated_entities: reflectionNode.properties?.related_entities || [],
      };
    } catch (err) {
      console.error('[EmotionalContextService] getEmotionalContext failed:', err);
      return null;
    }
  }

  async updateEmotionalResponse(
    entity: string,
    event: { emotion: string; intensity: number },
    userId?: string,
  ): Promise<void> {
    try {
      const db = get_database();
      if (!db) return;

      const safeEntity =
        typeof entity === 'string' ? entity.trim().slice(0, 200) : String(entity ?? '').trim().slice(0, 200);
      if (!safeEntity) return;
      const scopedUserId = resolveUserId(userId);

      await db.collection('reflection_nodes').updateOne(
        {
          user_id: scopedUserId,
          name: safeEntity,
        },
        {
          $set: {
            'properties.dominant_emotion': String(event.emotion ?? '').slice(0, 80),
            'properties.emotional_intensity': Number.isFinite(Number(event.intensity))
              ? Number(event.intensity)
              : 0,
            'properties.updated_at': new Date().toISOString(),
          },
          $inc: { 'properties.event_count': 1 },
          $setOnInsert: {
            user_id: scopedUserId,
            name: safeEntity,
            entity_name: safeEntity,
          },
          // F2: emotional-context docs are personal — forced private.
          $unset: { shared_id: '' },
        },
        { upsert: true, collation: { locale: 'en', strength: 2 } }
      );
    } catch (err) {
      console.error('[EmotionalContextService] updateEmotionalResponse failed:', err);
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 3. IDENTITY KERNEL SERVICE
// ──────────────────────────────────────────────────────────────────────────────

export interface IdentityKernel {
  narrative: string;
  insights: Array<{
    domain: string;
    insight_text: string;
    confidence: number;
    status: 'strengthening' | 'stable' | 'weakening';
  }>;
  stability_score: number;
  generated_at: string;
}

export class IdentityKernelService {
  private static instance: IdentityKernelService;

  private constructor() {}

  static get_instance(): IdentityKernelService {
    if (!IdentityKernelService.instance) {
      IdentityKernelService.instance = new IdentityKernelService();
    }
    return IdentityKernelService.instance;
  }

  async getIdentityKernel(userId: string): Promise<IdentityKernel> {
    try {
      const db = get_database();
      if (!db) {
        return this._emptyKernel();
      }

      // Caller-pinned (defense-in-depth): an untrusted caller always reads its
      // own kernel, even when it names another identity's user_id.
      const scopedUserId = resolveUserId(userId);

      // Query philosophical insights and reflection journals for identity signals
      const insights = await db.collection('philosophical_insights')
        .find({ user_id: scopedUserId })
        .sort({ created_at: -1 })
        .limit(10)
        .toArray();

      const journals = await db.collection('reflective_journals')
        .find({ user_id: scopedUserId })
        .sort({ created_at: -1 })
        .limit(3)
        .toArray();

      // Build narrative from latest journal
      const narrative = journals.length > 0
        ? journals[0].narrative || journals[0].content || 'No narrative available.'
        : 'Identity is forming. No reflective journals yet.';

      // Map insights
      const mappedInsights = insights.map(ins => ({
        domain: ins.domain || 'general',
        insight_text: ins.insight_text || ins.content || '',
        confidence: ins.confidence || 0.5,
        status: (ins.status || 'stable') as 'strengthening' | 'stable' | 'weakening',
      }));

      // Stability: % of stable/strengthening insights
      const stableCount = mappedInsights.filter(i => i.status !== 'weakening').length;
      const stability = mappedInsights.length > 0 ? stableCount / mappedInsights.length : 1;

      return {
        narrative,
        insights: mappedInsights,
        stability_score: stability,
        generated_at: new Date().toISOString(),
      };
    } catch (err) {
      console.error('[IdentityKernelService] getIdentityKernel failed:', err);
      return this._emptyKernel();
    }
  }

  async validateIdentityIntegrity(userId: string): Promise<{ valid: boolean; issues: string[] }> {
    const kernel = await this.getIdentityKernel(resolveUserId(userId));
    const issues: string[] = [];

    if (kernel.insights.length === 0) {
      issues.push('No philosophical insights — identity has not been distilled from experience');
    }
    if (kernel.stability_score < 0.5) {
      issues.push(`Low identity stability (${(kernel.stability_score * 100).toFixed(0)}%) — weakening insights outnumber stable ones`);
    }
    if (kernel.narrative === 'Identity is forming. No reflective journals yet.') {
      issues.push('No reflective journals — sleep consolidation has not produced self-model');
    }

    return { valid: issues.length === 0, issues };
  }

  private _emptyKernel(): IdentityKernel {
    return {
      narrative: 'Identity is forming. No reflective journals yet.',
      insights: [],
      stability_score: 1,
      generated_at: new Date().toISOString(),
    };
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// 4. ACTION POLICY SERVICE
// ──────────────────────────────────────────────────────────────────────────────

export interface ActionPolicyEntry {
  action_id: string;
  q_value: number;
  probability: number;
}

export interface ActionPolicy {
  state_key: string;
  actions: ActionPolicyEntry[];
  last_updated: string;
}

/**
 * Policies are identity-scoped: a caller only reads/writes policy state under
 * its own resolved identity, so another identity's state_key cannot be probed
 * or overwritten. Trusted callers resolve to their own identity here unless
 * they operate under an explicit runWithCaller identity.
 */
function scopedPolicyStateKey(stateKey: string): { userId: string; stateKey: string } {
  const userId = resolveUserId();
  return { userId, stateKey: `${userId}:${stateKey}` };
}

export class ActionPolicyService {
  private static instance: ActionPolicyService;

  private constructor() {}

  static get_instance(): ActionPolicyService {
    if (!ActionPolicyService.instance) {
      ActionPolicyService.instance = new ActionPolicyService();
    }
    return ActionPolicyService.instance;
  }

  getPolicyForState(stateKey: string): ActionPolicy {
    const scoped = scopedPolicyStateKey(stateKey);
    const service = DecisionActionService.get_instance();
    const policy = service.getPolicy(scoped.stateKey);

    return {
      state_key: stateKey,
      actions: policy.map((p: any) => ({
        action_id: p.action_id,
        q_value: p.q_value,
        probability: p.probability,
      })),
      last_updated: new Date().toISOString(),
    };
  }

  async updatePolicy(stateKey: string, actionId: string, reward: number): Promise<void> {
    try {
      const db = get_database();
      if (!db) return;

      const scoped = scopedPolicyStateKey(stateKey);
      // Store policy update in MongoDB for persistence, scoped to the caller.
      await db.collection('action_policies').updateOne(
        { user_id: scoped.userId, state_key: scoped.stateKey, action_id: actionId },
        {
          $set: {
            user_id: scoped.userId,
            state_key: scoped.stateKey,
            action_id: actionId,
            reward,
            updated_at: new Date(),
          },
          $inc: { update_count: 1 },
        },
        { upsert: true }
      );
    } catch (err) {
      console.error('[ActionPolicyService] updatePolicy failed:', err);
    }
  }
}

// ──────────────────────────────────────────────────────────────────────────────
// Singleton exports
// ──────────────────────────────────────────────────────────────────────────────

export const driveStateService = DriveStateService.get_instance();
export const emotionalContextService = EmotionalContextService.get_instance();
export const identityKernelService = IdentityKernelService.get_instance();
export const actionPolicyService = ActionPolicyService.get_instance();
