/**
 * Knowledge-graph backfill migration (F6.2).
 *
 * Copies legacy graph documents (`memory_nodes` / `memory_edges`, written by
 * SemanticMemoryService) into the unified knowledge graph (`knowledge_nodes` /
 * `knowledge_relationships`, read by `explore_graph`). Legacy documents are
 * copied, never moved or deleted, and native unified documents are never
 * overwritten: a legacy id that collides with an existing non-migrated doc is
 * counted as a conflict and left untouched.
 *
 * Built on the F6.1 data-migration framework. Pure module: the database handle
 * arrives through the migration context — no connection import.
 */
import type { Db } from 'mongodb';
import type {
  DataMigration,
  DataMigrationContext,
  MigrationReport,
} from '../../kernel/bootstrap/data-migrations.js';
import { registerDataMigration } from '../../kernel/bootstrap/data-migrations.js';

export const KNOWLEDGE_GRAPH_MIGRATION_ID = 'knowledge-graph-backfill';

/** Map a legacy memory_nodes doc to a knowledge_nodes doc. */
export function memoryNodeToKnowledgeNode(
  doc: Record<string, any>,
  now: Date,
): Record<string, any> {
  const legacyId = String(doc._id);
  const name = doc.label ?? legacyId;
  const nodeType = doc.type ?? 'entity';
  return {
    id: legacyId,
    user_id: doc.user_id,
    type: nodeType,
    properties: {
      ...(doc.attributes ?? {}),
      name,
      user_id: doc.user_id,
    },
    name,
    node_type: nodeType,
    created_at: doc.created_at ?? doc.updated_at ?? now,
    updated_at: doc.updated_at ?? doc.created_at ?? now,
    legacy_source: 'memory_nodes',
    legacy_id: legacyId,
  };
}

/** Map a legacy memory_edges doc to a knowledge_relationships doc. */
export function memoryEdgeToKnowledgeRelationship(
  doc: Record<string, any>,
  now: Date,
): Record<string, any> {
  const weight = doc.weight ?? 1;
  const updatedAt = doc.updated_at ?? now;
  return {
    from_id: doc.source,
    to_id: doc.target,
    relationship_type: doc.relationship,
    user_id: doc.user_id,
    strength: weight,
    properties: {
      weight,
      confidence: doc.confidence ?? 0,
      source_episodic_ids: doc.source_episodic_ids ?? [],
      legacy_id: String(doc._id),
    },
    created_at: updatedAt,
    updated_at: updatedAt,
    last_accessed_at: updatedAt,
    access_count: 0,
    legacy_source: 'memory_edges',
    legacy_id: String(doc._id),
  };
}

interface SideStats {
  scanned: number;
  migrated: number;
  skipped: number;
  conflicts: number;
}

function emptyStats(): SideStats {
  return { scanned: 0, migrated: 0, skipped: 0, conflicts: 0 };
}

function missingValue(value: unknown): boolean {
  return value === undefined || value === null || value === '';
}

async function runBackfill(ctx: DataMigrationContext): Promise<MigrationReport> {
  const { db, dryRun, now } = ctx;
  const nodes = emptyStats();
  const edges = emptyStats();

  const legacyNodes = await db.collection('memory_nodes').find({}).toArray();
  for (const doc of legacyNodes) {
    nodes.scanned++;
    if (missingValue(doc._id)) {
      nodes.conflicts++;
      continue;
    }
    const id = String(doc._id);
    const existing = await db.collection('knowledge_nodes').findOne({ id });
    if (existing) {
      if (existing.legacy_source === 'memory_nodes' && String(existing.legacy_id) === id) {
        nodes.skipped++;
      } else {
        nodes.conflicts++;
      }
      continue;
    }
    if (!dryRun) {
      await db.collection('knowledge_nodes').insertOne(memoryNodeToKnowledgeNode(doc, now));
    }
    nodes.migrated++;
  }

  const legacyEdges = await db.collection('memory_edges').find({}).toArray();
  for (const doc of legacyEdges) {
    edges.scanned++;
    if (
      missingValue(doc._id) ||
      missingValue(doc.source) ||
      missingValue(doc.target) ||
      missingValue(doc.relationship)
    ) {
      edges.conflicts++;
      continue;
    }
    const legacyId = String(doc._id);
    const existing = await db.collection('knowledge_relationships').findOne({
      from_id: doc.source,
      to_id: doc.target,
      relationship_type: doc.relationship,
    });
    if (existing) {
      if (existing.legacy_source === 'memory_edges' && String(existing.legacy_id) === legacyId) {
        edges.skipped++;
      } else {
        edges.conflicts++;
      }
      continue;
    }
    if (!dryRun) {
      await db
        .collection('knowledge_relationships')
        .insertOne(memoryEdgeToKnowledgeRelationship(doc, now));
    }
    edges.migrated++;
  }

  return {
    scanned: nodes.scanned + edges.scanned,
    migrated: nodes.migrated + edges.migrated,
    skipped: nodes.skipped + edges.skipped,
    conflicts: nodes.conflicts + edges.conflicts,
    details: { nodes, edges },
  };
}

async function reverseBackfill(ctx: { db: Db; now: Date }): Promise<MigrationReport> {
  const nodeResult = await ctx.db
    .collection('knowledge_nodes')
    .deleteMany({ legacy_source: 'memory_nodes' });
  const edgeResult = await ctx.db
    .collection('knowledge_relationships')
    .deleteMany({ legacy_source: 'memory_edges' });
  const nodesDeleted = nodeResult.deletedCount ?? 0;
  const edgesDeleted = edgeResult.deletedCount ?? 0;
  const total = nodesDeleted + edgesDeleted;
  return {
    scanned: total,
    migrated: total,
    skipped: 0,
    conflicts: 0,
    details: {
      nodes: { deleted: nodesDeleted },
      edges: { deleted: edgesDeleted },
    },
  };
}

export const knowledgeGraphBackfillMigration: DataMigration = {
  id: KNOWLEDGE_GRAPH_MIGRATION_ID,
  description: 'Backfill legacy memory graph documents into the unified knowledge graph',
  run: runBackfill,
  reverse: reverseBackfill,
};

export function registerKnowledgeGraphDataMigration(): void {
  registerDataMigration(knowledgeGraphBackfillMigration);
}
