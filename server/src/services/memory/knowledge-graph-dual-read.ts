/**
 * Knowledge-graph dual-read adapter (F6.2).
 *
 * The unified read path (`explore_graph`) must also see legacy `memory_nodes` /
 * `memory_edges` documents that have not been migrated yet. These helpers read
 * the legacy collections, map them into the unified document shape, and merge
 * them with unified documents — unified rows always win on a key collision, so
 * a migrated copy is never duplicated.
 *
 * The database handle is passed in; callers pass their `scopeFilter`
 * (buildScopeFilter). When a relationship read omits it, the filter is
 * derived from the current AsyncLocalStorage caller so legacy edges can
 * never be returned across tenant/user scope.
 */
import type { Db } from 'mongodb';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { buildScopeFilter } from './memory-scope-service.js';
import {
  memoryEdgeToKnowledgeRelationship,
  memoryNodeToKnowledgeNode,
} from './knowledge-graph-migration.js';

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Dedupe by String(id); primary wins; primary order first, then unseen legacy. */
export function mergeKnowledgeNodes(
  primary: Array<Record<string, any>>,
  legacy: Array<Record<string, any>>,
): Array<Record<string, any>> {
  const seen = new Set<string>();
  const merged: Array<Record<string, any>> = [];
  for (const node of primary) {
    const key = String(node?.id);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(node);
  }
  for (const node of legacy) {
    const key = String(node?.id);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(node);
  }
  return merged;
}

function relationshipKey(doc: Record<string, any>): string {
  const relationshipType = doc?.relationship_type ?? doc?.type ?? '';
  return `${String(doc?.from_id)}\u0000${String(doc?.to_id)}\u0000${String(relationshipType)}`;
}

/** Dedupe by the (from_id, to_id, relationship_type) triple; primary wins. */
export function mergeKnowledgeRelationships(
  primary: Array<Record<string, any>>,
  legacy: Array<Record<string, any>>,
): Array<Record<string, any>> {
  const seen = new Set<string>();
  const merged: Array<Record<string, any>> = [];
  for (const edge of primary) {
    const key = relationshipKey(edge);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(edge);
  }
  for (const edge of legacy) {
    const key = relationshipKey(edge);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(edge);
  }
  return merged;
}

export async function readLegacyKnowledgeNodes(
  db: Db,
  opts: { scopeFilter: Record<string, unknown>; query?: string; limit: number; now?: Date },
): Promise<Array<Record<string, any>>> {
  const filter: Record<string, unknown> = { ...opts.scopeFilter };
  if (opts.query) {
    filter.label = { $regex: new RegExp(escapeRegex(opts.query), 'i') };
  }
  const now = opts.now ?? new Date();
  const docs = await db
    .collection('memory_nodes')
    .find(filter)
    .sort({ updated_at: -1 })
    .limit(opts.limit)
    .toArray();
  return docs.map((doc) => memoryNodeToKnowledgeNode(doc, now));
}

export async function readLegacyKnowledgeRelationships(
  db: Db,
  opts: {
    scopeFilter?: Record<string, unknown>;
    nodeIds: string[];
    limit: number;
    now?: Date;
  },
): Promise<Array<Record<string, any>>> {
  if (opts.nodeIds.length === 0) return [];
  const scopeFilter =
    opts.scopeFilter ?? (await buildScopeFilter(resolveUserId()));
  const now = opts.now ?? new Date();
  const edgeFilter = {
    $or: [{ source: { $in: opts.nodeIds } }, { target: { $in: opts.nodeIds } }],
  };
  const filter =
    Object.keys(scopeFilter).length > 0
      ? { $and: [scopeFilter, edgeFilter] }
      : edgeFilter;
  const docs = await db
    .collection('memory_edges')
    .find(filter)
    .limit(opts.limit)
    .toArray();
  return docs.map((doc) => memoryEdgeToKnowledgeRelationship(doc, now));
}

export async function findLegacyKnowledgeNodesByIds(
  db: Db,
  ids: string[],
  now?: Date,
): Promise<Array<Record<string, any>>> {
  if (ids.length === 0) return [];
  const at = now ?? new Date();
  const docs = await db
    .collection('memory_nodes')
    .find({ _id: { $in: ids } } as any)
    .toArray();
  return docs.map((doc) => memoryNodeToKnowledgeNode(doc, at));
}
