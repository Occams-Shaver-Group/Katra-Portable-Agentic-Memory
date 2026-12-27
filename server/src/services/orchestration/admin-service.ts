/**
 * F2.7: admin service — handler logic, query helpers and memory-search helpers
 * extracted out of `routes/admin-routes.ts`.
 *
 * `routes/admin-routes.ts` is now a thin Hono adapter: it keeps the admin auth
 * middleware, the `readOnlyPaths` allowlist, `PERSONALITY_PATHS`, `hasAdminKey`
 * and the rate limiters, parses params/query/body and calls one of the
 * functions below, returning `{ status, body }` unchanged.
 *
 * Endpoint → service function mapping:
 *
 *   POST   /clear-all                       → clearAll()
 *   GET    /dashboard-stats                 → getDashboardStats()
 *   GET    /memory-search                   → getMemorySearch(query)
 *   GET    /database-stats                  → getDatabaseStats()
 *   POST   /test-llm                        → testLlm()
 *   POST   /test-semantic-fact              → testSemanticFact()
 *   GET    /debug-collections               → getDebugCollections()
 *   POST   /background/force-process        → forceProcessBackground()
 *   POST   /update-task-status              → updateTaskStatus(body)
 *   GET    /background/status               → getBackgroundStatus()
 *   POST   /test-extraction                 → testExtraction(body)
 *   GET    /episodic-events/duplication-stats  → getDuplicationStats()
 *   GET    /episodic-events/analyze-duplicates → analyzeDuplicates()
 *   POST   /episodic-events/cleanup-duplicates → cleanupDuplicates(body)
 *   GET    /episodic-events/stats           → getEpisodicStats()
 *   POST   /enable-background-processor     → enableBackgroundProcessor()
 *   POST   /disable-background-processor    → disableBackgroundProcessor()
 *   POST   /process-unprocessed-events      → processUnprocessedEvents()
 *   GET    /background-processor-status     → getBackgroundProcessorStatus()
 *   POST   /resolve-entities                → resolveEntities()
 *   GET    /event-stats                     → getEventStats()
 *   POST   /rebuild-indexes                 → rebuildIndexes()
 *   GET    /index-stats                     → getIndexStats()
 *   POST   /cleanup-unhelpful-responses     → cleanupUnhelpfulResponses()
 *   POST   /test-conversation               → testConversation()
 *   POST   /trigger-reflection              → triggerReflection(body)
 *   GET    /system-identity                 → getSystemIdentity()
 *   GET    /memory-scope                    → getMemoryScopeConfig()
 *   PUT    /memory-scope                    → putMemoryScope(body)
 *   GET    /llm-config                      → getLlmConfig()
 *   PUT    /llm-config                      → putLlmConfig(body)
 *   POST   /llm-config/test                 → testLlmConfig()
 *   GET    /cache-stats                     → getCacheStats()
 *   DELETE /cache-stats                     → deleteCacheStats()
 *   GET    /pubsub/presence                 → getPubsubPresence()
 *   GET    /pubsub/topics                   → getPubsubTopics()
 *   POST   /pubsub/mute                     → mutePubsub(body)
 *   GET    /pubsub/muted                    → getMutedPubsub()
 *   GET    /personality/profiles            → getPersonalityProfiles()
 *   GET    /personality                     → getPersonality(caller, queryUserId)
 *   PUT    /personality                     → putPersonality(caller, queryUserId, body)
 *   GET    /identity                        → getIdentity(caller, queryUserId, isAdmin)
 *   PUT    /identity                        → putIdentity(body, { requestedUserId, isAdmin, method, path })
 */
import { get_database } from '../../database/connection.js';
import { getEpisodicEventManager } from '../memory/episodic-event-manager.js';
import { get_redis_client } from '../../database/redis-connection.js';
import { llmService } from '../infrastructure/llm-service.js';
import { backgroundProcessor } from '../processing/background-processor.js';
import { IndexManager } from '../../database/index-management.js';
import { get_error_message } from '../../utils/error-utils.js';
import { getMemoryScope, buildScopeFilter, invalidateScopeCache, DEFAULT_USER_ID } from '../memory/memory-scope-service.js';
import { get_llm_config_from_db, save_llm_config_to_db, type LLMConfig } from '../infrastructure/llm-service.js';
import { entityResolver } from '../memory/entity-resolver.js';
import { getAgentIdentity, setAgentIdentity } from '../infrastructure/agent-identity.js';
import { SleepConsolidationService } from '../processing/sleep-consolidation-service.js';
import { escape_regex } from '../../utils/regex-escape.js';
import { PROFILES, ALL_SOURCES, AGENT_MESSAGE_WEIGHT, RECOMMENDED_BUDGETS } from './personality-profiles.js';
import {
  PersonalityAccessError,
  PersonalityWriteConflictError,
  perIdentityPersonalityEnabled,
  resolvePersonalityConfig,
  sanitizePersonalityPatch,
  updatePersonalityConfig,
} from './personality-config-service.js';
// ITER-11 (§6.2): the deprecation telemetry of the legacy global record. It is
// written from the read/write paths below, never breaks them, and is surfaced
// on the rollout view.
import { notePersonalityDeprecation } from './personality-deprecation-telemetry.js';
import { embeddingService } from '../infrastructure/embedding-service.js';
import { getCaller, type CallerIdentity } from '../../kernel/auth/caller-identity.js';

/** Result envelope returned by every service function (status + response body). */
export interface AdminResult<T = any> {
  status: number;
  body: T;
}

export type AdminQuery = Record<string, string | undefined>;

const reply = <T = any>(body: T, status = 200): AdminResult<T> => ({ status, body });

// ---- Admin memory-search helpers ----------------------------------------
// The admin search spans the four canonical memory collections. The keyword
// pass is the deterministic bottom layer — no model dependency, so wake-ritual
// rule recall never breaks: a literal-substring pass first (known-item: the
// query verbatim in the document text), then relevance-ranked $text for the
// collections that carry a text index (episodic/facts), escaped-token regex
// elsewhere. Keyword hits are merged best-first across collections (verbatim,
// then score-ranked) and returned ahead of the embedding service's semantic
// augmentation; every hit exposes id/_id/score (R29 D12).

const MEMORY_COLLECTIONS: string[] = ['episodic_events', 'semantic_facts', 'knowledge_nodes', 'reflective_journals'];

/**
 * Collection aliases accepted on the `collection` query param. The public
 * contract (dashboard + the AGMT measurement instrument) uses the short names;
 * before 2026-10-08 the raw value was passed straight to db.collection(), so
 * `collection=episodic` resolved to a NON-EXISTENT collection and returned []
 * in ~0.01 s (R29 D12). Aliases — and the canonical names — now resolve to
 * the real collections.
 */
const COLLECTION_ALIASES: Record<string, string> = {
  episodic: 'episodic_events',
  episodic_events: 'episodic_events',
  semantic: 'semantic_facts',
  facts: 'semantic_facts',
  semantic_facts: 'semantic_facts',
  knowledge: 'knowledge_nodes',
  knowledge_nodes: 'knowledge_nodes',
  reflections: 'reflective_journals',
  reflective: 'reflective_journals',
  reflective_journals: 'reflective_journals',
};

/**
 * Resolve a requested collection name to a canonical memory collection.
 * Only the known aliases/canonical names are accepted — an arbitrary value
 * must never reach db.collection() (arbitrary collection read). Returns null
 * for unknown names so the caller can reject the request with 400.
 */
const resolveCollection = (col: string): string | null => {
  const key = col.trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(COLLECTION_ALIASES, key)) return null;
  const resolved = COLLECTION_ALIASES[key];
  return MEMORY_COLLECTIONS.includes(resolved) ? resolved : null;
};

/**
 * Collections whose keyword pass uses the Mongo text index ($text): both carry
 * a text index on the field the documents actually hold (episodic_events:
 * content.message; semantic_facts: content). Relevance ranking matters there —
 * recency sorting alone hides an older exact match under newer partial-token
 * matches, which is exactly the known-item failure R29 measured.
 */
const TEXT_INDEXED_COLLECTIONS = new Set(['episodic_events', 'semantic_facts']);

const normalizeCollection = (col: string): string =>
  col.replace('_events', '').replace('_facts', '').replace('_nodes', '').replace('_journals', '').replace('reflective', 'reflections');

const sortFieldFor = (col: string): string =>
  col === 'episodic_events' ? 'timestamp' : col === 'knowledge_nodes' ? 'updated_at' : 'created_at';

// Deterministic, escaped token regex over the searchable text fields.
const buildTextClauses = (query: string): Array<Record<string, any>> => {
  const escaped = escape_regex(query.slice(0, 200));
  const terms = escaped.split(/\s+/).slice(0, 10).join('|');
  return [
    { 'content.message': { $regex: terms, $options: 'i' } },
    { 'content': { $regex: terms, $options: 'i' } },
    { 'name': { $regex: terms, $options: 'i' } },
    { 'narrative': { $regex: terms, $options: 'i' } },
  ];
};

// Literal-substring variant of the clauses above: the WHOLE query as one
// escaped literal (not token ORed). This is the known-item workhorse — a
// document's own opening text occurs verbatim inside it, and in a corpus dense
// with same-vocabulary traffic the literal pins the true target while token
// search drowns it (R29 D12: the target ranked below 200 for its own opening
// because 1,438 near-duplicate messages shared its tokens).
const buildLiteralClauses = (query: string): Array<Record<string, any>> => {
  const literal = escape_regex(query.slice(0, 200));
  return [
    { 'content.message': { $regex: literal, $options: 'i' } },
    { 'content': { $regex: literal, $options: 'i' } },
    { 'name': { $regex: literal, $options: 'i' } },
    { 'narrative': { $regex: literal, $options: 'i' } },
  ];
};

// Build the per-collection Mongo filter. Knowledge nodes and reflective
// journals only carry name/narrative text (no content.message), so their
// clauses are reduced accordingly — and combined with an OR, not an AND.
const buildCollectionFilter = (
  col: string,
  base: Record<string, any>,
  textClauses: Array<Record<string, any>> | null,
): Record<string, any> => {
  let clauses = textClauses ?? [];
  if (col === 'knowledge_nodes' || col === 'reflective_journals') {
    clauses = clauses.filter((c) => {
      const k = Object.keys(c)[0];
      return k === 'name' || k === 'narrative';
    });
  }
  const textFilter = clauses.length > 0 ? { $or: clauses } : {};
  // The base scope/user filter must always apply: combine both with $and
  // rather than replacing base with the keyword $or. A shallow spread is not
  // enough: in hybrid scope mode `base` itself carries a top-level `$or`, so
  // spreading the keyword clauses over it silently drops the scope predicate.
  if (Object.keys(base).length === 0) return textFilter;
  if (Object.keys(textFilter).length === 0) return { ...base };
  return { $and: [base, textFilter] };
};

// Map a raw Mongo doc to the response shape. `content` is polymorphic across
// collections (object with .message for episodic, string for semantic facts,
// name for knowledge nodes, narrative for reflective journals).
const mapMemoryItem = (col: string, item: any, score: number | null = null): any => {
  const c = item.content;
  let content: string;
  if (c && typeof c === 'object' && c.message) content = c.message;
  else if (typeof c === 'string' && c) content = c;
  else if (c && typeof c === 'object' && c.fact) content = c.fact;
  else if (item.fact) content = item.fact;
  else if (item.name) content = item.name;
  else if (item.narrative) content = item.narrative;
  else if (item.label) content = item.label;
  else if (item.title) content = item.title;
  else content = JSON.stringify(item);
  return {
    id: item.id != null ? String(item.id) : String(item._id ?? ''),
    _id: String(item._id ?? ''),
    collection: normalizeCollection(col),
    timestamp: item.timestamp || item.created_at || item.updated_at,
    user_id: item.user_id || 'system',
    content: content.substring(0, 300),
    score,
  };
};

/**
 * Keyword search for one collection.
 *
 * Text-indexed collections search via $text so results are RELEVANCE-ranked
 * and carry a textScore. The $text path retries once with quotes/backslashes
 * stripped (the only $text parse hazards) and falls back to the escaped-token
 * regex when the text index is missing or the query stays unparseable.
 * Non-indexed collections and the fallback keep the legacy regex behavior.
 */
const searchKeyword = async (
  db: any,
  col: string,
  base: Record<string, any>,
  query: string,
  limit: number,
): Promise<Array<{ key: string; cls: string; item: any }>> => {
  const out: Array<{ key: string; cls: string; item: any }> = [];
  const push = (items: any[], scores: Map<string, number> | null, cls: string): void => {
    items.forEach((item: any) =>
      out.push({
        key: `${col}:${String(item._id ?? '')}`,
        cls,
        item: mapMemoryItem(col, item, scores ? (scores.get(String(item._id)) ?? null) : null),
      }),
    );
  };

  if (TEXT_INDEXED_COLLECTIONS.has(col)) {
    const capped = query.slice(0, 200);
    if (capped.trim()) {
      const attempts = [capped];
      const sanitized = capped.replace(/["\\]/g, ' ');
      if (sanitized !== capped) attempts.push(sanitized);
      for (const search of attempts) {
        try {
          const res = await db.collection(col)
            .find(
              { ...base, $text: { $search: search } },
              {
                projection: {
                  content: 1, timestamp: 1, created_at: 1, name: 1, narrative: 1, fact: 1, user_id: 1, id: 1,
                  _tscore: { $meta: 'textScore' },
                },
              },
            )
            .sort({ _tscore: { $meta: 'textScore' } })
            .limit(limit)
            .toArray();
          const scores = new Map<string, number>((res as any[]).map((d: any) => [String(d._id), d._tscore]));
          push(res, scores, 'text');
          return out;
        } catch {
          // Try the next attempt; fall through to the regex path if all fail.
        }
      }
    }
  }

  // Escaped-token regex fallback (collections without a text index, or when
  // the $text path failed). Recency-ordered, legacy behavior.
  const textClauses = buildTextClauses(query);
  const filter = buildCollectionFilter(col, base, textClauses);
  const items = await db.collection(col).find(filter).sort({ [sortFieldFor(col)]: -1 }).limit(limit).toArray();
  push(items, null, 're');
  return out;
};

/**
 * Literal-substring pass for one collection: docs whose text contains the
 * caller's query VERBATIM. Runs ahead of the token/$text pass so a known-item
 * query (a document's own opening text) returns that document first. The scan
 * early-stops at `limit`; hits are unsorted (natural order) — each one carries
 * the literal, which is what the AGMT hit rule checks.
 */
const searchLiteral = async (
  db: any,
  col: string,
  base: Record<string, any>,
  query: string,
  limit: number,
): Promise<Array<{ key: string; cls: string; pref?: boolean; item: any }>> => {
  const literal = query.slice(0, 200);
  if (!literal.trim()) return [];
  const filter = buildCollectionFilter(col, base, buildLiteralClauses(literal));
  const items = await db.collection(col).find(filter).limit(limit).toArray();
  const head = literal.toLowerCase();
  return items.map((item: any) => {
    const mapped = mapMemoryItem(col, item, null);
    return {
      key: `${col}:${String(item._id ?? '')}`,
      cls: 'lit',
      pref: String(mapped.content).toLowerCase().startsWith(head),
      item: mapped,
    };
  });
};

/**
 * Clear all data from MongoDB and Redis
 * WARNING: This will permanently delete ALL data
 */
export async function clearAll(): Promise<AdminResult> {
  try {
    console.log('🗑️ Starting database clear operation...');

    const results = {
      mongodb: { cleared: false as boolean, collections: 0 as number, documents: 0 as number, error: null as string | null },
      redis: { cleared: false as boolean, keys: 0 as number, error: null as string | null },
      timestamp: new Date().toISOString()
    };

    // Clear MongoDB collections - target known collections directly
    try {
      const db = get_database();

      // List of known collection names used by the application
      const knownCollections = [
        'episodic_events',
        'semantic_facts',
        'knowledge_nodes',
        'knowledge_relationships',
        'conversations',
        'messages',
        'users',
        'sessions',
        'working_memory',
        'memory_contexts',
        'chat_sessions',
        'user_profiles'
      ];

      let totalDocuments = 0;
      let clearedCollections = 0;

      for (const collectionName of knownCollections) {
        try {
          const coll = db.collection(collectionName);

          // Count documents before deletion
          const docCount = await coll.countDocuments();

          if (docCount > 0) {
            // Use deleteMany instead of drop to avoid permission issues
            const deleteResult = await coll.deleteMany({});
            totalDocuments += deleteResult.deletedCount || docCount;
            clearedCollections++;
            console.log(`✅ Cleared MongoDB collection: ${collectionName} (${deleteResult.deletedCount || docCount} documents)`);
          } else {
            console.log(`✅ MongoDB collection ${collectionName} was already empty`);
          }
        } catch (collError: any) {
          // If collection doesn't exist or we can't access it, that's fine
          console.log(`ℹ️ Skipped MongoDB collection ${collectionName}: ${collError.message}`);
        }
      }

      results.mongodb.cleared = true;
      results.mongodb.collections = clearedCollections;
      results.mongodb.documents = totalDocuments;

      console.log(`✅ MongoDB cleared: ${clearedCollections} collections, ${totalDocuments} documents`);
    } catch (mongodb_error: any) {
      console.error('❌ MongoDB clear error:', mongodb_error);
      results.mongodb.error = mongodb_error.message;
    }

    // Clear Redis keys
    try {
      const redis_client = await get_redis_client();

      if (redis_client) {
        // Get all keys first (for counting)
        const keys = await redis_client.keys('*');
        const keyCount = keys.length;

        if (keyCount > 0) {
          // Use FLUSHDB to clear the current database
          await redis_client.flushDb();
          results.redis.cleared = true;
          results.redis.keys = keyCount;
          console.log(`✅ Redis cleared: ${keyCount} keys`);
        } else {
          results.redis.cleared = true;
          results.redis.keys = 0;
          console.log('✅ Redis was already empty');
        }
      } else {
        console.warn('⚠️ Redis client not available - skipping Redis clear');
        results.redis.error = 'Redis client not available';
      }
    } catch (redis_error: any) {
      console.error('❌ Redis clear error:', redis_error);
      results.redis.error = redis_error.message;
    }

    // Determine overall success
    const success = results.mongodb.cleared || results.redis.cleared;
    const status = success ? 200 : 500;

    console.log('🗑️ Database clear operation completed:', results);

    return reply({
      success,
      message: success ? 'Database clear operation completed' : 'Database clear operation failed',
      results
    }, status);

  } catch (error: any) {
    console.error('❌ Database clear operation failed:', error);
    return reply({
      success: false,
      error: 'Internal server error',
      message: error.message,
      timestamp: new Date().toISOString()
    }, 500);
  }
}

/**
 * GET /api/v1/admin/dashboard-stats
 * Returns all data needed by the dashboard: collection counts,
 * recent autonomous activity, and pending approvals.
 */
export async function getDashboardStats(): Promise<AdminResult> {
  try {
    const db = get_database();
    const counts = await Promise.all([
      db.collection('episodic_events').countDocuments({}),
      db.collection('semantic_facts').countDocuments({}),
      db.collection('knowledge_nodes').countDocuments({}),
      db.collection('reflective_journals').countDocuments({}),
      db.collection('reflection_nodes').countDocuments({}),
      db.collection('reflection_edges').countDocuments({}),
      db.collection('philosophical_insights').countDocuments({}),
      db.collection('agent_journal_auto').countDocuments({}),
    ]);

    // Recent autonomous activity
    const recent = await db.collection('episodic_events')
      .find({ event_type: { $in: ['heartbeat_action', 'task_execution', 'autonomous_action'] } })
      .sort({ timestamp: -1 })
      .limit(20)
      .toArray();

    // Pending approvals
    const pending = await db.collection('episodic_events')
      .find({
        'metadata.status': 'pending_approval',
        shared_id: 'neural-link'
      })
      .sort({ timestamp: -1 })
      .limit(10)
      .toArray();

    // Agent stats
    const agents = await db.collection('episodic_events').aggregate([
      { $group: { _id: '$user_id', count: { $sum: 1 }, last_active: { $max: '$timestamp' } } },
      { $sort: { count: -1 } },
      { $limit: 20 }
    ]).toArray();

    return reply({
      success: true,
      counts: {
        episodic_events: counts[0],
        semantic_facts: counts[1],
        knowledge_nodes: counts[2],
        reflective_journals: counts[3],
        reflection_nodes: counts[4],
        reflection_edges: counts[5],
        philosophical_insights: counts[6],
        auto_journals: counts[7],
      },
      recent_activity: recent.map(e => ({
        id: e.id,
        timestamp: e.timestamp,
        event_type: e.event_type,
        user_id: e.user_id,
        content: e.content?.message?.substring(0, 200) || '',
        status: e.metadata?.status || e.metadata?.task_status || '—',
        entity: (e.content?.message || '').match(/Entity: (.+)/)?.[1] || '',
        assigned_agent: e.metadata?.assigned_agent || '',
        confidence: e.metadata?.confidence || 0,
      })),
      pending_approvals: pending.map(p => ({
        id: p.id,
        timestamp: p.timestamp,
        entity: (p.content?.message || '').match(/Entity: (.+)/)?.[1] || 'unknown',
        assigned_agent: p.metadata?.assigned_agent || '',
        confidence: p.metadata?.confidence || 0,
        // Never hardcode scope — read the stored classification. The
        // heartbeat writes completed investigations as pending_approval;
        // the auto-triage closes those as Scope A within one cycle, so
        // anything still listed here is a genuine review item.
        scope: p.metadata?.scope || (p.event_type === 'heartbeat_action' ? 'A' : '—'),
        action: (p.content?.message || '').match(/Output: (.+)/)?.[1] || '',
        status: p.metadata?.status || 'pending_approval',
      })),
      agents: agents.map(a => ({
        user_id: a._id,
        events: a.count,
        last_active: a.last_active,
      })),
      memory_scope: await (async () => {
        try {
          const scope = await getMemoryScope();
          return {
            mode: scope.mode,
            shared_id: scope.shared_id,
            hybrid_visible_user_ids: scope.hybrid_visible_user_ids,
          };
        } catch { return {}; }
      })(),
    });
  } catch (error: any) {
    console.error('Dashboard stats error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

export interface MemorySearchOptions {
  /** Caller resolved by the auth middleware (defaults to the ALS caller). */
  caller?: CallerIdentity;
  /** True for admins/trusted callers allowed to search cross-user. */
  isAdmin?: boolean;
}

/**
 * GET /api/v1/admin/memory-search
 * Authenticated, caller-scoped search across memory collections.
 * Params: ?query=... &collection=episodic|semantic|knowledge|reflections|all &user_id=... &limit=20
 *
 * Authorization: an admin/trusted caller may search across users (honoring
 * `user_id` when supplied, or all users when omitted). A normal caller key is
 * pinned to its own identity and scope (buildScopeFilter) — any `user_id`
 * query parameter is ignored. Unauthenticated callers are rejected.
 *
 * Hybrid search: deterministic keyword pass first — literal-substring
 * (known-item) then relevance-ranked $text for episodic/semantic and
 * escaped-token regex elsewhere — then semantic vector augmentation when
 * the embedding model is available.
 * Every hit carries its identity (`id`, `_id`) and, where defined, a `score`
 * (textScore for index-ranked keyword hits, cosine blend for semantic hits;
 * null when neither applies).
 */
export async function getMemorySearch(
  params: AdminQuery = {},
  options: MemorySearchOptions = {},
): Promise<AdminResult> {
  try {
    const db = get_database();
    const query = params.query || '';
    const requestedCollection = (params.collection || 'all').trim();
    const caller = options.caller ?? getCaller();
    const isAdmin = options.isAdmin ?? caller.trusted;

    let cols: string[];
    if (requestedCollection.toLowerCase() === 'all') {
      cols = [...MEMORY_COLLECTIONS];
    } else {
      const resolved = resolveCollection(requestedCollection);
      if (resolved === null) {
        return reply({ success: false, error: 'Invalid collection' }, 400);
      }
      cols = [resolved];
    }

    const parsedLimit = parseInt(params.limit ?? '20', 10);
    const limit = Number.isFinite(parsedLimit)
      ? Math.min(Math.max(parsedLimit, 1), 100)
      : 20;

    const requestedUserId =
      typeof params.user_id === 'string' ? params.user_id.trim() : '';
    let user_id: string;
    let base: Record<string, any>;
    if (isAdmin) {
      user_id = requestedUserId;
      base = user_id ? { user_id } : {};
    } else {
      // Untrusted callers only ever see their own/scope-scoped memories; a
      // client-supplied user_id is ignored. Fail closed when the caller was
      // never resolved (safe default) instead of querying a default identity.
      if (!caller.resolved) {
        return reply({ success: false, error: 'Unauthorized' }, 401);
      }
      user_id = caller.user_id;
      base = await buildScopeFilter(caller.user_id);
    }

    // Deterministic keyword pass. Text-indexed collections come back
    // relevance-ranked with a textScore; the rest fall back to the
    // escaped-token regex, recency-ordered.

    const keyword: Array<{ key: string; cls: string; pref?: boolean; item: any }> = [];
    for (const col of cols) {
      if (query) {
        // Verbatim known-item pass first, then relevance-ranked tokens.
        keyword.push(...(await searchLiteral(db, col, base, query, limit)));
        keyword.push(...(await searchKeyword(db, col, base, query, limit)));
      } else {
        const items = await db.collection(col).find(base).sort({ [sortFieldFor(col)]: -1 }).limit(limit).toArray();
        items.forEach((item: any) =>
          keyword.push({ key: `${col}:${String(item._id ?? '')}`, cls: 're', item: mapMemoryItem(col, item) }),
        );
      }
    }

    // Cross-collection ranking. The per-collection lists above are otherwise
    // concatenated in fixed collection order, which lets the FIRST
    // collection's page crowd out later collections at the final limit
    // slice (R29 facts-arm, 2026-10-09: a page of episodic $text hits hid
    // the semantic_facts literal hit for a fact's own opening text in
    // collection=all). Merge best-first instead: verbatim (literal) hits
    // first, then $text hits by relevance score across ALL collections,
    // then regex-fallback hits. Ties keep collection order (stable sort).
    const cls_rank: Record<string, number> = { lit: 0, text: 1, re: 2 };
    keyword.sort((a, b) => {
      const ra = cls_rank[a.cls] ?? 3;
      const rb = cls_rank[b.cls] ?? 3;
      if (ra !== rb) return ra - rb;
      // Within the literal class, documents that START with the query (the
      // query is their own opening text) outrank matches buried deeper in
      // other documents: shared-opening families otherwise flood the slice
      // (R29 facts-arm 2026-10-09: 49 episodic docs embedding the JSON beat
      // the 13 facts that open with it). Query capped at 200 chars, mapped
      // content at 300 — the comparison is safe in-memory.
      const pa = a.pref === true ? 1 : 0;
      const pb = b.pref === true ? 1 : 0;
      if (pa !== pb) return pb - pa;
      const sa = a.item.score ?? Number.NEGATIVE_INFINITY;
      const sb = b.item.score ?? Number.NEGATIVE_INFINITY;
      return sb - sa;
    });

    const results: any[] = [];
    // The first pass that surfaces a key defines its rank (literal -> $text
    // -> semantic); a later scored pass for the same key upgrades the score
    // only. Literal hits keep known-item priority, $text hits carry
    // relevance scores, semantic fills the remainder.
    const at = new Map<string, number>();
    const add = (key: string, item: any): void => {
      const idx = at.get(key);
      if (idx == null) {
        at.set(key, results.length);
        results.push(item);
      } else if (results[idx].score == null && item.score != null) {
        results[idx] = item;
      }
    };

    // Semantic augmentation (best-effort): vector-ranked matches help fuzzy
    // and paraphrase queries. Any failure falls back to keyword results.
    if (query && embeddingService.isReady) {
      try {
        const semantic: Array<{ key: string; score: number; item: any }> = [];
        // For untrusted callers the scope filter is applied via keywordFilter
        // (buildScopeFilter) with no separate user_id predicate, so shared/
        // hybrid scopes stay intact without ever widening beyond the scope.
        const semanticUserId = isAdmin ? user_id : '';
        const semanticOptions: Record<string, any> = { limit };
        if (Object.keys(base).length > 0) semanticOptions.keywordFilter = base;
        // Cross-user admin search has no user_id predicate; authorize it
        // explicitly so searchSimilar fails closed for accidental unscoped reads.
        if (isAdmin && !semanticUserId) semanticOptions.allowCrossUser = true;
        for (const col of cols) {
          const hits = await embeddingService.searchSimilar(
            col,
            semanticUserId,
            query,
            semanticOptions,
          );
          for (const hit of hits) {
            const key = `${col}:${String(hit._id ?? '')}`;
            if (semantic.some((s) => s.key === key)) continue;
            const score = hit.score ?? 0;
            semantic.push({ key, score, item: mapMemoryItem(col, hit, score) });
          }
        }
        semantic.sort((a, b) => b.score - a.score);

        // Deterministic keyword hits FIRST: an exact known-item match must
        // survive the limit slice (appending them after a full semantic page
        // is how document-derived probes were buried — R29 D12). A keyword
        // hit that also matched semantically keeps the semantic score for
        // like-for-like ranking.
        const semanticScoreByKey = new Map(semantic.map((s) => [s.key, s.score]));
        for (const k of keyword) {
          if (k.item.score == null) {
            const semScore = semanticScoreByKey.get(k.key);
            if (semScore != null) k.item.score = semScore;
          }
          add(k.key, k.item);
        }
        for (const s of semantic) add(s.key, s.item);
      } catch (err: any) {
        console.warn('Memory search semantic augmentation failed, using keyword results:', err.message);
        keyword.forEach((k) => add(k.key, k.item));
      }
    } else {
      keyword.forEach((k) => add(k.key, k.item));
    }

    // With no query, order by recency desc (legacy behavior).
    if (!query) {
      results.sort((a, b) => new Date(b.timestamp || 0).getTime() - new Date(a.timestamp || 0).getTime());
    }

    return reply({ success: true, results: results.slice(0, limit) });
  } catch (error: any) {
    console.error('Memory search error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * Get database statistics (useful for confirming clear operation)
 */
export async function getDatabaseStats(): Promise<AdminResult> {
  try {
    const stats = {
      mongodb: { collections: 0 as number, total_documents: 0 as number, collection_details: [] as Array<{ name: string; documents: number }>, error: null as string | null },
      redis: { total_keys: 0 as number, memory_usage: null as number | null, error: null as string | null },
      timestamp: new Date().toISOString()
    };

    // Get MongoDB stats - check known collections directly
    try {
      const db = get_database();

      // List of known collection names used by the application
      const knownCollections = [
        'episodic_events',
        'semantic_facts',
        'knowledge_nodes',
        'knowledge_relationships',
        'conversations',
        'messages',
        'users',
        'sessions',
        'working_memory',
        'memory_contexts',
        'chat_sessions',
        'user_profiles'
      ];

      let totalDocs = 0;
      const collectionDetails = [];
      let existingCollections = 0;

      for (const collectionName of knownCollections) {
        try {
          const coll = db.collection(collectionName);
          const docCount = await coll.countDocuments();

          if (docCount > 0) {
            totalDocs += docCount;
            collectionDetails.push({
              name: collectionName,
              documents: docCount
            });
            existingCollections++;
          }
        } catch (collError: any) {
          // Collection doesn't exist or can't access - that's fine, skip it
          console.log(`ℹ️ Skipped collection ${collectionName} in stats: ${collError.message}`);
        }
      }

      stats.mongodb.collections = existingCollections;
      stats.mongodb.total_documents = totalDocs;
      stats.mongodb.collection_details = collectionDetails;
    } catch (mongodb_error: any) {
      console.error('❌ MongoDB stats error:', mongodb_error);
      stats.mongodb.error = mongodb_error.message;
    }

    // Get Redis stats
    try {
      const redis_client = await get_redis_client();

      if (redis_client) {
        const keys = await redis_client.keys('*');
        stats.redis.total_keys = keys.length;

        // Try to get memory usage info
        try {
          const info = await redis_client.info('memory');
          const memoryMatch = info.match(/used_memory:(\d+)/);
          if (memoryMatch) {
            stats.redis.memory_usage = parseInt(memoryMatch[1]);
          }
        } catch (info_error) {
          // Memory info not critical, continue without it
        }
      } else {
        stats.redis.error = 'Redis client not available';
      }
    } catch (redis_error: any) {
      console.error('❌ Redis stats error:', redis_error);
      stats.redis.error = redis_error.message;
    }

    return reply({
      success: true,
      stats
    });

  } catch (error) {
    console.error('❌ Database stats operation failed:', error);
    return reply({
      success: false,
      error: get_error_message(error)
    }, 500);
  }
}

/**
 * Test LLM service connection and configuration
 */
export async function testLlm(): Promise<AdminResult> {
  try {
    console.log('🧪 Testing LLM service...');

    // Get service status
    const serviceStatus = llmService.getServiceStatus();
    console.log('🧪 LLM Service Status:', serviceStatus);

    // Test the actual service
    const testResult = await llmService.testService();
    console.log('🧪 LLM Test Result:', testResult);

    return reply({
      success: testResult.success,
      service_status: serviceStatus,
      test_result: testResult,
      environment_check: {
        api_key_present: !!process.env.MOONSHOT_API_KEY,
        api_key_configured: !!process.env.MOONSHOT_API_KEY
      }
    });

  } catch (error) {
    console.error('❌ LLM test failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

/**
 * Test semantic fact storage - for debugging the storage issue
 */
export async function testSemanticFact(): Promise<AdminResult> {
  try {
    const db = get_database();

    // Test inserting a simple semantic fact directly
    const testFact = {
      user_id: 'test-user',
      content: 'Test fact: This is a debugging test',
      source: 'test',
      confidence: 0.9,
      metadata: {
        test: true,
        timestamp: new Date().toISOString()
      },
      created_at: new Date()
    };

    console.log('🧪 Testing semantic fact insertion...');
    console.log('🧪 Database name:', db.databaseName);
    console.log('🧪 Test fact:', JSON.stringify(testFact, null, 2));

    // Test 1: Direct MongoDB insertion
    const directResult = await db.collection('semantic_facts').insertOne(testFact);
    console.log('🧪 Direct insert result:', {
      acknowledged: directResult.acknowledged,
      insertedId: directResult.insertedId?.toString()
    });

    // Test 2: Verify the document exists
    const findResult = await db.collection('semantic_facts').findOne({
      _id: directResult.insertedId
    });
    console.log('🧪 Can find inserted document?', !!findResult);

    // Test 3: Count total documents
    const totalCount = await db.collection('semantic_facts').countDocuments();
    console.log('🧪 Total documents in semantic_facts:', totalCount);

    // Test 4: List some recent documents
    const recentDocs = await db.collection('semantic_facts')
      .find({})
      .sort({ created_at: -1 })
      .limit(3)
      .toArray();
    console.log('🧪 Recent documents:', recentDocs.length);

    return reply({
      success: true,
      test_results: {
        direct_insert: {
          acknowledged: directResult.acknowledged,
          inserted_id: directResult.insertedId?.toString()
        },
        document_found: !!findResult,
        total_count: totalCount,
        recent_docs_count: recentDocs.length,
        database_name: db.databaseName
      },
      message: 'Semantic fact test completed'
    });

  } catch (error) {
    console.error('❌ Semantic fact test failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

/**
 * Debug database collections - check what exists
 */
export async function getDebugCollections(): Promise<AdminResult> {
  try {
    const db = get_database();

    // Get all collections
    const collections = await db.listCollections().toArray();

    const collectionDetails = await Promise.all(
      collections.map(async (coll) => {
        try {
          const count = await db.collection(coll.name).countDocuments();
          return {
            name: coll.name,
            documents: count
          };
        } catch (error: any) {
          return {
            name: coll.name,
            documents: 0,
            error: error.message
          };
        }
      })
    );

    return reply({
      success: true,
      database_name: db.databaseName,
      collections: collectionDetails,
      total_collections: collections.length
    });

  } catch (error: any) {
    console.error('❌ Debug collections failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

/**
 * Force background processing for debugging
 */
export async function forceProcessBackground(): Promise<AdminResult> {
  try {
    console.log('🔄 Force processing all unprocessed events...');

    const result = await backgroundProcessor.forceProcessAll();

    console.log('✅ Force processing completed:', result);

    return reply({
      success: true,
      result: result,
      message: `Processed ${result.processed} events, ${result.failed} failed`
    });

  } catch (error: any) {
    console.error('❌ Force processing failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

/**
 * POST /api/v1/admin/update-task-status
 * Body: { id: "task-id", status: "approved" | "rejected" }
 * Used by the dashboard to approve/reject pending autonomous tasks.
 */
export async function updateTaskStatus(body: any): Promise<AdminResult> {
  try {
    const { id, status } = body;

    if (!id || !status || !['approved', 'rejected'].includes(status)) {
      return reply({ success: false, error: 'id and status (approved|rejected) required' }, 400);
    }

    const db = get_database();
    const result = await db.collection('episodic_events').updateOne(
      { id: id },
      { $set: { 'metadata.status': status, 'metadata.task_status': status, 'metadata.reviewed_at': new Date() } }
    );

    if (result.matchedCount === 0) {
      return reply({ success: false, error: 'Task not found' }, 404);
    }

    return reply({
      success: true,
      message: `Task ${status}`,
      status: status,
    });
  } catch (error: any) {
    console.error('Error updating task status:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * Get background processor status
 */
export async function getBackgroundStatus(): Promise<AdminResult> {
  try {
    const stats = await backgroundProcessor.getProcessingStats();

    return reply({
      success: true,
      stats: stats
    });

  } catch (error: any) {
    console.error('❌ Background status failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

/**
 * Test extraction pipeline on a simple message
 */
export async function testExtraction(body: any): Promise<AdminResult> {
  try {
    const { message = "I love driving my 1961 Jaguar E-Type" } = body;

    console.log('🧪 Testing extraction pipeline with message:', message);

    // Import extraction service
    const { extraction_service } = await import('../processing/extraction-service.js');

    // Test extraction with proper context
    const extractionContext = {
      session_id: 'test-session',
      user_id: 'test-user',
      timestamp: new Date(),
      extraction_focus: 'test_extraction'
    };

    const extractionResult = await extraction_service.extractStructuredData(
      message,
      extractionContext
    );

    console.log('🧪 Extraction result:', extractionResult);

    return reply({
      success: true,
      input: message,
      extraction_result: extractionResult,
      semantic_facts_count: extractionResult?.semantic_facts?.length || 0
    });

  } catch (error: any) {
    console.error('❌ Extraction test failed:', error);
    return reply({
      success: false,
      error: 'Internal server error'
    }, 500);
  }
}

// Episodic Events Duplication Management Endpoints

/**
 * Get episodic events duplication statistics
 * GET /api/admin/episodic-events/duplication-stats
 */
export async function getDuplicationStats(): Promise<AdminResult> {
  try {
    const episodicManager = getEpisodicEventManager();
    const duplicationStats = await episodicManager.getDuplicationStats();

    return reply({
      success: true,
      data: duplicationStats,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error getting duplication stats:', error);
    return reply({ success: false, error: get_error_message(error) }, 500);
  }
}

/**
 * Analyze episodic events duplicates (dry run)
 * GET /api/admin/episodic-events/analyze-duplicates
 */
export async function analyzeDuplicates(): Promise<AdminResult> {
  try {
    const episodicManager = getEpisodicEventManager();

    console.log('🔍 Analyzing episodic events duplicates...');
    const analysisResults = await episodicManager.identifyAndCleanupDuplicates(true); // Dry run

    return reply({
      success: true,
      data: {
        analysis: analysisResults,
        message: 'Dry run analysis completed - no data was modified'
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error analyzing duplicates:', error);
    return reply({ success: false, error: get_error_message(error) }, 500);
  }
}

/**
 * Execute episodic events duplicate cleanup
 * POST /api/admin/episodic-events/cleanup-duplicates
 */
export async function cleanupDuplicates(body: any): Promise<AdminResult> {
  try {
    const { confirm } = body;

    if (!confirm) {
      return reply({
        success: false,
        error: 'Cleanup requires explicit confirmation. Set confirm: true in request body.'
      }, 400);
    }

    const episodicManager = getEpisodicEventManager();

    console.log('🧹 Executing episodic events duplicate cleanup...');
    const cleanupResults = await episodicManager.identifyAndCleanupDuplicates(false); // Execute cleanup

    return reply({
      success: true,
      data: {
        cleanup: cleanupResults,
        message: 'Duplicate cleanup completed successfully'
      },
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error executing cleanup:', error);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * Get episodic event manager statistics
 * GET /api/admin/episodic-events/stats
 */
export async function getEpisodicStats(): Promise<AdminResult> {
  try {
    const episodicManager = getEpisodicEventManager();
    const eventStats = await episodicManager.getEventStats();

    return reply({
      success: true,
      data: eventStats,
      timestamp: new Date().toISOString()
    });
  } catch (error) {
    console.error('Error getting event stats:', error);
    return reply({ success: false, error: get_error_message(error) }, 500);
  }
}

// Background processor control endpoints
export async function enableBackgroundProcessor(): Promise<AdminResult> {
  try {
    backgroundProcessor.start(300000);
    return reply({
      success: true,
      message: 'Background processor fallback enabled (primary processing is event-driven)',
      interval: '5 minutes',
      note: 'Event-driven processing handles immediate processing on user/system events'
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function disableBackgroundProcessor(): Promise<AdminResult> {
  try {
    backgroundProcessor.stop();
    return reply({
      success: true,
      message: 'Background processor disabled'
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function processUnprocessedEvents(): Promise<AdminResult> {
  try {
    const results = await backgroundProcessor.forceProcessAll();
    return reply({
      success: true,
      message: 'Forced processing completed',
      results: results
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function getBackgroundProcessorStatus(): Promise<AdminResult> {
  try {
    const stats = await backgroundProcessor.getProcessingStats();
    return reply({
      success: true,
      stats: stats
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * Trigger batch entity resolution for a user.
 * POST /api/admin/resolve-entities
 */
export async function resolveEntities(): Promise<AdminResult> {
  try {
    const userId = DEFAULT_USER_ID;
    const result = await entityResolver.batchResolveEntities(userId);

    return reply({
      success: true,
      message: `Batch entity resolution completed for ${userId}`,
      result
    });
  } catch (error) {
    console.error('❌ Batch entity resolution failed:', error);
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function getEventStats(): Promise<AdminResult> {
  try {
    const eventManager = getEpisodicEventManager();
    const stats = await eventManager.getEventStats();
    return reply({
      success: true,
      stats: stats
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function rebuildIndexes(): Promise<AdminResult> {
  try {
    const db = get_database();
    const indexManager = new IndexManager(db);
    const result = await indexManager.cleanupAndRecreateIndexes();
    return reply({
      success: true,
      message: 'Index rebuild completed',
      result: result
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function getIndexStats(): Promise<AdminResult> {
  try {
    const db = get_database();
    const indexManager = new IndexManager(db);
    const stats = await indexManager.getIndexStats();
    return reply({
      success: true,
      stats: stats
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function cleanupUnhelpfulResponses(): Promise<AdminResult> {
  try {
    const db = get_database();

    const unhelpfulPatterns = [
      'What specific aspects would you like to explore',
      'I\'d be happy to discuss this with you',
      'tell me more about what you',
      'Could you tell me more',
      'provide more details',
      'anything specific about this you\'d like to explore further'
    ];

    const escapedPatterns = unhelpfulPatterns.map(p => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const regexPattern = new RegExp(escapedPatterns.join('|'), 'i');

    const unhelpfulResponses = await db.collection('episodic_events').find({
      'content.role': 'assistant',
      'content.message': regexPattern
    }).toArray();

    console.log(`Found ${unhelpfulResponses.length} unhelpful assistant responses`);

    const deleteResult = await db.collection('episodic_events').deleteMany({
      'content.role': 'assistant',
      'content.message': regexPattern
    });

    return reply({
      success: true,
      message: 'Cleaned up unhelpful responses',
      found: unhelpfulResponses.length,
      deleted: deleteResult.deletedCount,
      patterns_used: unhelpfulPatterns
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

export async function testConversation(): Promise<AdminResult> {
  return reply({
    success: false,
    error: 'Conversation service not available in Katra. Use the MCP tools or REST API for memory operations.'
  }, 501);
}

/**
 * POST /api/v1/admin/trigger-reflection
 * Manually trigger a sleep consolidation run.
 */
export async function triggerReflection(body: any): Promise<AdminResult> {
  try {
    const { period_type, user_id } = body;
    const service = SleepConsolidationService.get_instance();
    const result = await service.consolidate(period_type || 'daily', user_id);
    return reply({ success: result.success, result });
  } catch (error: any) {
    return reply({ success: false, error: error.message }, 500);
  }
}

// ── System Identity ────────────────────────────────

/**
 * GET /api/v1/admin/system-identity — Get system identity (user_id, hostname)
 */
export async function getSystemIdentity(): Promise<AdminResult> {
  try {
    const os = await import('os');
    const hostname = os.hostname();
    const userId = process.env.KATRA_USER_ID || hostname + '-agent';
    return reply({
      success: true,
      identity: {
        user_id: userId,
        hostname: hostname,
        watcher_configured: true,
      }
    });
  } catch (error) {
    return reply({ success: false, error: 'Could not determine identity' }, 500);
  }
}

// ── Memory Scope Configuration ────────────────────────────

/**
 * GET /api/admin/memory-scope — Get current memory scope settings
 */
export async function getMemoryScopeConfig(): Promise<AdminResult> {
  try {
    const scope = await getMemoryScope();
    return reply({
      success: true,
      scope: {
        mode: scope.mode,
        shared_id: scope.shared_id,
        hybrid_visible_user_ids: scope.hybrid_visible_user_ids,
      },
      description: {
        personal: 'Memories isolated by user_id (default)',
        shared: 'Communal memory via shared_id',
        hybrid: 'Personal + shared + other visible user_ids',
      }
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

/**
 * PUT /api/admin/memory-scope — Update memory scope settings
 */
export async function putMemoryScope(body: any): Promise<AdminResult> {
  try {
    const { mode, shared_id, hybrid_visible_user_ids } = body;

    if (!mode || !['personal', 'shared', 'hybrid'].includes(mode)) {
      return reply({
        success: false,
        error: 'mode must be one of: personal, shared, hybrid'
      }, 400);
    }

    if ((mode === 'shared' || mode === 'hybrid') && !shared_id) {
      const current = await getMemoryScope();
      if (!current.shared_id) {
        return reply({
          success: false,
          error: 'shared_id is required when mode is "shared" or "hybrid"'
        }, 400);
      }
    }

    const db = get_database();
    const updateDoc: Record<string, unknown> = {
      key: 'memory_scope',
      mode,
      updated_at: new Date(),
    };

    if (shared_id !== undefined) updateDoc.shared_id = shared_id;
    if (hybrid_visible_user_ids !== undefined) updateDoc.hybrid_visible_user_ids = hybrid_visible_user_ids;

    await db.collection('system_settings').updateOne(
      { key: 'memory_scope' },
      { $set: updateDoc },
      { upsert: true }
    );

    invalidateScopeCache();

    const scope = await getMemoryScope();

    return reply({
      success: true,
      message: `Memory scope set to: ${mode}`,
      scope: {
        mode: scope.mode,
        shared_id: scope.shared_id,
        hybrid_visible_user_ids: scope.hybrid_visible_user_ids,
      }
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error'
    }, 500);
  }
}

// ── LLM Configuration ──────────────────────────────────────

/**
 * GET /api/v1/admin/llm-config — Get current LLM configuration
 * Returns config with API key masked.
 */
export async function getLlmConfig(): Promise<AdminResult> {
  try {
    const dbConfig = await get_llm_config_from_db();
    const status = llmService.getServiceStatus();

    if (dbConfig) {
      return reply({
        success: true,
        configured: true,
        source: 'database',
        config: {
          provider: dbConfig.provider,
          base_url: dbConfig.base_url,
          model: dbConfig.model,
          api_key: dbConfig.api_key ? '••••••••' : '',
        },
        status,
      });
    }

    // Fall back to env vars
    const envProvider =
      process.env.DEEPSEEK_API_KEY ? 'deepseek' :
      process.env.OPENAI_API_KEY ? 'openai' :
      process.env.MOONSHOT_API_KEY ? 'moonshot' : 'none';

    return reply({
      success: true,
      configured: envProvider !== 'none',
      source: envProvider !== 'none' ? 'env' : 'none',
      config: {
        provider: envProvider,
        base_url: '',
        model: '',
        api_key: envProvider !== 'none' ? '••••••••' : '',
      },
      status,
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
}

/**
 * PUT /api/v1/admin/llm-config — Update LLM configuration
 * Saves to MongoDB system_settings and reconfigures the LLM service live.
 */
export async function putLlmConfig(body: any): Promise<AdminResult> {
  try {
    const { provider, api_key, base_url, model } = body;

    if (typeof provider !== 'string' || !provider.trim()) {
      return reply({ success: false, error: 'provider is required (deepseek, openai, moonshot, ollama, custom)' }, 400);
    }
    if (api_key !== undefined && api_key !== null && typeof api_key !== 'string') {
      return reply({ success: false, error: 'api_key must be a string' }, 400);
    }

    // Apply defaults for known providers
    const defaults: Record<string, { base_url: string; model: string }> = {
      deepseek: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-flash' },
      openai:   { base_url: 'https://api.openai.com/v1',   model: 'gpt-4o' },
      moonshot: { base_url: 'https://api.moonshot.cn/v1',   model: 'moonshot-v1-8k' },
      ollama:   { base_url: 'http://host.docker.internal:11434/v1', model: 'llama3.2' },
    };

    const cfg: LLMConfig = {
      provider,
      api_key: api_key || '',
      base_url: base_url || defaults[provider]?.base_url || '',
      model: model || defaults[provider]?.model || '',
    };

    // For ollama, api_key is not required
    if (provider !== 'ollama' && !cfg.api_key) {
      return reply({ success: false, error: 'api_key is required for this provider' }, 400);
    }

    if (!cfg.base_url || !cfg.model) {
      return reply({ success: false, error: 'base_url and model are required' }, 400);
    }

    // Save to DB — save_llm_config_to_db seals the provider key with AES-256-GCM
    // when a server secret is configured and never persists it in plaintext
    // (without a secret the key is kept in memory only, never written to Mongo).
    // nosemgrep -- at-rest encryption happens inside save_llm_config_to_db; verified by security-rescan-b1-admin-memory-search.test.ts
    await save_llm_config_to_db(cfg);

    // Apply live (replaces all providers)
    const applied = llmService.apply_config(cfg);

    return reply({
      success: applied,
      message: applied
        ? `LLM configured: ${cfg.provider} (${cfg.model}) — validating...`
        : 'Failed to apply LLM config',
      config: {
        provider: cfg.provider,
        base_url: cfg.base_url,
        model: cfg.model,
        api_key: '••••••••',
      },
    });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
}

/**
 * POST /api/v1/admin/llm-config/test — Test LLM connection
 */
export async function testLlmConfig(): Promise<AdminResult> {
  try {
    const result = await llmService.testService();
    return reply({ ...result, success: result.success });
  } catch (error) {
    return reply({
      success: false,
      error: error instanceof Error ? error.message : 'Unknown error',
    }, 500);
  }
}

/**
 * LLM cache performance monitoring.
 * Tracks prompt cache hit/miss rates and token savings across extraction calls.
 * GET /cache-stats  — current stats since last reset
 * DELETE /cache-stats — reset counters
 */
export async function getCacheStats(): Promise<AdminResult> {
  const stats = llmService.cacheStats;
  const hitRate = stats.totalCalls > 0
    ? ((stats.cacheHits / stats.totalCalls) * 100).toFixed(1)
    : '0.0';
  const averageSavings = stats.cachedTokens > 0 && (stats.cachedTokens + stats.totalTokens - stats.cachedTokens) > 0
    ? ((stats.cachedTokens / stats.totalTokens) * 100).toFixed(1)
    : '0.0';

  return reply({
    success: true,
    since: stats.lastReset,
    total_calls: stats.totalCalls,
    cache_hits: stats.cacheHits,
    cache_misses: stats.cacheMisses,
    hit_rate_percent: `${hitRate}%`,
    cached_tokens: stats.cachedTokens,
    total_prompt_tokens: stats.totalTokens,
    token_savings_percent: `${averageSavings}%`,
    interpretation: stats.totalCalls > 0
      ? `System prompt caching saves ~${averageSavings}% of prompt tokens when working`
      : 'No extraction calls recorded since last reset',
  });
}

export async function deleteCacheStats(): Promise<AdminResult> {
  llmService.resetCacheStats();
  return reply({ success: true, message: 'Cache stats reset' });
}

// ── Agent Pub-Sub Bus ────────────────────────────────

/**
 * GET /api/v1/admin/pubsub/presence
 * Returns the presence board — all agents registered on the pub-sub bus,
 * their interests, capabilities, and last seen timestamps.
 * Read-only, no auth required.
 */
export async function getPubsubPresence(): Promise<AdminResult> {
  try {
    const redis = await get_redis_client();
    if (!redis) {
      return reply({ success: false, error: 'Redis not available' }, 503);
    }

    const raw = await redis.hGetAll('katra:presence');
    const agents: Record<string, any> = {};
    for (const [agent_id, json] of Object.entries(raw)) {
      try {
        agents[agent_id] = JSON.parse(json);
      } catch {
        agents[agent_id] = { agent_id, error: 'invalid json' };
      }
    }

    // Also grab active pub-sub channels for context
    const channels = await redis.pubSubChannels();
    const topic_channels = channels.filter((ch: string) => ch.startsWith('katra:topics:'));

    return reply({
      success: true,
      agents,
      agent_count: Object.keys(agents).length,
      active_topics: topic_channels.length,
    });
  } catch (error: any) {
    console.error('Pub-sub presence error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/admin/pubsub/topics
 * Returns active topic channels with subscriber counts and
 * recent message counts where available.
 * Read-only, no auth required.
 */
export async function getPubsubTopics(): Promise<AdminResult> {
  try {
    const redis = await get_redis_client();
    if (!redis) {
      return reply({ success: false, error: 'Redis not available' }, 503);
    }

    const channels = await redis.pubSubChannels();
    const topic_channels = channels.filter((ch: string) => ch.startsWith('katra:topics:'));

    // Get subscriber counts for each topic channel
    const topics: Array<{ channel: string; topic: string; subscribers: number }> = [];
    for (const ch of topic_channels) {
      const subs = await redis.pubSubNumSub(ch);
      // subs is [channel, count] or an object depending on Redis client version
      const count = Array.isArray(subs) ? (subs[1] || 0) : (typeof subs === 'object' ? (subs as any)[ch] || 0 : 0);
      const topic = ch.replace('katra:topics:', '');
      topics.push({ channel: ch, topic, subscribers: count });
    }

    return reply({
      success: true,
      topics,
      total_active_topics: topics.length,
      total_subscriptions: topics.reduce((sum, t) => sum + t.subscribers, 0),
    });
  } catch (error: any) {
    console.error('Pub-sub topics error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * POST /api/v1/admin/pubsub/mute
 * Mute/unmute an agent on the bus by removing/restoring their presence entry.
 * Requires admin auth. Body: { agent_id: string, muted: boolean }
 */
export async function mutePubsub(body: any): Promise<AdminResult> {
  try {
    const { agent_id, muted } = body;

    if (!agent_id) {
      return reply({ success: false, error: 'agent_id is required' }, 400);
    }

    // Store muted agents in a Redis set
    const redis = await get_redis_client();
    if (!redis) {
      return reply({ success: false, error: 'Redis not available' }, 503);
    }

    if (muted) {
      await redis.sAdd('katra:pubsub:muted', agent_id);
      // Remove from presence
      await redis.hDel('katra:presence', agent_id);
      return reply({ success: true, message: `${agent_id} muted and removed from bus` });
    } else {
      await redis.sRem('katra:pubsub:muted', agent_id);
      return reply({ success: true, message: `${agent_id} unmuted — agent must re-register to rejoin` });
    }
  } catch (error: any) {
    console.error('Pub-sub mute error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/admin/pubsub/muted
 * Returns list of currently muted agents.
 */
export async function getMutedPubsub(): Promise<AdminResult> {
  try {
    const redis = await get_redis_client();
    if (!redis) {
      return reply({ success: false, error: 'Redis not available' }, 503);
    }
    const muted = await redis.sMembers('katra:pubsub:muted');
    return reply({ success: true, muted });
  } catch (error: any) {
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

// ── Personality (memory-weighted retrieval disposition) ────────────

/**
 * GET /api/v1/admin/personality/profiles
 * Returns the built-in personality profile registry (read-only reference)
 * so the dashboard can populate the selector and pre-fill the weight grid.
 * Static catalogue — it stays on the no-auth read-only list (naming no
 * identity, and reading no data): only the two /personality endpoints that
 * resolve a caller's record are caller-pinned.
 */
export async function getPersonalityProfiles(): Promise<AdminResult> {
  return reply({
    success: true,
    profiles: PROFILES,
    sources: ALL_SOURCES,
    agent_message_weight: AGENT_MESSAGE_WEIGHT,
    recommended_budgets: RECOMMENDED_BUDGETS,
  });
}

/**
 * GET /api/v1/admin/personality
 * The caller's resolved memory personality (persisted selection + overrides),
 * or the default 'balanced' when nothing has been saved.
 *
 * ITER-2: caller-pinned — `?user_id=<another id>` is admin-gated by the
 * router (see the auth gate above). ITER-3: `?user_id=<the caller's own id>`
 * is equivalent to omitting the parameter, so a client (the Kolega bridge)
 * may always name itself. With PER_IDENTITY_PERSONALITY off, resolution
 * skips the identity record and serves the legacy global record, i.e.
 * today's behaviour.
 */
export async function getPersonality(caller: CallerIdentity, queryUserId?: string): Promise<AdminResult> {
  try {
    const db = get_database();
    const requestedUserId = (queryUserId ?? '').trim();
    const resolvedFor = requestedUserId || caller.user_id;
    const resolved = await resolvePersonalityConfig(db, resolvedFor);
    // ITER-11 (§6.2) TELEMETRY — the migration's own counter. With
    // PER_IDENTITY_PERSONALITY on, a request that named no identity of its own
    // is the legacy no-`user_id` path, and one that resolved from the legacy
    // global record is a consumer still reading that key. Both are recorded
    // (bounded counters, TTL'd) and never break the read.
    if (perIdentityPersonalityEnabled()) {
      if (requestedUserId === '') {
        await notePersonalityDeprecation(db, { userId: resolvedFor, kind: 'no_user_id_path' });
      }
      if (resolved.origin === 'legacy') {
        await notePersonalityDeprecation(db, { userId: resolvedFor, kind: 'legacy_read' });
      }
    }
    const resolvedBase = PROFILES[resolved.profile] || PROFILES['balanced'];
    return reply({
      success: true,
      config: {
        personality: resolved.profile,
        source_weights: resolved.source_weights,
        scoring: resolved.scoring,
        max_context_tokens:
          resolved.max_context_tokens ?? (RECOMMENDED_BUDGETS[resolved.profile] || 5000),
        updated_at: resolved.updated_at,
      },
      // Echo the resolved base profile so the UI can show effective weights.
      base_profile: resolvedBase,
      resolved_for: resolved.user_id,
      origin: resolved.origin,
      version: resolved.version,
      per_identity_enabled: perIdentityPersonalityEnabled(),
    });
  } catch (error: any) {
    console.error('Personality get error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * PUT /api/v1/admin/personality
 * Persist the personality selection + optional overrides for the CALLER's
 * identity (`?user_id=<another id>` is admin-gated by the router;
 * `?user_id=<the caller's own id>` is equivalent to omitting it). Body:
 *   { personality: string, source_weights?: {}, scoring?: {}, max_context_tokens?: number }
 * The agent_message weight is force-pinned to 10.0 (cannot be overridden).
 * With PER_IDENTITY_PERSONALITY off the write targets the legacy global
 * record, exactly as before.
 */
export async function putPersonality(
  caller: CallerIdentity,
  queryUserId: string | undefined,
  body: unknown,
): Promise<AdminResult> {
  try {
    const sanitized = sanitizePersonalityPatch(body);
    if (!sanitized.ok) {
      return reply({ success: false, error: sanitized.error }, 400);
    }
    const { patch } = sanitized;

    const requestedUserId = (queryUserId ?? '').trim();
    const targetUserId = requestedUserId || caller.user_id;
    const db = get_database();
    const resolved = await updatePersonalityConfig(db, targetUserId, patch, caller);

    // ITER-11 (§6.2) TELEMETRY: with the flag on, a write must land on the
    // identity record. If it ever resolved back to the LEGACY record, that is
    // exactly the consumer the migration is meant to retire — counted, and
    // never a reason to fail the write.
    if (perIdentityPersonalityEnabled() && resolved.origin === 'legacy') {
      await notePersonalityDeprecation(db, { userId: targetUserId, kind: 'legacy_write' });
    }

    return reply({
      success: true,
      message: `Personality set to '${patch.personality}'`,
      config: {
        personality: patch.personality,
        source_weights: patch.source_weights,
        scoring: patch.scoring,
        max_context_tokens:
          patch.max_context_tokens ?? (RECOMMENDED_BUDGETS[patch.personality] || 5000),
      },
      resolved_for: resolved.user_id,
      origin: resolved.origin,
      version: resolved.version,
    });
  } catch (error: any) {
    if (error instanceof PersonalityAccessError) {
      console.warn(`Personality put rejected: ${error.message}`);
      return reply({ success: false, error: error.message }, 403);
    }
    if (error instanceof PersonalityWriteConflictError) {
      // Contention, not a bad request: every guarded attempt lost the race,
      // so nothing was stored and the caller may safely retry.
      console.warn(`Personality put conflicted: ${error.message}`);
      return reply({ success: false, error: error.message, retry: true }, 409);
    }
    console.error('Personality put error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/admin/identity
 * The name the memory holds for its own inhabitant. Read-only, no auth
 * required — the dashboard reads it on load to title the page.
 */
export async function getIdentity(
  caller: CallerIdentity,
  queryUserId: string | undefined,
  isAdmin: boolean,
): Promise<AdminResult> {
  try {
    // F3: ?user_id=<id> reads that user's identity record. The route is on
    // the no-auth read-only list for the caller's own identity, so the
    // per-user lookup enforces the admin key itself.
    const requestedUserId = queryUserId?.trim();
    if (requestedUserId) {
      if (!isAdmin) {
        console.warn(`Identity per-user lookup rejected (no admin key): user_id=${requestedUserId}`);
        return reply({ error: 'Unauthorized', message: 'Admin API key required for ?user_id=' }, 401);
      }
      const identity = await getAgentIdentity(requestedUserId);
      return reply({ success: true, identity: { ...identity, user_id: requestedUserId } });
    }

    // F2: identity is resolved per CALLER (getCaller()) instead of a
    // process-wide default — each machine's wake ritual reads the record
    // for its own user_id.
    const callerUserId = caller.user_id;
    const identity = await getAgentIdentity(callerUserId);
    return reply({ success: true, identity: { ...identity, user_id: callerUserId } });
  } catch (error: any) {
    console.error('Identity get error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

export interface PutIdentityOptions {
  requestedUserId?: string;
  isAdmin: boolean;
  method?: string;
  path?: string;
}

/**
 * PUT /api/v1/admin/identity
 * Set the agent identity name. Requires admin auth.
 * Body: { name: string, chosen_by?: string, confirmed_by?: string,
 *         rationale?: string, established?: string }
 * F3: pass ?user_id=<id> (or body.user_id) to write that user's per-user
 * record (agent_identity:<user_id>) instead of the legacy katra record.
 */
export async function putIdentity(body: any, options: PutIdentityOptions): Promise<AdminResult> {
  try {
    // F3: identity writes are admin-gated. The route path is on the
    // no-auth read-only list (GET /identity must stay open for the wake
    // rituals), so enforce the admin key here instead of the middleware.
    if (!options.isAdmin) {
      const where = options.method && options.path ? `: ${options.method} ${options.path}` : '';
      console.warn(`Identity put rejected (no admin key)${where}`);
      return reply({ error: 'Unauthorized', message: 'Admin API key required' }, 401);
    }

    const name = String(body?.name || '').trim();
    if (!name || name.length > 80) {
      return reply({ success: false, error: 'name required (max 80 chars)' }, 400);
    }
    const targetUserId = String(options.requestedUserId || body?.user_id || '').trim();
    const record = {
      name,
      chosen_by: String(body?.chosen_by || 'dashboard'),
      confirmed_by: body?.confirmed_by ? String(body.confirmed_by) : undefined,
      rationale: body?.rationale ? String(body.rationale) : undefined,
      established: body?.established || new Date().toISOString().slice(0, 10),
    };
    const identity = targetUserId
      ? await setAgentIdentity(targetUserId, record)
      : await setAgentIdentity(record);
    return reply({
      success: true,
      identity: targetUserId ? { ...identity, user_id: targetUserId } : identity,
    });
  } catch (error: any) {
    console.error('Identity put error:', error.message);
    return reply({ success: false, error: error.message || 'Internal server error' }, 500);
  }
}
