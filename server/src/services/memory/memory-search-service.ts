/**
 * Memory Access — memory search service (F2.1).
 *
 * The MCP `search_memories` and `vector_search` handlers, their query
 * helpers and input schemas live here so the MCP layer stays thin and
 * delegates. Dependencies are limited to Memory Access and kernel modules.
 */

import { z } from 'zod';
import { get_database, is_database_connected } from '../../kernel/platform/connection.js';
import { embeddingService } from '../../kernel/embedding/embedding-service.js';
import { bestCosine, blendedScore, MIN_VECTOR_COSINE } from '../../kernel/embedding/vector-ranking.js';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { buildScopeFilter, getMemoryScope } from './memory-scope-service.js';
import { selectVectorCandidates } from './vector-candidate-selector.js';
import { collapseNearDuplicates } from './result-dedupe.js';
import { vectorIndexService } from './vector-index-service.js';
import { escape_regex } from '../../kernel/util/regex-escape.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

// ── Zod schemas ────────────────────────────────────────────────────

/** Hard cap on caller-supplied search text: the query becomes an unanchored
 *  regex over 11 collections when the text index is unavailable, so an
 *  unbounded query is a cheap collection-scan DoS. */
export const MAX_SEARCH_QUERY_LENGTH = 1000;

export const SearchMemoriesInput = z.object({
  query: z.string().min(1).max(MAX_SEARCH_QUERY_LENGTH).describe('Search query for memories'),
  user_id: z.string().optional().describe('Optional user ID to filter by'),
  limit: z.number().int().min(1).max(50).optional().default(10).describe('Max results'),
  include_retracted: z.boolean().optional().default(false).describe('Include retracted memories in results (default: false)'),
});

export const VectorSearchInput = z.object({
  query: z.string().min(1).max(MAX_SEARCH_QUERY_LENGTH).describe('Search query for semantic vector search'),
  user_id: z.string().optional().describe('Optional user ID'),
  limit: z.number().int().min(1).max(20).optional().default(10).describe('Max results'),
  include_retracted: z.boolean().optional().default(false).describe('Include retracted memories in results (default: false)'),
});

/**
 * Semantic-facts filter for vector passes. MUST always include the caller's
 * scope filter — a vector pass without it scans every user's private facts
 * (cross-identity leak observed 2026-08-21).
 */
export function buildSemanticVectorFilter(
  baseFilter: Record<string, unknown>,
  includeRetracted: boolean,
): Record<string, unknown> {
  const f: Record<string, unknown> = { ...baseFilter, embedding: { $exists: true } };
  if (!includeRetracted) f.status = { $ne: 'retracted' };
  return f;
}

/**
 * Scoped text-search query shapes for search_memories Pass 2.
 *
 * In hybrid mode the scope filter is {$or: [...]} — MongoDB forbids $text
 * combined with a top-level $or, and naively setting regexFilter['$or'] to
 * the content conditions OVERWRITES the scope $or (dropping the scope and
 * leaking private memories across identities — the keyword-pass
 * report 2026-08-21). Both shapes therefore nest under $and.
 */
export function buildScopedTextQueries(
  colFilter: Record<string, unknown>,
  orConditions: Record<string, unknown>[],
  query: string,
): { textQuery: Record<string, unknown>; regexQuery: Record<string, unknown> } {
  return {
    textQuery: { $and: [{ ...colFilter }, { $text: { $search: query } }] },
    regexQuery: { $and: [{ ...colFilter }, { $or: orConditions }] },
  };
}

export async function searchMemories(args: unknown): Promise<TextContent[]> {
  const input = SearchMemoriesInput.parse(args);
  if (!is_database_connected()) {
    return [{ type: 'text', text: '\u26a0\ufe0f MongoDB is not connected.' }];
  }

  const db = get_database();

  // Build scope-aware filter (personal / shared / hybrid). resolveUserId
  // pins untrusted callers to their own identity (read-side IDOR guard).
  const baseFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const limit = input.limit || 20;

  // Get scope info for output header
  const scopeConfig = await getMemoryScope();

  // OR-aware query regex — the text-index branch handles 'A OR B' queries,
  // but the regex fallback previously treated the whole string as ONE
  // literal pattern ("Attention: Katra" OR "Attention: Agent-A" → 0
  // matches). Split alternatives and OR them as a single regex, bounding the
  // alternative count so one query cannot build a huge alternation.
  const buildQueryRegex = (q: string): RegExp => {
    const parts = q
      .slice(0, MAX_SEARCH_QUERY_LENGTH)
      .split(/\s+OR\s+/i)
      .map((p) => p.trim().replace(/^["']|["']$/g, ''))
      .filter(Boolean)
      .slice(0, 20);
    const alternatives = parts.length > 1 ? parts : [q.slice(0, MAX_SEARCH_QUERY_LENGTH)];
    return new RegExp(alternatives.map(escape_regex).join('|'), 'i');
  };
  const safeRegex = buildQueryRegex(input.query);

  // ── Search Collections ──────────────────────────────────────────
  const collections = [
    { name: 'episodic_events',     label: 'Episodic',     contentPath: 'content.message' },
    { name: 'semantic_facts',      label: 'Semantic',     contentPath: 'content' },
    { name: 'agent_journal_manual', label: 'Journal (Manual)', contentPath: 'content' },
    { name: 'agent_journal_auto',  label: 'Journal (Auto)',   contentPath: 'content' },
    { name: 'knowledge_nodes',     label: 'Knowledge Graph',  contentPath: 'title' },
    { name: 'knowledge_relationships', label: 'Relationships',  contentPath: 'relationship_type' },
    { name: 'memory_nodes',        label: 'Memory Nodes',    contentPath: 'label' },
    { name: 'memory_edges',        label: 'Memory Edges',    contentPath: 'label' },
    { name: 'memory_missions',     label: 'Missions',    contentPath: 'title' },
    { name: 'asset_metadata',      label: 'Assets',     contentPath: 'filename' },
    { name: 'working_memory_sessions', label: 'Working Memory', contentPath: 'summary' },
  ];

  interface SearchResult {
    source: string;
    snippet: string;
    timestamp?: string;
    confidence?: number;
    score?: number;
  }

  const allResults: SearchResult[] = [];
  const seenContent = new Set<string>();

  // ── Pass 1: Vector/Semantic Search ──────────────────────────────
  let vectorResults: SearchResult[] = [];
  try {
    if (embeddingService.isReady) {
      const queryVec = await embeddingService.encode(input.query);
      if (queryVec) {
        // F-identity-fix: the vector pass MUST carry the same scope filter
        // as the text pass — previously it scanned semantic_facts from ALL
        // users and leaked private memories across identities in hybrid
        // mode (verification report 2026-08-21).
        const factsFilter = buildSemanticVectorFilter(baseFilter, input.include_retracted);
        // Same three tiers as vector_search — this path used to score an
        // unsorted find().limit(100), i.e. storage order again.
        const facts = await gatherVectorCandidates(db, factsFilter, input.query, queryVec, {
          recentLimit: Number(process.env.KATRA_SEARCH_POOL_RECENT || 400),
          lexicalLimit: Number(process.env.KATRA_SEARCH_POOL_LEXICAL || 200),
        });
        if (facts.length > 0) {
          const windows = await embeddingService.fetchWindows(
            facts.filter((f: any) => f.has_windows).map((f: any) => f._id),
          );
          vectorResults = facts
            .map((f: any) => {
              const cosine = bestCosine(
                queryVec,
                f.embedding,
                windows.get(String(f._id)),
                embeddingService.embeddingDimension,
              );
              return {
                source: 'vector',
                snippet: f.content || f.title || '',
                timestamp: f.timestamp || f.created_at,
                confidence: f.confidence,
                cosine,
                score: blendedScore(cosine, f.timestamp || f.created_at),
              };
            })
            // The floor applies to RELEVANCE (raw cosine). On the blended
            // score it meant "anything newer than a couple of days passes",
            // which is how weak hits rode into results on recency alone.
            .filter(r => r.cosine >= MIN_VECTOR_COSINE)
            .sort((a, b) => b.score! - a.score!)
            .slice(0, limit);
        }
      }
    }
  } catch (e) {
    // Vector search failed — continue with text search
  }
  for (const r of vectorResults) {
    const key = r.snippet.slice(0, 80);
    if (!seenContent.has(key)) {
      seenContent.add(key);
      allResults.push(r);
    }
  }

  // Track retrieved document IDs for last_accessed update
  const retrievedByCollection = new Map<string, any[]>();

  // ── Pass 2: Text Search across ALL collections ──────────────────
  for (const col of collections) {
    let docs: any[] = [];
    const contentField = col.contentPath;

    // Build collection-specific filter with retraction exclusion
    const colFilter: Record<string, unknown> = { ...baseFilter };
    if (col.name === 'semantic_facts' && !input.include_retracted) {
      colFilter.status = { $ne: 'retracted' };
    }

    try {
      // Text index first — but MongoDB forbids combining PHRASES with OR in
      // one $text query (silently returns 0 matches), so OR-shaped queries
      // skip $text and go straight to the OR-aware regex fallback below.
      let textMatched = false;
      if (!/\s+OR\s+/i.test(input.query)) {
        const { textQuery } = buildScopedTextQueries(colFilter, [], input.query);
        docs = await db.collection(col.name)
          .find(textQuery)
          .sort({ timestamp: -1 } as any)
          .limit(limit)
          .toArray();
        textMatched = true;
      }
      if (!textMatched) throw new Error('OR query — use regex fallback');
    } catch {
      // Fall back to regex on content field + title/name fields — scope
      // preserved via the same $and nesting (the old code overwrote the
      // scope $or here and leaked cross-identity private facts).
      const orConditions: Record<string, unknown>[] = [
        { [contentField]: { $regex: safeRegex } },
      ];
      // Extra fields for specific collections
      if (col.name === 'knowledge_nodes') orConditions.push({ name: { $regex: safeRegex } });
      if (col.name === 'memory_missions')  orConditions.push({ description: { $regex: safeRegex } });
      if (col.name === 'memory_nodes')     orConditions.push({ content: { $regex: safeRegex } });
      if (col.name === 'knowledge_relationships') orConditions.push({ source_type: { $regex: safeRegex } });

      const { regexQuery } = buildScopedTextQueries(colFilter, orConditions, input.query);
      try {
        docs = await db.collection(col.name)
          .find(regexQuery)
          .sort({ timestamp: -1 } as any)
          .limit(limit)
          .toArray();
      } catch {
        continue; // Skip collections that don't support this query shape
      }
    }

    for (const doc of docs) {
      const text = typeof doc[contentField] === 'string' ? doc[contentField]
        : (typeof doc.content === 'string' ? doc.content
        : (doc.title || doc.name || doc.label || doc.filename || JSON.stringify(doc).slice(0, 200)));

      // Deduplicate
      const key = text.slice(0, 80);
      if (seenContent.has(key)) continue;
      seenContent.add(key);

      allResults.push({
        source: col.label,
        snippet: text.length > 2000 ? text.slice(0, 2000) + '...' : text,
        timestamp: doc.timestamp || doc.created_at || doc.date,
        confidence: doc.confidence,
        score: 0.5,
      });

      // Track doc for last_accessed update (only main memory collections)
      if (col.name === 'semantic_facts' || col.name === 'episodic_events') {
        if (!retrievedByCollection.has(col.name)) {
          retrievedByCollection.set(col.name, []);
        }
        retrievedByCollection.get(col.name)!.push(doc._id);
      }
    }
  }


  // ── Touch last_accessed on retrieved documents (fire-and-forget) ──
  for (const [colName, ids] of retrievedByCollection) {
    if (ids.length === 0) continue;
    try {
      await db.collection(colName).updateMany(
        { _id: { $in: ids } },
        { $set: { last_accessed: new Date() } }
      );
    } catch {
      // Non-critical: last_accessed update failed silently
    }
  }

  // ── Format Output ────────────────────────────────────────────────
  // Group by source
  const grouped = new Map<string, SearchResult[]>();
  for (const r of allResults) {
    const existing = grouped.get(r.source) || [];
    existing.push(r);
    grouped.set(r.source, existing);
  }

  const lines: string[] = [
    `## Memory Search: "${input.query}"`,
    `Found ${allResults.length} results across ${grouped.size} sources (scope: ${scopeConfig.mode})`,
  ];

  if (vectorResults.length > 0) {
    lines.push('', `### 🔍 Vector (Semantic) (${vectorResults.length})`);
    for (const r of vectorResults) {
      lines.push(`- ${r.snippet.slice(0, 2000)} (score: ${r.score?.toFixed(2)})`);
    }
  }

  for (const [source, results] of grouped) {
    if (source === 'vector') continue;
    lines.push('', `### ${source} (${results.length})`);
    for (const r of results) {
      const ts = r.timestamp ? ` [${new Date(r.timestamp).toISOString()}]` : '';
      lines.push(`-${ts} ${r.snippet.slice(0, 2000)}`);
    }
  }

  if (allResults.length === 0) {
    lines.push('', '*No results found across any collection. Try a different query or check if the memory system has been populated.*');
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

/**
 * Candidate set for a vector query: newest-in-scope ∪ keyword-matched ∪ the
 * semantically closest documents in scope (in-process quantised index).
 *
 * The third tier is what makes an old-but-relevant memory reachable at all —
 * measured 2026-09-25: a document whose own tail sentence was the query could
 * not be retrieved through recency or keywords, so it was never scored.
 */
async function gatherVectorCandidates(
  db: any,
  factsFilter: Record<string, unknown>,
  query: string,
  queryVec: number[],
  pool: { recentLimit?: number; lexicalLimit?: number; semanticLimit?: number } = {},
): Promise<any[]> {
  const base = await selectVectorCandidates(db.collection('semantic_facts'), factsFilter, query, {
    recentLimit: pool.recentLimit,
    lexicalLimit: pool.lexicalLimit,
  });

  const semanticLimit = pool.semanticLimit ?? 200;
  if (semanticLimit <= 0) return base;

  const semantic = await vectorIndexService.search(db, factsFilter, queryVec, semanticLimit);
  if (semantic.length === 0) return base;

  const have = new Set(base.map((doc: any) => String(doc._id)));
  const missing = semantic.map(hit => hit.id).filter((id: any) => !have.has(String(id)));
  if (missing.length === 0) return base;

  const extra = await db
    .collection('semantic_facts')
    .find({ ...factsFilter, embedding: { $exists: true }, _id: { $in: missing } })
    .toArray();
  if (extra.length > 0) {
    // Visible signal: these are documents no other tier could reach.
    console.log(`🧭 semantic tier added ${extra.length} candidates (recency+keyword had ${base.length})`);
  }
  return base.concat(extra);
}

export async function vectorSearch(args: unknown): Promise<TextContent[]> {
  const input = VectorSearchInput.parse(args);
  if (!is_database_connected()) {
    return [{ type: 'text', text: '⚠️ MongoDB is not connected.' }];
  }

  const db = get_database();
  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  let results: any[] = [];
  let usedVector = false;

  // Build facts filter with retraction exclusion (scope always included).
  const factsFilter: Record<string, unknown> = buildSemanticVectorFilter(scopeFilter, input.include_retracted);

  try {
    const queryVec = await embeddingService.encode(input.query);
    if (queryVec) {
      // Candidate pool: newest-in-scope ∪ query-matched documents. See
      // services/memory/vector-candidate-selector.ts — the previous unsorted
      // find().limit(50) made every query score the same old slice.
      const facts = await gatherVectorCandidates(db, factsFilter, input.query, queryVec);
      if (facts.length > 0) {
        // Chunk-aware: the best window of a long document competes with the
        // pooled vector, so a match anywhere in it can win.
        const windows = await embeddingService.fetchWindows(
          facts.filter((f: any) => f.has_windows).map((f: any) => f._id),
        );
        results = facts
          .map((f: any) => {
            const cosine = bestCosine(
              queryVec,
              f.embedding,
              windows.get(String(f._id)),
              embeddingService.embeddingDimension,
            );
            if (cosine < MIN_VECTOR_COSINE) return null;
            return {
              ...f,
              _score: blendedScore(cosine, f.created_at ?? f.updated_at ?? f.timestamp),
            };
          })
          .filter((r: any): r is any => r !== null)
          .sort((a: any, b: any) => b._score - a._score);
        // Collapse paraphrase variants before the page is cut, so three
        // rewordings of one proposition cannot occupy three slots. Ordered by
        // score, so the best-scoring wording survives.
        results = collapseNearDuplicates(results, input.limit);
        usedVector = true;
      }
    }
  } catch { /* vector failed */ }

  if (results.length === 0) {
    try {
      results = await db.collection('semantic_facts')
        .find({ ...factsFilter, $text: { $search: input.query } })
        .limit(input.limit)
        .toArray();
    } catch {
      const terms = input.query
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 20)
        .map(escape_regex);
      if (terms.length > 0) {
        const regex = new RegExp(terms.join('|'), 'i');
        results = await db.collection('semantic_facts')
          .find({ ...factsFilter, content: { $regex: regex } })
          .limit(input.limit)
          .toArray();
      }
    }
  }

  const lines: string[] = [
    `## Vector Search: "${input.query}"`,
    `*${results.length} results${usedVector ? ' (vector ranked)' : ' (keyword fallback)'}*`,
    '',
  ];
  if (results.length === 0) lines.push('*No matching memories found.*');
  else results.forEach((r: any) => {
    const score = r._score ? ` (score: ${(r._score * 100).toFixed(1)}%)` : '';
    const type = r.fact_type ? ` [${r.fact_type}]` : '';
    lines.push(`- ${r.content}${type}${score}`);
  });

  return [{ type: 'text', text: lines.join('\n') }];
}
