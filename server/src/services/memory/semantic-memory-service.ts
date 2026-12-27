/**
 * Semantic Memory Service — Knowledge Graph Compaction Layer
 *
 * Extracts entity-relationship triplets from episodic chat content via DeepSeek
 * and incrementally upserts nodes/edges into the unified knowledge graph
 * (`knowledge_nodes` / `knowledge_relationships`). Acts as the local compute
 * layer between the cloud LLM and the Pi 5's local graph store.
 *
 * Architecture:
 *   Episodic text → DeepSeek (triplet extraction) → local MongoDB upsert
 */

import { Db } from 'mongodb';
import { llmService } from '../infrastructure/llm-service.js';

export interface Triplet {
  source: string;
  sourceType: string;
  relationship: string;
  target: string;
  targetType: string;
}

/** Node shape returned to callers, mapped from knowledge_nodes collections */
export interface MemoryNode {
  _id: string;
  user_id: string;
  label: string;
  type: string;
  attributes: Record<string, unknown>;
  created_at: Date;
  updated_at: Date;
}

/** Edge shape returned to callers, mapped from knowledge_relationships collections */
export interface MemoryEdge {
  _id: string;
  user_id: string;
  source: string;
  target: string;
  relationship: string;
  weight: number;
  confidence: number;
  source_episodic_ids: string[];
  updated_at: Date;
}

export class SemanticMemoryService {
  private db: Db;

  constructor(db: Db) {
    this.db = db;
  }

  /**
   * Orchestrates extraction and local DB upsert for a single episodic turn.
   */
  public async compactEpisodicToGraph(userId: string, episodicId: string, textContent: string): Promise<void> {
    assertUserId(userId);
    const triplets = await this.extractTripletsViaLLM(textContent);

    if (triplets.length === 0) {
      console.log('📊 No triplets extracted from episodic content');
      return;
    }

    console.log(`📊 Extracted ${triplets.length} triplets, upserting to graph...`);

    for (const triplet of triplets) {
      await this.upsertTriplet(userId, episodicId, triplet);
    }

    console.log(`📊 Graph compaction complete for ${episodicId}: ${triplets.length} relationships stored`);
  }

  /**
   * Incremental upsert of a single triplet into the unified knowledge graph.
   * Node IDs incorporate user_id for tenant isolation.
   * Edge weights are incremented on repeated mentions.
   */
  private async upsertTriplet(userId: string, episodicId: string, triplet: Triplet): Promise<void> {
    const sourceId = this.normalizeNodeId(userId, triplet.source);
    const targetId = this.normalizeNodeId(userId, triplet.target);
    const now = new Date();

    // 1. Upsert Source Node
    await this.upsertKnowledgeNode(userId, sourceId, triplet.source, triplet.sourceType, now);

    // 2. Upsert Target Node
    await this.upsertKnowledgeNode(userId, targetId, triplet.target, triplet.targetType, now);

    // 3. Upsert Edge with Memory Reinforcement (Increment Strength / Weight)
    const rel = triplet.relationship.toUpperCase().replace(/\s+/g, '_');
    const edgeIdentity = { user_id: userId, from_id: sourceId, to_id: targetId, relationship_type: rel };
    const existing = await this.db.collection('knowledge_relationships').findOne(edgeIdentity);
    const priorStrength = Number(existing?.strength ?? existing?.properties?.weight ?? 0);
    const priorWeight = Number(existing?.properties?.weight ?? existing?.strength ?? 0);
    const priorEpisodicIds: string[] = Array.isArray(existing?.properties?.source_episodic_ids)
      ? existing.properties.source_episodic_ids
      : [];
    const sourceEpisodicIds = priorEpisodicIds.includes(episodicId)
      ? [...priorEpisodicIds]
      : [...priorEpisodicIds, episodicId];
    const confidence = Number(existing?.properties?.confidence ?? 1.0);

    if (existing) {
      await this.db.collection('knowledge_relationships').updateOne(edgeIdentity, {
        $set: {
          from_id: sourceId,
          to_id: targetId,
          relationship_type: rel,
          user_id: userId,
          strength: priorStrength + 1,
          properties: {
            ...(existing.properties ?? {}),
            weight: priorWeight + 1,
            confidence,
            source_episodic_ids: sourceEpisodicIds,
          },
          updated_at: now,
          last_accessed_at: now,
          access_count: Number(existing.access_count ?? 0) + 1,
        },
      });
      return;
    }

    await this.db.collection('knowledge_relationships').insertOne({
      ...edgeIdentity,
      user_id: userId,
      strength: 1,
      properties: {
        weight: 1,
        confidence,
        source_episodic_ids: sourceEpisodicIds,
      },
      created_at: now,
      updated_at: now,
      last_accessed_at: now,
      access_count: 1,
    });
  }

  /**
   * Read-modify-write upsert of a single knowledge_nodes document.
   * Preserves created_at across repeated mentions.
   */
  private async upsertKnowledgeNode(
    userId: string,
    nodeId: string,
    label: string,
    nodeType: string,
    now: Date
  ): Promise<void> {
    const existing = await this.db.collection('knowledge_nodes').findOne({ id: nodeId, user_id: userId });
    const fields = {
      id: nodeId,
      user_id: userId,
      type: nodeType,
      properties: { name: label, user_id: userId },
      name: label,
      node_type: nodeType,
      updated_at: now,
    };

    if (existing) {
      await this.db.collection('knowledge_nodes').updateOne(
        { id: nodeId, user_id: userId },
        { $set: { ...fields, created_at: existing.created_at ?? now } }
      );
      return;
    }

    await this.db.collection('knowledge_nodes').insertOne({ ...fields, created_at: now });
  }

  /**
   * Extracts triplets via llmService.generateResponse().
   * Uses example-driven prompting for reliable DeepSeek JSON output.
   */
  private async extractTripletsViaLLM(textContent: string): Promise<Triplet[]> {
    const extractionContext = `You are a knowledge graph extraction engine.
Extract ALL entity-relationship triplets from the user's text.

Examples:
Text: "I use Python and love React"
{"triplets":[
  {"source":"User","sourceType":"Person","relationship":"USES","target":"Python","targetType":"Language"},
  {"source":"User","sourceType":"Person","relationship":"LOVES","target":"React","targetType":"Tech"}
]}

Entity types allowed: Person, Concept, Tech, Preference, Project, Topic, Tool, Language, Asset, Platform, File, Module, Function, Class, API, Config
Relationship format: UPPER_SNAKE_CASE verb (USES, PREFERS, RUNS_ON, BUILT, DISCUSSED, WANTS_TO_LEARN, IMPORTS, CALLS, IMPLEMENTS, EXTENDS, CONFIGURES, OWNS, EXPOSES)

CRITICAL: Output ONLY a single JSON object. No markdown, no explanation, no prose.
Start with { and end with }. Nothing before or after.`;

    const extractionPrompt = `Extract triplets from:\n"""\n${textContent.slice(0, 4000)}\n"""`;

    try {
      // Use extractJson which sends a clean system prompt without the
      // "helpful assistant" persona, and tries response_format first.
      const rawResult = await llmService.extractJson(
        extractionContext,
        extractionPrompt,
        1000
      );
      const triplets: Triplet[] = (rawResult as any)?.triplets || [];

      const validTriplets = triplets.filter(
        (t) =>
          typeof t.source === 'string' && t.source.length > 0 &&
          typeof t.target === 'string' && t.target.length > 0 &&
          typeof t.relationship === 'string' && t.relationship.length > 0
      );

      if (validTriplets.length < triplets.length) {
        console.log(`📊 Filtered ${triplets.length - validTriplets.length} malformed triplets`);
      }

      return validTriplets;
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : String(error);
      console.error(`❌ Triplet extraction failed: ${errMsg}`);
      return [];
    }
  }

  /**
   * Normalize a label into a tenant-scoped deduplicated node ID.
   * Underscores in the user id are doubled so the single `_` delimiter can
   * never be forged by a user id such as `katra_1` colliding with user
   * `katra` + label `1_foo`.
   */
  private normalizeNodeId(userId: string, label: string): string {
    const normalizedLabel = label.toLowerCase().trim().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
    const encodedUser = String(userId).replace(/_/g, '__');
    return `node_${encodedUser}_${normalizedLabel}`;
  }

  /**
   * Return all nodes for a user (for diagnostic / dashboard use), mapped from
   * the unified knowledge_nodes collection into the legacy MemoryNode shape.
   */
  public async getAllNodes(userId: string): Promise<MemoryNode[]> {
    assertUserId(userId);
    const rows = await this.db.collection('knowledge_nodes')
      .find({ user_id: userId })
      .sort({ updated_at: -1 })
      .limit(100)
      .toArray();

    return rows.map((n) => ({
      _id: n.id,
      id: n.id,
      user_id: n.user_id,
      label: n.name ?? n.properties?.name ?? n.id,
      type: n.type,
      attributes: n.properties ?? {},
      created_at: n.created_at,
      updated_at: n.updated_at,
    })) as MemoryNode[];
  }

  /**
   * Return top edges by strength for a user, mapped from the unified
   * knowledge_relationships collection into the legacy MemoryEdge shape.
   */
  public async getTopEdges(userId: string, limit: number = 50): Promise<MemoryEdge[]> {
    assertUserId(userId);
    const rows = await this.db.collection('knowledge_relationships')
      .find({ user_id: userId })
      .sort({ strength: -1 })
      .limit(limit)
      .toArray();

    return rows.map((e) => ({
      _id: String(e._id ?? `${e.from_id}_${e.relationship_type}_${e.to_id}`),
      user_id: e.user_id,
      source: e.from_id,
      target: e.to_id,
      relationship: e.relationship_type,
      weight: e.strength ?? e.properties?.weight ?? 1,
      confidence: e.properties?.confidence ?? 1,
      source_episodic_ids: e.properties?.source_episodic_ids ?? [],
      updated_at: e.updated_at,
    })) as MemoryEdge[];
  }

  /**
   * Return the most recent semantic facts for a user, for graph backfill.
   */
  public async getSemanticFactsForGraphBuild(
    userId: string,
    limit: number = 100
  ): Promise<Array<Record<string, any>>> {
    assertUserId(userId);
    return this.db.collection('semantic_facts')
      .find({ user_id: userId })
      .sort({ created_at: -1, timestamp: -1 })
      .limit(limit)
      .toArray();
  }

  /**
   * Count all knowledge_nodes documents across users (global graph size probe).
   */
  public async countMemoryNodes(): Promise<number> {
    return this.db.collection('knowledge_nodes').countDocuments();
  }
}

/**
 * Guard against accidental cross-tenant queries: MongoDB's find({ user_id: undefined })
 * matches documents where the field is absent, which would re-open the leak.
 */
function assertUserId(userId: string): void {
  if (!userId || typeof userId !== 'string') {
    throw new Error('user_id is required for tenant-scoped graph query');
  }
}
