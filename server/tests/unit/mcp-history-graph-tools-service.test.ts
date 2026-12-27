/**
 * Unit tests: Orchestration — MCP history / temporal-context / goal / graph /
 * working-memory handlers (F2.20).
 *
 * Covers the five inline MCP handlers moved out of mcp-server.ts into
 * services/orchestration/mcp-history-graph-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases, the tool registrations and
 *    re-exports the same handler and schema names, and the service never
 *    reaches back into mcp-server, routes, index or composition (and does not
 *    import the MCP SDK);
 *  - locked handlers (e.g. handleTemporalRecall / handleGetJournal) stay in
 *    mcp-server.ts;
 *  - output text is byte-for-byte unchanged: disconnected guards, history
 *    lines, temporal-context sections, goal-decomposition icons and
 *    Next-Action / stalled / all-complete variants, knowledge-graph nodes
 *    and relationships, working-memory get/store/delete/unknown messages;
 *  - caller pinning resolves untrusted callers through resolveUserId();
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  connected: false,
  getDatabaseCalls: 0,
  episodicEvents: [] as any[],
  episodicFinds: [] as any[],
  episodicSorts: [] as any[],
  episodicLimits: [] as any[],
  semanticFacts: [] as any[],
  semanticFinds: [] as any[],
  semanticSorts: [] as any[],
  semanticLimits: [] as any[],
  semanticThrows: false,
  graphNodes: [] as any[],
  extraNodes: [] as any[],
  graphEdges: [] as any[],
  nodeFinds: [] as any[],
  nodeLimits: [] as any[],
  nodeToArrays: 0,
  edgeFinds: [] as any[],
  edgeLimits: [] as any[],
  scopeCalls: [] as (string | undefined)[],
  wmItems: [] as any[],
  wmStoreId: 'wm-1',
  wmGetCalls: [] as any[][],
  wmStoreCalls: [] as any[][],
  wmDeleteCalls: [] as string[],
  wmGetThrows: false,
  plan: { goalId: 'goal-1', subtasks: [] as any[] },
  nextAction: null as any,
  completion: 0,
  stalled: false,
  goalGetInstanceCalls: 0,
  decomposeGoalCalls: [] as any[][],
  detectStalledCalls: 0,
}));

vi.mock('../../src/database/connection.js', () => ({
  is_database_connected: () => h.connected,
  get_database: () => {
    h.getDatabaseCalls += 1;
    return {
      collection: (name: string) => {
        if (name === 'episodic_events') {
          return {
            find: (filter: any) => {
              h.episodicFinds.push(filter);
              const cursor = {
                sort: (s: any) => {
                  h.episodicSorts.push(s);
                  return cursor;
                },
                limit: (n: number) => {
                  h.episodicLimits.push(n);
                  return cursor;
                },
                toArray: async () => h.episodicEvents,
              };
              return cursor;
            },
          };
        }
        if (name === 'semantic_facts') {
          return {
            find: (filter: any) => {
              h.semanticFinds.push(filter);
              const cursor = {
                sort: (s: any) => {
                  h.semanticSorts.push(s);
                  return cursor;
                },
                limit: (n: number) => {
                  h.semanticLimits.push(n);
                  return cursor;
                },
                toArray: async () => {
                  if (h.semanticThrows) throw new Error('semantic boom');
                  return h.semanticFacts;
                },
              };
              return cursor;
            },
          };
        }
        if (name === 'knowledge_nodes') {
          return {
            find: (filter: any) => {
              h.nodeFinds.push(filter);
              const cursor = {
                limit: (n: number) => {
                  h.nodeLimits.push(n);
                  return cursor;
                },
                toArray: async () => {
                  h.nodeToArrays += 1;
                  return h.nodeToArrays === 1 ? h.graphNodes : h.extraNodes;
                },
              };
              return cursor;
            },
          };
        }
        if (name === 'knowledge_relationships') {
          return {
            find: (filter: any) => {
              h.edgeFinds.push(filter);
              const cursor = {
                limit: (n: number) => {
                  h.edgeLimits.push(n);
                  return cursor;
                },
                toArray: async () => h.graphEdges,
              };
              return cursor;
            },
          };
        }
        if (name === 'memory_nodes') {
          return {
            find: (_filter: any) => {
              const cursor: any = {
                sort: (_s: any) => cursor,
                limit: (_n: number) => cursor,
                toArray: async () => [],
              };
              return cursor;
            },
          };
        }
        if (name === 'memory_edges') {
          return {
            find: (_filter: any) => {
              const cursor: any = {
                limit: (_n: number) => cursor,
                toArray: async () => [],
              };
              return cursor;
            },
          };
        }
        throw new Error(`unexpected collection ${name}`);
      },
    };
  },
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  buildScopeFilter: async (userId?: string) => {
    h.scopeCalls.push(userId);
    return { user_id: userId };
  },
}));

vi.mock('../../src/services/memory/working-memory-service.js', () => ({
  working_memory_service: {
    get_session_memory: (userId: string, sessionId: string, limit?: number) => {
      h.wmGetCalls.push([userId, sessionId, limit]);
      if (h.wmGetThrows) return Promise.reject(new Error('wm boom'));
      return Promise.resolve(h.wmItems);
    },
    store: (userId: string, sessionId: string, content: string) => {
      h.wmStoreCalls.push([userId, sessionId, content]);
      return Promise.resolve(h.wmStoreId);
    },
    delete: (id: string) => {
      h.wmDeleteCalls.push(id);
      return Promise.resolve(true);
    },
  },
}));

vi.mock('../../src/services/processing/goal-manager.js', () => ({
  GoalManager: {
    get_instance: () => {
      h.goalGetInstanceCalls += 1;
      return {
        decomposeGoal: (userId: string, goal: string) => {
          h.decomposeGoalCalls.push([userId, goal]);
          return Promise.resolve(h.plan);
        },
        getNextAction: (_plan: any) => h.nextAction,
        getCompletionPercent: (_plan: any) => h.completion,
        detectStalledGoal: (_plan: any) => {
          h.detectStalledCalls += 1;
          return h.stalled;
        },
      };
    },
  },
}));

import {
  handleGetHistory,
  handleTemporalContext,
  handleDecomposeGoal,
  handleExploreGraph,
  handleWorkingMemory,
  GetHistoryInput,
  TemporalContextInput,
  DecomposeGoalInput,
  ExploreGraphInput,
  WorkingMemoryInput,
} from '../../src/services/orchestration/mcp-history-graph-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-history-graph-tools-service.ts'),
  'utf8',
);

const HANDLER_NAMES = [
  'handleGetHistory',
  'handleTemporalContext',
  'handleDecomposeGoal',
  'handleExploreGraph',
  'handleWorkingMemory',
] as const;

const SCHEMA_NAMES = [
  'GetHistoryInput',
  'TemporalContextInput',
  'DecomposeGoalInput',
  'ExploreGraphInput',
  'WorkingMemoryInput',
] as const;

function asCaller<T>(userId: string, fn: () => T): T {
  return runWithCaller({ user_id: userId, trusted: true }, fn);
}

beforeEach(() => {
  vi.clearAllMocks();
  h.connected = false;
  h.getDatabaseCalls = 0;
  h.episodicEvents = [];
  h.episodicFinds = [];
  h.episodicSorts = [];
  h.episodicLimits = [];
  h.semanticFacts = [];
  h.semanticFinds = [];
  h.semanticSorts = [];
  h.semanticLimits = [];
  h.semanticThrows = false;
  h.graphNodes = [];
  h.extraNodes = [];
  h.graphEdges = [];
  h.nodeFinds = [];
  h.nodeLimits = [];
  h.nodeToArrays = 0;
  h.edgeFinds = [];
  h.edgeLimits = [];
  h.scopeCalls = [];
  h.wmItems = [];
  h.wmStoreId = 'wm-1';
  h.wmGetCalls = [];
  h.wmStoreCalls = [];
  h.wmDeleteCalls = [];
  h.wmGetThrows = false;
  h.plan = { goalId: 'goal-1', subtasks: [] };
  h.nextAction = null;
  h.completion = 0;
  h.stalled = false;
  h.goalGetInstanceCalls = 0;
  h.decomposeGoalCalls = [];
  h.detectStalledCalls = 0;
});

describe('source assertions — orchestration service owns the five handlers', () => {
  it('mcp-server.ts no longer defines any of the five handlers', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
      expect(mcpServerSource).not.toMatch(new RegExp(`\\basync function ${name}\\b`));
    }
  });

  it('mcp-server.ts imports and re-exports the handlers and all five schemas from the service', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-history-graph-tools-service.js'",
    );
    for (const name of [...HANDLER_NAMES, ...SCHEMA_NAMES]) {
      expect(mcpServerSource).toContain(name);
    }
    expect(mcpServerSource).toMatch(
      /import \{\s*handleGetHistory,\s*handleTemporalContext,\s*handleDecomposeGoal,\s*handleExploreGraph,\s*handleWorkingMemory,\s*GetHistoryInput,\s*TemporalContextInput,\s*DecomposeGoalInput,\s*ExploreGraphInput,\s*WorkingMemoryInput,\s*\} from '\.\/services\/orchestration\/mcp-history-graph-tools-service\.js';/,
    );
    expect(mcpServerSource).toMatch(
      /export \{\s*handleGetHistory,\s*handleTemporalContext,\s*handleDecomposeGoal,\s*handleExploreGraph,\s*handleWorkingMemory,\s*GetHistoryInput,\s*TemporalContextInput,\s*DecomposeGoalInput,\s*ExploreGraphInput,\s*WorkingMemoryInput,\s*\};/,
    );
  });

  it('the tool registrations still build JSON schemas from the moved zod schemas', () => {
    expect(mcpServerSource).toContain('zodToJsonSchema(GetHistoryInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(TemporalContextInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(DecomposeGoalInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(ExploreGraphInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(WorkingMemoryInput)');
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    expect(mcpServerSource).toContain(
      "case 'get_conversation_history': result = await handleGetHistory(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_temporal_context': result = await handleTemporalContext(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'decompose_goal': result = await handleDecomposeGoal(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'explore_graph': result = await handleExploreGraph(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'working_memory': result = await handleWorkingMemory(args); break;",
    );
  });

  it('leaves the locked handlers in mcp-server.ts', () => {
    expect(mcpServerSource).toMatch(/^async function handleTemporalRecall\(/m);
    expect(mcpServerSource).toMatch(/^(?:export )?async function handleTemporalSearch\(/m);
    expect(mcpServerSource).toMatch(/^async function handleGetJournal\(/m);
    expect(mcpServerSource).toMatch(/^async function handleListMissions\(/m);
  });

  it('the service exports all five handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    const expected = [
      'export async function handleGetHistory(args: unknown): Promise<TextContent[]> {',
      'export async function handleTemporalContext(args: unknown): Promise<TextContent[]> {',
      'export async function handleDecomposeGoal(args: unknown): Promise<TextContent[]> {',
      'export async function handleExploreGraph(args: unknown): Promise<TextContent[]> {',
      'export async function handleWorkingMemory(args: unknown): Promise<TextContent[]> {',
    ];
    for (const signature of expected) {
      expect(serviceSource, `${signature} should be exported from the service`).toContain(signature);
    }
  });

  it('the service exports the five zod schemas verbatim', () => {
    expect(serviceSource).toContain('export const GetHistoryInput = z.object({');
    expect(serviceSource).toContain("session_id: z.string().describe('Conversation session ID')");
    expect(serviceSource).toContain('limit: z.number().int().optional().default(20)');
    expect(serviceSource).toContain('export const TemporalContextInput = z.object({');
    expect(serviceSource).toContain("session_id: z.string().describe('Session ID for context recovery')");
    expect(serviceSource).toContain('export const DecomposeGoalInput = z.object({');
    expect(serviceSource).toContain("goal: z.string().min(1).describe('The goal text to decompose into subtasks')");
    expect(serviceSource).toContain('export const ExploreGraphInput = z.object({');
    expect(serviceSource).toContain("query: z.string().optional().describe('Optional keyword filter for nodes')");
    expect(serviceSource).toContain("limit: z.number().int().min(1).max(100).optional().default(20).describe('Max nodes to return')");
    expect(serviceSource).toContain("include_edges: z.boolean().optional().default(true).describe('Include relationships between nodes')");
    expect(serviceSource).toContain('export const WorkingMemoryInput = z.object({');
    expect(serviceSource).toContain("session_id: z.string().min(1).describe('Session ID to read/write working memory for')");
    expect(serviceSource).toContain("action: z.enum(['get', 'store', 'delete']).describe('Action: get current memory, store new item, or delete session')");
    expect(serviceSource).toContain("content: z.string().optional().describe('Content to store (required for store action)')");
    expect(serviceSource).toContain("limit: z.number().int().min(1).max(50).optional().default(10).describe('Max items to return (get action)')");
    expect(GetHistoryInput.parse({ session_id: 's' })).toEqual({ session_id: 's', limit: 20 });
    expect(TemporalContextInput.parse({ user_id: 'u', session_id: 's' })).toEqual({ user_id: 'u', session_id: 's' });
    expect(DecomposeGoalInput.parse({ goal: 'g' })).toEqual({ goal: 'g' });
    expect(ExploreGraphInput.parse({})).toEqual({ limit: 20, include_edges: true });
    expect(WorkingMemoryInput.parse({ session_id: 's', action: 'get' })).toEqual({
      session_id: 's',
      action: 'get',
      limit: 10,
    });
  });

  it('the service preserves the caller pinning and GoalManager inside the bodies', () => {
    expect(serviceSource).toContain('resolveUserId((args as any).user_id)');
    expect(serviceSource).toContain('resolveUserId((args as any)?.user_id)');
    expect(serviceSource).toContain('GoalManager.get_instance()');
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });

  it('zod validation rejects malformed arguments', () => {
    expect(() => GetHistoryInput.parse({})).toThrow();
    expect(() => TemporalContextInput.parse({ user_id: 'u' })).toThrow();
    expect(() => DecomposeGoalInput.parse({ goal: '' })).toThrow();
    expect(() => ExploreGraphInput.parse({ limit: 0 })).toThrow();
    expect(() => ExploreGraphInput.parse({ limit: 101 })).toThrow();
    expect(() => WorkingMemoryInput.parse({ session_id: '', action: 'get' })).toThrow();
    expect(() => WorkingMemoryInput.parse({ session_id: 's', action: 'nope' })).toThrow();
  });
});

describe('handleGetHistory', () => {
  it('returns the not-connected guard without touching the database', async () => {
    h.connected = false;
    const result = await handleGetHistory({ session_id: 's', limit: 5 });
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB is not connected.' }]);
    expect(h.getDatabaseCalls).toBe(0);
    expect(h.scopeCalls).toEqual([]);
  });

  it('reports an empty session with the exact backticked message', async () => {
    h.connected = true;
    h.episodicEvents = [];
    const result = await asCaller('alice', () => handleGetHistory({ session_id: 's', limit: 5 }));
    expect(result).toEqual([{ type: 'text', text: 'No history for session `s`.' }]);
    expect(h.scopeCalls).toEqual(['alice']);
    expect(h.episodicFinds).toEqual([{ user_id: 'alice', session_id: 's' }]);
    expect(h.episodicSorts).toEqual([{ timestamp: 1 }]);
    expect(h.episodicLimits).toEqual([5]);
  });

  it('renders chronological conversation history lines', async () => {
    h.connected = true;
    const t1 = new Date('2026-12-24T10:00:00.000Z');
    h.episodicEvents = [
      { timestamp: t1, content: { role: 'user', message: 'hello' } },
      { content: { role: 'assistant', message: 'hi there' } },
      {},
    ];
    const result = await asCaller('alice', () => handleGetHistory({ session_id: 's' }));
    expect(result).toEqual([{
      type: 'text',
      text: '## Conversation History: s\n'
        + '\n'
        + `**[${t1.toLocaleTimeString()}] user:** hello\n`
        + '**[?] assistant:** hi there\n'
        + '**[?] ?:** (empty)',
    }]);
    expect(h.episodicLimits).toEqual([20]);
  });

  it('pins an untrusted caller to its own identity even when user_id is passed', async () => {
    h.connected = true;
    await runWithCaller({ user_id: 'pinned-user', trusted: false }, () =>
      handleGetHistory({ session_id: 's', user_id: 'other-user' }),
    );
    expect(h.scopeCalls).toEqual(['pinned-user']);
    expect(h.episodicFinds).toEqual([{ user_id: 'pinned-user', session_id: 's' }]);
  });
});

describe('handleTemporalContext', () => {
  it('returns the disconnected guard without touching the database', async () => {
    h.connected = false;
    const result = await asCaller('alice', () =>
      handleTemporalContext({ user_id: 'alice', session_id: 's' }),
    );
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB disconnected.' }]);
    expect(h.getDatabaseCalls).toBe(0);
    expect(h.wmGetCalls).toEqual([]);
  });

  it('renders the recent events, working memory and semantic facts sections', async () => {
    h.connected = true;
    h.episodicEvents = [
      { timestamp: new Date('2026-12-24T10:00:00.000Z'), content: { role: 'user', message: 'hello' } },
    ];
    h.wmItems = [{ content: 'wm-note' }];
    h.semanticFacts = [{ content: 'fact one' }];

    const result = await asCaller('alice', () =>
      handleTemporalContext({ user_id: 'alice', session_id: 's' }),
    );

    expect(result).toEqual([{
      type: 'text',
      text: '## Temporal Context — alice / s\n'
        + '### Recent Events (1)\n'
        + '- [2026-12-24T10:00:00.000Z] user: hello\n'
        + '\n'
        + '### Working Memory (1)\n'
        + '- {"content":"wm-note"}\n'
        + '\n'
        + '### Semantic Facts (1)\n'
        + '- fact one',
    }]);
    expect(h.episodicFinds).toEqual([{ user_id: 'alice', session_id: 's' }]);
    expect(h.episodicSorts).toEqual([{ timestamp: -1 }]);
    expect(h.episodicLimits).toEqual([10]);
    expect(h.wmGetCalls).toEqual([['alice', 's', 5]]);
    expect(h.semanticFinds).toEqual([{ user_id: 'alice' }]);
    expect(h.semanticSorts).toEqual([{ last_accessed: -1 }]);
    expect(h.semanticLimits).toEqual([5]);
  });

  it('swallows working-memory and semantic-fact failures and still renders the header', async () => {
    h.connected = true;
    h.episodicEvents = [];
    h.wmGetThrows = true;
    h.semanticThrows = true;

    const result = await asCaller('alice', () =>
      handleTemporalContext({ user_id: 'alice', session_id: 's' }),
    );
    expect(result).toEqual([{
      type: 'text',
      text: '## Temporal Context — alice / s\n'
        + '### Recent Events (0)\n'
        + '\n'
        + '### Working Memory (0)\n'
        + '\n'
        + '### Semantic Facts (0)',
    }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    h.connected = true;
    await runWithCaller({ user_id: 'pinned-user', trusted: false }, () =>
      handleTemporalContext({ user_id: 'other-user', session_id: 's' }),
    );
    expect(h.episodicFinds).toEqual([{ user_id: 'pinned-user', session_id: 's' }]);
    expect(h.wmGetCalls).toEqual([['pinned-user', 's', 5]]);
    expect(h.semanticFinds).toEqual([{ user_id: 'pinned-user' }]);
  });

  it('rejects missing input via zod', async () => {
    await expect(handleTemporalContext({ session_id: 's' })).rejects.toThrow();
  });
});

describe('handleDecomposeGoal', () => {
  it('renders the subtask dependency graph, icons and Next Action', async () => {
    h.plan = {
      goalId: 'goal-1',
      subtasks: [
        { title: 'Research', status: 'completed', dependsOn: [], estimatedEffort: 'low' },
        { title: 'Build', status: 'in_progress', dependsOn: ['t1', 't2'], estimatedEffort: 'high' },
        { title: 'Wait', status: 'blocked', dependsOn: [], estimatedEffort: 'med' },
        { title: 'Ship', status: 'pending', dependsOn: [], estimatedEffort: 'small' },
      ],
    };
    h.nextAction = { title: 'Build', estimatedEffort: 'high' };
    h.completion = 40;

    const result = await asCaller('alice', () => handleDecomposeGoal({ goal: 'g' }));

    expect(result).toEqual([{
      type: 'text',
      text: '## Goal Decomposition\n'
        + '**Goal:** g\n'
        + '**Goal ID:** `goal-1`\n'
        + '**Progress:** 40%\n'
        + '\n'
        + '### Subtask Dependency Graph\n'
        + '- ✅ **Research** [low]\n'
        + '- 🔄 **Build** [high] ← depends on: t1, t2\n'
        + '- 🚫 **Wait** [med]\n'
        + '- ⬜ **Ship** [small]\n'
        + '\n'
        + '### Next Action\n'
        + '▶️ **Build** (high)',
    }]);
    expect(h.goalGetInstanceCalls).toBe(1);
    expect(h.decomposeGoalCalls).toEqual([['alice', 'g']]);
    expect(h.detectStalledCalls).toBe(0);
  });

  it('renders the stalled warning when no next action exists and the goal is stalled', async () => {
    h.plan = { goalId: 'goal-2', subtasks: [] };
    h.nextAction = null;
    h.completion = 0;
    h.stalled = true;

    const result = await asCaller('alice', () => handleDecomposeGoal({ goal: 'g' }));
    expect(result[0].text).toBe(
      '## Goal Decomposition\n'
      + '**Goal:** g\n'
      + '**Goal ID:** `goal-2`\n'
      + '**Progress:** 0%\n'
      + '\n'
      + '### Subtask Dependency Graph\n'
      + '\n'
      + '⚠️ **Goal appears stalled** — no progress in 24h. Consider replanning or abandoning.',
    );
    expect(h.detectStalledCalls).toBe(1);
  });

  it('renders the all-complete message when nothing is stalled', async () => {
    h.plan = { goalId: 'goal-3', subtasks: [] };
    h.nextAction = null;
    h.completion = 100;
    h.stalled = false;

    const result = await asCaller('alice', () => handleDecomposeGoal({ goal: 'g' }));
    expect(result[0].text).toContain(
      '\n\n✅ All tasks complete or blocked. No next action available.',
    );
    expect(h.detectStalledCalls).toBe(1);
  });

  it('pins an untrusted caller before decomposing the goal', async () => {
    h.plan = { goalId: 'goal-4', subtasks: [] };
    await runWithCaller({ user_id: 'pinned-user', trusted: false }, () =>
      handleDecomposeGoal({ goal: 'g', user_id: 'other-user' }),
    );
    expect(h.decomposeGoalCalls).toEqual([['pinned-user', 'g']]);
  });

  it('rejects an empty goal via zod', async () => {
    await expect(handleDecomposeGoal({ goal: '' })).rejects.toThrow();
  });
});

describe('handleExploreGraph', () => {
  it('returns the disconnected guard without touching the database', async () => {
    h.connected = false;
    const result = await handleExploreGraph({});
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB disconnected.' }]);
    expect(h.getDatabaseCalls).toBe(0);
    expect(h.scopeCalls).toEqual([]);
  });

  it('renders nodes and resolved relationships, including extra endpoint lookups', async () => {
    h.connected = true;
    h.graphNodes = [
      { id: 'n1', properties: { name: 'Alpha', summary: 'First node' }, type: 'concept' },
      { id: 'n2', name: 'Beta' },
      { _id: 'mongo-only' },
    ];
    h.extraNodes = [{ id: 'n3', properties: { name: 'Gamma' } }];
    h.graphEdges = [
      { from_id: 'n1', to_id: 'n3', relationship_type: 'links' },
      { from_id: 'n2', to_id: 'n2', type: 'self' },
      { from_id: 'n1', to_id: 'n-missing' },
    ];

    const result = await asCaller('alice', () => handleExploreGraph({}));

    expect(result).toEqual([{
      type: 'text',
      text: '## Knowledge Graph\n'
        + '**Nodes:** 3 | **Edges:** 3\n'
        + '\n'
        + '### Nodes\n'
        + '- **Alpha** [concept] — First node\n'
        + '- **Beta** [entity]\n'
        + '- **mongo-only** [entity]\n'
        + '\n'
        + '### Relationships\n'
        + '- Alpha —[links]→ Gamma\n'
        + '- Beta —[self]→ Beta\n'
        + '- Alpha —[related]→ n-missing',
    }]);
    expect(h.scopeCalls).toEqual(['alice']);
    expect(h.nodeFinds[0]).toEqual({ user_id: 'alice' });
    expect(h.nodeLimits).toEqual([20]);
    expect(h.edgeFinds).toEqual([{
      $or: [{ from_id: { $in: ['n1', 'n2'] } }, { to_id: { $in: ['n1', 'n2'] } }],
    }]);
    expect(h.edgeLimits).toEqual([50]);
    expect(h.nodeFinds[1]).toEqual({ user_id: 'alice', id: { $in: ['n3', 'n-missing'] } });
    expect(h.nodeToArrays).toBe(2);
  });

  it('applies the query filter and the requested limit', async () => {
    h.connected = true;
    h.graphNodes = [{ id: 'n1', name: 'Alpha' }];
    const result = await asCaller('alice', () => handleExploreGraph({ query: 'alpha', limit: 5 }));

    expect(h.nodeFinds[0]).toEqual({ user_id: 'alice', $text: { $search: 'alpha' } });
    expect(h.nodeLimits).toEqual([5]);
    expect(result[0].text).toContain('## Knowledge Graph');
    expect(result[0].text).toContain('### Relationships\n*None*');
  });

  it('renders empty-state markers when there are no nodes', async () => {
    h.connected = true;
    h.graphNodes = [];
    h.graphEdges = [];

    const result = await asCaller('alice', () => handleExploreGraph({}));
    expect(result).toEqual([{
      type: 'text',
      text: '## Knowledge Graph\n'
        + '**Nodes:** 0 | **Edges:** 0\n'
        + '\n'
        + '### Nodes\n'
        + '*None found*\n'
        + '\n'
        + '### Relationships\n'
        + '*None*',
    }]);
    expect(h.edgeFinds).toEqual([]);
  });

  it('omits the relationships section when include_edges is false', async () => {
    h.connected = true;
    h.graphNodes = [{ id: 'n1', name: 'Alpha' }];

    const result = await asCaller('alice', () =>
      handleExploreGraph({ include_edges: false }),
    );
    expect(result[0].text).toBe(
      '## Knowledge Graph\n'
      + '**Nodes:** 1 | **Edges:** 0\n'
      + '\n'
      + '### Nodes\n'
      + '- **Alpha** [entity]',
    );
    expect(h.edgeFinds).toEqual([]);
  });

  it('pins an untrusted caller when building the node scope filter', async () => {
    h.connected = true;
    await runWithCaller({ user_id: 'pinned-user', trusted: false }, () =>
      handleExploreGraph({ user_id: 'other-user' }),
    );
    expect(h.nodeFinds[0]).toEqual({ user_id: 'pinned-user' });
  });
});

describe('handleWorkingMemory', () => {
  it('renders the working memory items for the get action', async () => {
    h.wmItems = [{ content: 'first note' }, { content: { k: 'v' } }];
    const result = await asCaller('alice', () =>
      handleWorkingMemory({ session_id: 's', action: 'get' }),
    );
    expect(result).toEqual([{
      type: 'text',
      text: '## Working Memory: s\n'
        + '**Items:** 2\n'
        + '\n'
        + '1. first note\n'
        + '2. {"k":"v"}',
    }]);
    expect(h.wmGetCalls).toEqual([['alice', 's', 10]]);
  });

  it('requires content for the store action', async () => {
    const result = await asCaller('alice', () =>
      handleWorkingMemory({ session_id: 's', action: 'store' }),
    );
    expect(result).toEqual([{ type: 'text', text: '⚠️ content is required for store action.' }]);
    expect(h.wmStoreCalls).toEqual([]);
  });

  it('stores content and reports the id and session', async () => {
    h.wmStoreId = 'wm-42';
    const result = await asCaller('alice', () =>
      handleWorkingMemory({ session_id: 's', action: 'store', content: 'remember this' }),
    );
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Stored in working memory.\n**ID:** wm-42\n**Session:** s',
    }]);
    expect(h.wmStoreCalls).toEqual([['alice', 's', 'remember this']]);
  });

  it('deletes every item in the session for the delete action', async () => {
    h.wmItems = [{ id: 'i1', content: 'a' }, { id: 'i2', content: 'b' }];
    const result = await asCaller('alice', () =>
      handleWorkingMemory({ session_id: 's', action: 'delete' }),
    );
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Working memory cleared for session s (2 items removed).',
    }]);
    expect(h.wmGetCalls).toEqual([['alice', 's', undefined]]);
    expect(h.wmDeleteCalls).toEqual(['i1', 'i2']);
  });

  it('renders the unknown-action fallback when the action is not recognised', async () => {
    const spy = vi.spyOn(WorkingMemoryInput, 'parse').mockReturnValueOnce({
      session_id: 's',
      action: 'bogus',
      limit: 10,
    } as any);
    const result = await asCaller('alice', () =>
      handleWorkingMemory({ session_id: 's', action: 'get' }),
    );
    spy.mockRestore();
    expect(result).toEqual([{ type: 'text', text: '⚠️ Unknown action.' }]);
  });

  it('pins an untrusted caller to its own working memory', async () => {
    await runWithCaller({ user_id: 'pinned-user', trusted: false }, () =>
      handleWorkingMemory({ session_id: 's', action: 'get', user_id: 'other-user' }),
    );
    expect(h.wmGetCalls).toEqual([['pinned-user', 's', 10]]);
  });

  it('rejects invalid input via zod', async () => {
    await expect(handleWorkingMemory({ session_id: '', action: 'get' })).rejects.toThrow();
    await expect(handleWorkingMemory({ session_id: 's', action: 'purge' })).rejects.toThrow();
    expect(h.wmGetCalls).toEqual([]);
  });
});
