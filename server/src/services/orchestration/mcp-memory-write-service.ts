/**
 * Orchestration — MCP memory write handlers (F2.12).
 *
 * The store_memory / retract_memory MCP handlers and their zod input schemas
 * live here so mcp-server.ts stays a transport/dispatch layer. Handler bodies,
 * output text formats and schemas are unchanged from their previous inline
 * definitions.
 *
 * Dependencies are limited to memory, processing, infrastructure, integration
 * services and the compatibility shims — never mcp-server.ts, routes/* or the
 * composition root.
 */

import { z } from 'zod';
import { get_database, is_database_connected } from '../../database/connection.js';
import { getCaller } from '../../utils/caller-identity.js';
import { resolveWriteScope } from '../memory/write-scope-policy.js';
import { buildScopeFilter } from '../memory/memory-scope-service.js';
import { getEpisodicEventManager } from '../memory/episodic-event-manager.js';
import { embeddingService } from '../infrastructure/embedding-service.js';
import { stableContentHash } from '../infrastructure/content-hash-utils.js';
import { MemoryDecayService } from '../processing/memory-decay-service.js';
import { AnomalyDetectionService } from '../processing/anomaly-detection-service.js';
import { affectEngine, stimulusFromContent, stimulusFromAnomaly } from '../processing/affect-engine.js';
import { pinAffect } from '../integration/agmt-affect-client.js';
import type { TextContent } from '@modelcontextprotocol/sdk/types.js';

// ── Zod schemas ────────────────────────────────────────────────────

export const StoreMemoryInput = z.object({
  content: z.string().min(1).describe('The memory content to store'),
  user_id: z.string().optional().describe('Optional user ID (personal memory). Defaults to the system user id.'),
  shared_id: z.string().optional().describe('Optional shared ID for communal memory (overrides user_id in shared mode)'),
  private: z.boolean().optional().describe('Store as a private memory (no shared_id). Personal kinds (insight) are always private regardless.'),
  category: z.enum(['fact', 'preference', 'insight', 'event', 'general']).optional().default('general'),
  confidence: z.number().min(0).max(1).optional().default(0.8),
  session_id: z.string().optional().describe('Optional session ID. Required for episodic event routing (category "event").'),
  source: z.string().optional().describe('Optional origin of the memory (e.g. "kolega-code", "mcp_store").'),
  tags: z.array(z.string()).optional().describe('Optional tags for categorisation/filtering.'),
});

export const RetractMemoryInput = z.object({
  memory_id: z.string().min(1).describe('ID of the memory to retract (the _id from store_memory response)'),
  reason: z.string().min(1).describe('Reason for retraction — stored as audit trail'),
  superseded_by_id: z.string().optional().describe('Optional ID of the replacement/superseding memory'),
});

// ── Tool handlers ──────────────────────────────────────────────────

export async function handleStoreMemory(args: unknown): Promise<TextContent[]> {
  const input = StoreMemoryInput.parse(args);
  if (!is_database_connected()) {
    return [{ type: 'text', text: '⚠️ MongoDB is not connected. Cannot store memory.' }];
  }

  const db = get_database();

  // F1: caller-bound user id (trusted may supply one; untrusted is pinned to
  // their own — the IDOR boundary is unchanged).
  // F2: write-scope policy — personal kinds (insight) are always private;
  // everything else defaults to shared_id 'my-team' unless private: true.
  const scope = resolveWriteScope({ caller: getCaller(), kind: input.category, requested: input });
  const userId = scope.user_id;
  const source = input.source || 'mcp_store';
  const tags = input.tags || [];
  const sharedId = scope.shared_id;

  // ── Episodic path: category "event" routes through the EpisodicEventManager.
  // This lands the memory in `episodic_events` with content-hash dedup and
  // triggers background distillation (extraction → semantic facts → knowledge graph).
  if (input.category === 'event') {
    try {
      const sessionId = input.session_id || `mcp_session:${stableContentHash(userId, input.content)}`;
      const eventManager = getEpisodicEventManager();
      const result = await eventManager.createEvent({
        user_id: userId,
        shared_id: sharedId || undefined,
        session_id: sessionId,
        event_type: 'conversation',
        content: {
          role: 'user',
          message: input.content,
          source,
          tags,
        },
        metadata: {
          source,
          processed: false,
          tags,
          origin: 'store_memory',
        },
      });

      const dedupNote = result.was_duplicate
        ? `\n**Dedup:** ${result.action_taken} (existing event \`${result.duplicate_of || result.event.id}\`)`
        : '';

      // Fire-and-forget embedding on the episodic event for vector recall.
      try {
        const vec = await embeddingService.encode(input.content);
        if (vec) {
          const anomalyService = AnomalyDetectionService.get_instance();
          const anomalyResult = await anomalyService.classifyAtIngestion(vec, 'episodic', userId);
          // An anomalous ingestion is a stimulus in its own right: it is the server noticing that
          // something about this content is unlike the rest, which is exactly the "surprise" the
          // design note maps onto a negative, high-arousal shock.
          const anomalyStimulus = stimulusFromAnomaly(anomalyResult.classification);
          if (anomalyStimulus) void affectEngine.observe(userId, anomalyStimulus);

          const decayService = MemoryDecayService.get_instance();
          const retrievalStrength = decayService.computeRetrievalStrength('episodic', new Date(), null, 0);
          const decayExponent = decayService.getConfig('episodic').decayExponent;

          await db.collection('episodic_events').updateOne(
            { id: result.event.id },
            {
              $set: {
                embedding: vec,
                embedding_model: embeddingService.modelName,
                embedding_version: embeddingService.version,
                retrieval_strength: retrievalStrength,
                last_accessed_at: new Date(),
                access_count: 0,
                decay_exponent: decayExponent,
                anomaly_z_score: anomalyResult.zScore,
                anomaly_classification: anomalyResult.classification,
              },
            }
          );
        }
      } catch {
        // Embedding failed — event is still stored
      }

      const scopeInfo = sharedId ? `\n**Shared ID:** \`${sharedId}\`` : '';
      return [{
        type: 'text',
        text: `✅ Episodic memory stored.\n\n**Event ID:** \`${result.event.id}\`\n**Session:** \`${sessionId}\`\n**Action:** ${result.action_taken}\n**User:** \`${userId}\`${dedupNote}${scopeInfo}`,
      }];
    } catch (error: any) {
      return [{ type: 'text', text: `❌ Failed to store episodic memory: ${error?.message || error}` }];
    }
  }

  // ── Semantic path: facts / preferences / insights / general.
  // Content-stable dedup via upsert on (user_id + content) hash — replaces the
  // previous blind insertOne that created a duplicate on every call.
  const contentHash = stableContentHash(userId, input.content);

  const doc: Record<string, unknown> = {
    user_id: userId,
    content: input.content,
    content_hash: contentHash,
    category: input.category,
    confidence: input.confidence,
    source,
    timestamp: new Date(),
    metadata: {
      source,
      extraction_context: {
        source: 'mcp_store',
        timestamp: new Date().toISOString(),
      },
    },
  };
  if (tags.length > 0) doc.tags = tags;
  if (sharedId) doc.shared_id = sharedId;

  // ── Affect: the state this fact is written UNDER (see affect-engine.ts) ──
  // Absent when the engine is off or this identity is not allowlisted, so the fact's shape is
  // unchanged for every caller that has not opted in.
  let affectSnapshot = null;
  try {
    const stimulus = stimulusFromContent(input.content);
    affectSnapshot = stimulus
      ? await affectEngine.observe(userId, stimulus)
      : await affectEngine.getState(userId);
    if (affectSnapshot?.enabled) doc.affect = affectSnapshot;
  } catch (error: any) {
    console.warn('[AffectEngine] observation failed (fact unaffected):', error?.message);
  }

  const result = await db.collection('semantic_facts').findOneAndUpdate(
    { content_hash: contentHash },
    {
      $set: { ...doc, last_accessed: new Date() },
      $setOnInsert: { created_at: new Date() },
      $inc: { access_count: 1 },
    },
    { upsert: true, returnDocument: 'after' }
  );

  const insertedId = result?._id;
  const wasUpdate = result && (result as any).access_count > 1;

  // Pin the wave signature to this fact. Fire-and-forget: the write never waits for the lane.
  // AFFECT-6: only when the STATE MOVED, or when the lane would otherwise go silent — a pin records
  // a state, not a write. See `shouldPin`.
  const pinDecision = affectEngine.shouldPin(affectSnapshot);
  if (affectSnapshot?.enabled && insertedId && pinDecision.pin) {
    void pinAffect(`katra:fact:${String(insertedId)}`, affectEngine.signatureFor(affectSnapshot),
      { user_id: userId, shared_id: sharedId || undefined })
      .then(pin => {
        if (pin.ok) affectEngine.markPinned(affectSnapshot);
        else if (pin.code !== 'disabled') {
          console.warn(`[affect-pin] fact ${String(insertedId)}: ${pin.code}`);
        }
      })
      .catch(() => { /* never throws */ });
  }

  // Fire-and-forget embedding
  try {
    const document = await embeddingService.encodeDocument(input.content);
    if (document) {
      await db.collection('semantic_facts').updateOne(
        { _id: insertedId },
        {
          $set: {
            embedding: document.vector,
            embedding_model: embeddingService.modelName,
            embedding_version: embeddingService.version,
          },
        }
      );
      // Long content also keeps its window vectors, so the whole document
      // stays searchable (see vector-ranking.ts).
      await embeddingService.storeWindows(insertedId, document.windows, {
        user_id: userId,
        shared_id: sharedId,
      });
    }
  } catch {
    // Embedding failed — memory is still stored
  }

  const scopeInfo = sharedId ? `\n**Shared ID:** \`${sharedId}\`` : '';
  return [{
    type: 'text',
    text: `✅ Memory stored.\n\n**ID:** \`${insertedId}\`\n**Content:** ${input.content.slice(0, 200)}${input.content.length > 200 ? '…' : ''}\n**Category:** ${input.category}\n**Confidence:** ${(input.confidence * 100).toFixed(0)}%\n**Dedup hash:** \`${contentHash}\`${wasUpdate ? ' (upserted)' : ''}${scopeInfo}`,
  }];
}

export async function handleRetractMemory(args: unknown): Promise<TextContent[]> {
  const input = RetractMemoryInput.parse(args);
  if (!is_database_connected()) {
    return [{ type: 'text', text: '⚠️ MongoDB is not connected.' }];
  }

  const db = get_database();

  // Validate ObjectId format
  let docId: any;
  try {
    const { ObjectId } = await import('mongodb');
    docId = new ObjectId(input.memory_id);
  } catch {
    return [{ type: 'text', text: `❌ Invalid memory_id format: "${input.memory_id}". Must be a valid MongoDB ObjectId.` }];
  }

  // Ownership/scope guard: trusted callers may retract any memory; untrusted
  // callers are scoped to their own (or the configured shared) memory.
  const caller = getCaller();
  const ownershipFilter = caller.trusted
    ? {}
    : await buildScopeFilter(caller.user_id);

  const result = await db.collection('semantic_facts').findOneAndUpdate(
    { _id: docId, ...ownershipFilter },
    {
      $set: {
        status: 'retracted',
        retracted_at: new Date(),
        retracted_reason: input.reason,
        ...(input.superseded_by_id ? { superseded_by: input.superseded_by_id } : {}),
      },
    },
    { returnDocument: 'after' }
  );

  if (!result) {
    return [{ type: 'text', text: `❌ No memory found with ID: \`${input.memory_id}\`` }];
  }

  const supersededNote = input.superseded_by_id
    ? `\n**Superseded by:** \`${input.superseded_by_id}\``
    : '';
  return [{
    type: 'text',
    text: `✅ Memory retracted.\n\n**ID:** \`${input.memory_id}\`\n**Reason:** ${input.reason}\n**Retracted at:** ${new Date().toISOString()}${supersededNote}\n**Content:** ${(result as any).content?.slice(0, 200) || '(unknown)'}`,
  }];
}
