/**
 * Orchestration — MCP history / temporal-context / goal / graph /
 * working-memory handlers (F2.20).
 *
 * The five inline MCP handlers — get_conversation_history, get_temporal_context,
 * decompose_goal, explore_graph and working_memory — and their five zod input
 * schemas live here so mcp-server.ts stays a transport/dispatch layer.
 * Handler bodies, caller pinning and output text formats are unchanged.
 *
 * Dependencies are limited to database, kernel, memory and processing
 * services — never mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { get_database, is_database_connected } from '../../database/connection.js';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { buildScopeFilter } from '../memory/memory-scope-service.js';
import {
  mergeKnowledgeNodes,
  mergeKnowledgeRelationships,
  readLegacyKnowledgeNodes,
  readLegacyKnowledgeRelationships,
} from '../memory/knowledge-graph-dual-read.js';
import { memoryNodeToKnowledgeNode } from '../memory/knowledge-graph-migration.js';
import { working_memory_service } from '../memory/working-memory-service.js';
import { GoalManager } from '../processing/goal-manager.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

// ── Zod schemas ────────────────────────────────────────────────────

export const GetHistoryInput = z.object({
  session_id: z.string().describe('Conversation session ID'),
  limit: z.number().int().optional().default(20),
});

export const TemporalContextInput = z.object({
  user_id: z.string().describe('User ID'),
  session_id: z.string().describe('Session ID for context recovery'),
});

export const DecomposeGoalInput = z.object({
  user_id: z.string().optional().describe('User ID'),
  goal: z.string().min(1).describe('The goal text to decompose into subtasks'),
});

export const ExploreGraphInput = z.object({
  query: z.string().optional().describe('Optional keyword filter for nodes'),
  limit: z.number().int().min(1).max(100).optional().default(20).describe('Max nodes to return'),
  include_edges: z.boolean().optional().default(true).describe('Include relationships between nodes'),
});

export const WorkingMemoryInput = z.object({
  session_id: z.string().min(1).describe('Session ID to read/write working memory for'),
  action: z.enum(['get', 'store', 'delete']).describe('Action: get current memory, store new item, or delete session'),
  content: z.string().optional().describe('Content to store (required for store action)'),
  limit: z.number().int().min(1).max(50).optional().default(10).describe('Max items to return (get action)'),
});

// ── Conversation history handler ───────────────────────────────────

export async function handleGetHistory(args: unknown): Promise<TextContent[]> {
  const input = GetHistoryInput.parse(args);
  if (!is_database_connected()) {
    return [{ type: 'text', text: '⚠️ MongoDB is not connected.' }];
  }

  const db = get_database();
  const scopeFilter = await buildScopeFilter(resolveUserId((args as any).user_id));
  const events = await db.collection('episodic_events')
    .find({ ...scopeFilter, session_id: input.session_id })
    .sort({ timestamp: 1 })
    .limit(input.limit)
    .toArray();

  if (events.length === 0) {
    return [{ type: 'text', text: `No history for session \`${input.session_id}\`.` }];
  }

  const lines = [`## Conversation History: ${input.session_id}`, ''];
  events.forEach((e: any) => {
    const ts = e.timestamp ? new Date(e.timestamp).toLocaleTimeString() : '?';
    lines.push(`**[${ts}] ${e.content?.role || '?'}:** ${e.content?.message || '(empty)'}`);
  });
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Temporal context handler ───────────────────────────────────────

export async function handleTemporalContext(args: unknown): Promise<TextContent[]> {
  const input = TemporalContextInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];

  const db = get_database();
  const scopeFilter = await buildScopeFilter(resolveUserId(input.user_id));
  const recent = await db.collection('episodic_events')
    .find({ ...scopeFilter, session_id: input.session_id })
    .sort({ timestamp: -1 }).limit(10).toArray();

  let wmItems: unknown[] = [];
  try { wmItems = await working_memory_service.get_session_memory(resolveUserId(input.user_id), input.session_id, 5); } catch { /* ignore */ }

  let semantic: unknown[] = [];
  try {
    semantic = await db.collection('semantic_facts')
      .find(scopeFilter).sort({ last_accessed: -1 }).limit(5).toArray();
  } catch { /* ignore */ }

  const lines = [
    `## Temporal Context — ${resolveUserId(input.user_id)} / ${input.session_id}`,
    `### Recent Events (${recent.length})`,
    ...recent.map((e: any) => `- [${e.timestamp ? new Date(e.timestamp).toISOString() : '?'}] ${e.content?.role || '?'}: ${e.content?.message || JSON.stringify(e.content).substring(0, 150)}`),
    '',
    `### Working Memory (${wmItems.length})`,
    ...wmItems.map((i: any) => `- ${JSON.stringify(i).substring(0, 200)}`),
    '',
    `### Semantic Facts (${semantic.length})`,
    ...(semantic as any[]).map((f: any) => `- ${f.content?.substring(0, 200)}`),
  ];

  return [{ type: 'text', text: lines.join('\n') }];
}

// ── PFC Goal Manager handler ──────────────────────────────────────

export async function handleDecomposeGoal(args: unknown): Promise<TextContent[]> {
  const input = DecomposeGoalInput.parse(args);
  const userId = resolveUserId(input.user_id);

  const gm = GoalManager.get_instance();
  const plan = await gm.decomposeGoal(userId, input.goal);
  const nextAction = gm.getNextAction(plan);
  const completion = gm.getCompletionPercent(plan);

  const lines: string[] = [
    `## Goal Decomposition`,
    `**Goal:** ${input.goal}`,
    `**Goal ID:** \`${plan.goalId}\``,
    `**Progress:** ${completion}%`,
    '',
    '### Subtask Dependency Graph',
  ];

  for (const task of plan.subtasks) {
    const icon = task.status === 'completed' ? '✅' : task.status === 'in_progress' ? '🔄' : task.status === 'blocked' ? '🚫' : '⬜';
    const deps = task.dependsOn.length > 0 ? ` ← depends on: ${task.dependsOn.join(', ')}` : '';
    const effort = `[${task.estimatedEffort}]`;
    lines.push(`- ${icon} **${task.title}** ${effort}${deps}`);
  }

  if (nextAction) {
    lines.push('', `### Next Action`, `▶️ **${nextAction.title}** (${nextAction.estimatedEffort})`);
  } else {
    const stalled = gm.detectStalledGoal(plan);
    if (stalled) {
      lines.push('', `⚠️ **Goal appears stalled** — no progress in 24h. Consider replanning or abandoning.`);
    } else {
      lines.push('', `✅ All tasks complete or blocked. No next action available.`);
    }
  }

  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Knowledge graph handler ────────────────────────────────────────

export async function handleExploreGraph(args: unknown): Promise<TextContent[]> {
  const input = ExploreGraphInput.parse(args);
  if (!is_database_connected()) return [{ type: 'text', text: '⚠️ MongoDB disconnected.' }];
  const db = get_database();

  const scopeFilter = await buildScopeFilter(resolveUserId((args as any).user_id));
  const nodeFilter: Record<string, unknown> = { ...scopeFilter };
  if (input.query) {
    try {
      nodeFilter.$text = { $search: input.query };
    } catch {
      nodeFilter.name = { $regex: new RegExp(input.query.split(/\s+/).join('|'), 'i') };
    }
  }

  const unifiedNodes = await db.collection('knowledge_nodes')
    .find(nodeFilter)
    .limit(input.limit)
    .toArray();
  const legacyNodes = await readLegacyKnowledgeNodes(db, {
    scopeFilter,
    query: input.query,
    limit: input.limit,
  });
  const nodes = mergeKnowledgeNodes(unifiedNodes, legacyNodes).slice(0, input.limit);

  // Node identity/label helpers. Nodes store their business fields under
  // `properties` (name/summary), and relationships reference nodes by the
  // UUID `id` field (NOT the Mongo `_id`). Read from both, preferring
  // `properties`, so labels render and edges actually match.
  const nodeName = (n: any): string =>
    n?.properties?.name || n?.name || n?.id || String(n?._id);
  const nodeSummary = (n: any): string =>
    n?.properties?.summary || n?.summary || n?.properties?.description || '';

  let edges: any[] = [];
  const idToName = new Map<string, string>();
  if (input.include_edges && nodes.length > 0) {
    // Relationships link nodes by their UUID `id`, so match on that.
    const nodeUuids = nodes.map(n => n.id).filter(Boolean);
    for (const n of nodes) if (n.id) idToName.set(n.id, nodeName(n));
    const unifiedEdges = await db.collection('knowledge_relationships')
      .find({ $or: [{ from_id: { $in: nodeUuids } }, { to_id: { $in: nodeUuids } }] })
      .limit(50)
      .toArray();
    const legacyEdges = await readLegacyKnowledgeRelationships(db, { scopeFilter, nodeIds: nodeUuids, limit: 50 });
    edges = mergeKnowledgeRelationships(unifiedEdges, legacyEdges).slice(0, 50);
    // Resolve any endpoint names we don't already have loaded, for readability.
    const missing = new Set<string>();
    for (const e of edges) {
      if (e.from_id && !idToName.has(e.from_id)) missing.add(e.from_id);
      if (e.to_id && !idToName.has(e.to_id)) missing.add(e.to_id);
    }
    if (missing.size > 0) {
      // Endpoint resolution must stay inside the caller's scope: an edge may
      // touch a node owned by another identity, whose name must not leak here.
      const extra = await db.collection('knowledge_nodes')
        .find({ ...scopeFilter, id: { $in: [...missing] } })
        .toArray();
      for (const n of extra) if (n.id) idToName.set(n.id, nodeName(n));
      const stillMissing = [...missing].filter((id) => !idToName.has(id));
      if (stillMissing.length > 0) {
        const legacyDocs = await db.collection('memory_nodes')
          .find({ ...scopeFilter, _id: { $in: stillMissing } } as any)
          .toArray();
        const legacyExtra = legacyDocs.map((doc: any) => memoryNodeToKnowledgeNode(doc, new Date()));
        for (const n of legacyExtra) if (n.id) idToName.set(n.id, nodeName(n));
      }
    }
  }

  const lines: string[] = [
    `## Knowledge Graph`,
    `**Nodes:** ${nodes.length} | **Edges:** ${edges.length}`,
    '',
    '### Nodes',
  ];
  if (nodes.length === 0) lines.push('*None found*');
  else nodes.forEach((n: any) => {
    const summary = nodeSummary(n);
    lines.push(`- **${nodeName(n)}** [${n.type || 'entity'}]${summary ? ` — ${summary.slice(0, 100)}` : ''}`);
  });

  if (input.include_edges) {
    lines.push('', '### Relationships');
    if (edges.length === 0) lines.push('*None*');
    else edges.forEach((e: any) => {
      const from = idToName.get(e.from_id) || e.from_id;
      const to = idToName.get(e.to_id) || e.to_id;
      lines.push(`- ${from} —[${e.relationship_type || e.type || 'related'}]→ ${to}`);
    });
  }
  return [{ type: 'text', text: lines.join('\n') }];
}

// ── Working memory handler ─────────────────────────────────────────

export async function handleWorkingMemory(args: unknown): Promise<TextContent[]> {
  const input = WorkingMemoryInput.parse(args);
  // F1: working memory is caller-bound — untrusted callers can never address
  // another user's working memory (the dispatch pin re-applied defensively).
  const userId = resolveUserId((args as any)?.user_id);

  if (input.action === 'get') {
    const items = await working_memory_service.get_session_memory(userId, input.session_id, input.limit);
    const lines: string[] = [`## Working Memory: ${input.session_id}`, `**Items:** ${items.length}`, ''];
    items.forEach((item: any, i: number) => {
      lines.push(`${i + 1}. ${typeof item.content === 'string' ? item.content.slice(0, 200) : JSON.stringify(item.content).slice(0, 200)}`);
    });
    return [{ type: 'text', text: lines.join('\n') }];
  }

  if (input.action === 'store') {
    if (!input.content) return [{ type: 'text', text: '⚠️ content is required for store action.' }];
    const id = await working_memory_service.store(userId, input.session_id, input.content);
    return [{ type: 'text', text: `✅ Stored in working memory.\n**ID:** ${id}\n**Session:** ${input.session_id}` }];
  }

  if (input.action === 'delete') {
    const items = await working_memory_service.get_session_memory(userId, input.session_id);
    for (const item of items) {
      await working_memory_service.delete(item.id);
    }
    return [{ type: 'text', text: `✅ Working memory cleared for session ${input.session_id} (${items.length} items removed).` }];
  }

  return [{ type: 'text', text: '⚠️ Unknown action.' }];
}
