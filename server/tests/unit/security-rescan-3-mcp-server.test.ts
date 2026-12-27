/**
 * Security rescan regressions — MCP server (G7):
 *  - code-graph handlers are operator-only and never echo absolute host roots
 *  - MCP POST rate limiting (general + stricter expensive-tool bucket) and
 *    trusted-only tool dispatcher gate
 *  - per-request AsyncLocalStorage identity isolation (no transport WeakMap)
 *    and MCP session owner binding (403 on cross-caller session reuse)
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

const state = vi.hoisted(() => ({
  connected: false,
  nodeCount: 0,
  edgeCount: 0,
  manifest: null as any,
  savedManifests: [] as any[],
  syncLogs: [] as any[],
  extractCalls: 0,
}));

vi.mock('../../src/database/connection.js', () => {
  const fakeDb = {
    collection: (name: string) => ({
      findOne: async () => (name === 'code_scan_state' ? state.manifest : null),
      find: () => {
        const cursor: any = {
          project: () => cursor,
          sort: () => cursor,
          limit: () => cursor,
          toArray: async () => [],
        };
        return cursor;
      },
      countDocuments: async () => (name === 'knowledge_nodes' ? state.nodeCount : state.edgeCount),
      deleteMany: async () => ({ deletedCount: 0 }),
      replaceOne: async (_filter: any, doc: any) => {
        state.savedManifests.push(doc);
        state.manifest = { _id: 'manifest', ...doc };
        return { modifiedCount: 0, upsertedCount: 1 };
      },
      insertOne: async (doc: any) => {
        state.syncLogs.push(doc);
        return { insertedId: 'log-id' };
      },
      bulkWrite: async (ops: any[]) => {
        if (name === 'knowledge_nodes') state.nodeCount += ops.length;
        if (name === 'knowledge_relationships') state.edgeCount += ops.length;
        return { upsertedCount: ops.length, modifiedCount: 0, matchedCount: 0 };
      },
      updateMany: async () => ({ modifiedCount: 0 }),
    }),
  };
  return {
    get_database: () => fakeDb,
    is_database_connected: () => state.connected,
    connect_to_mongodb: async () => null,
    close_connection: async () => {},
  };
});

vi.mock('../../src/services/code-graph/codebase-extractor.js', () => ({
  extractFile: async (_root: string, relPath: string) => {
    state.extractCalls += 1;
    return {
      nodes: [
        {
          id: `${relPath}:fn:hello`,
          label: 'hello',
          kind: 'function',
          sourceFile: relPath,
        },
      ],
      edges: [],
      errors: [],
    };
  },
}));

import {
  TRUSTED_ONLY_TOOLS,
  McpRateLimiter,
  evaluateMcpRateLimit,
  extractMcpToolCallNames,
  mcpRateLimitKey,
  checkMcpSessionOwner,
  codeGraphRootLabel,
  handleScanCodebase,
  handleSyncCodeGraph,
  handleCodeGraphStatus,
  registerHandlers,
} from '../../src/mcp-server.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');

const UNTRUSTED = { user_id: 'agent-a', trusted: false };
const TRUSTED = { user_id: 'operator', trusted: true };

beforeEach(() => {
  state.connected = false;
  state.nodeCount = 0;
  state.edgeCount = 0;
  state.manifest = null;
  state.savedManifests = [];
  state.syncLogs = [];
  state.extractCalls = 0;
  delete process.env.KATRA_AFFECT_ENABLED;
  delete process.env.KATRA_AFFECT_CONTEXT;
});

describe('code-graph tools — operator gate and root redaction', () => {
  let allowedRoot: string;
  let projectRoot: string;
  let previousAllowed: string | undefined;
  const createdRoots: string[] = [];

  beforeAll(() => {
    previousAllowed = process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS;
  });

  beforeEach(async () => {
    allowedRoot = await mkdtemp(join(tmpdir(), 'katra-g7-allowed-'));
    createdRoots.push(allowedRoot);
    projectRoot = join(allowedRoot, 'project');
    await mkdir(projectRoot);
    await writeFile(join(projectRoot, 'hello.ts'), 'export function hello() { return 1; }\n');
    process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS = allowedRoot;
    state.connected = true;
  });

  afterEach(async () => {
    for (const root of createdRoots.splice(0)) {
      await rm(root, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (previousAllowed === undefined) delete process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS;
    else process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS = previousAllowed;
  });

  it('rejects untrusted callers before parsing or scanning', async () => {
    for (const handler of [handleScanCodebase, handleSyncCodeGraph, handleCodeGraphStatus]) {
      // No caller context = safe default (untrusted), rejected before parse.
      await expect(handler({})).rejects.toThrow('operator only');
      await expect(
        runWithCaller(UNTRUSTED, () => handler({ root: projectRoot })),
      ).rejects.toThrow('operator only');
      await expect(
        runWithCaller(UNTRUSTED, () => handler({ root: '/etc' })),
      ).rejects.toThrow('operator only');
    }
    expect(state.extractCalls).toBe(0);
    expect(state.savedManifests).toHaveLength(0);
    expect(state.syncLogs).toHaveLength(0);
  });

  it('serves trusted callers and hides the absolute host root in output', async () => {
    const scan = await runWithCaller(TRUSTED, () =>
      handleScanCodebase({ root: projectRoot }),
    );
    const scanText = scan[0].text;
    expect(scanText).toContain('## Codebase Scan: project');
    expect(scanText).not.toContain(allowedRoot);
    expect(scanText).not.toContain(projectRoot);

    const sync = await runWithCaller(TRUSTED, () =>
      handleSyncCodeGraph({ root: projectRoot }),
    );
    const syncText = sync[0].text;
    expect(syncText).toContain('## Code Graph Sync: project');
    expect(syncText).not.toContain(allowedRoot);
    expect(syncText).not.toContain(projectRoot);
    expect(state.extractCalls).toBeGreaterThan(0);

    const status = await runWithCaller(TRUSTED, () =>
      handleCodeGraphStatus({ root: projectRoot }),
    );
    const statusText = status[0].text;
    expect(statusText).toContain('## Code Graph Status: project');
    expect(statusText).not.toContain(allowedRoot);
    expect(statusText).not.toContain(projectRoot);
  });

  it('relabels roots relative to the allow-list root or by basename', () => {
    expect(codeGraphRootLabel(projectRoot)).toBe('project');
    expect(codeGraphRootLabel(allowedRoot)).toBe('.');
  });
});

describe('trusted-only MCP tool dispatcher gate', () => {
  function captureCallToolHandler() {
    const handlers = new Map<unknown, (request: any) => Promise<any>>();
    const fakeServer = {
      setRequestHandler: (schema: unknown, handler: (request: any) => Promise<any>) => {
        handlers.set(schema, handler);
      },
    };
    registerHandlers(fakeServer as any);
    const callTool = handlers.get(CallToolRequestSchema);
    expect(callTool).toBeTypeOf('function');
    return callTool!;
  }

  it('refuses untrusted callers for every trusted-only tool with isError text', async () => {
    const callTool = captureCallToolHandler();
    for (const name of TRUSTED_ONLY_TOOLS) {
      const result = await runWithCaller(UNTRUSTED, () =>
        callTool({ params: { name, arguments: {} } }),
      );
      expect(result.isError).toBe(true);
      expect(result.content[0].text).toContain('requires a trusted caller (operator)');
    }
    expect(TRUSTED_ONLY_TOOLS.has('trigger_reflection')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('summarize_time_blocks')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('run_operational_distillation')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('decompose_goal')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('scan_codebase')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('sync_code_graph')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('refine_skill')).toBe(true);
    expect(TRUSTED_ONLY_TOOLS.has('configure_llm')).toBe(true);
  });

  it('lets trusted callers reach a trusted-only tool', async () => {
    const callTool = captureCallToolHandler();
    state.connected = false;
    const result = await runWithCaller(TRUSTED, () =>
      callTool({ params: { name: 'scan_codebase', arguments: { root: '/repos' } } }),
    );
    expect(result.isError).toBe(false);
    expect(result.content[0].text).toContain('MongoDB disconnected');
  });
});

describe('MCP POST rate limiting', () => {
  function fakeRequest(headers: Record<string, string> = {}) {
    return { headers, socket: { remoteAddress: '127.0.0.1' } } as any;
  }

  it('enforces the general cap per caller and returns a retry hint', () => {
    const limiter = new McpRateLimiter({
      generalMax: 2,
      generalWindowMs: 1_000,
      expensiveMax: 10,
      expensiveWindowMs: 1_000,
    });
    expect(limiter.check('caller-a', [], 1_000).allowed).toBe(true);
    expect(limiter.check('caller-a', [], 1_100).allowed).toBe(true);
    const denied = limiter.check('caller-a', [], 1_200);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('general');
    expect(denied.retryAfterSec).toBeGreaterThan(0);
    // A different caller has its own bucket.
    expect(limiter.check('caller-b', [], 1_200).allowed).toBe(true);
  });

  it('applies the stricter cap to expensive tools without penalising cheap calls', () => {
    const limiter = new McpRateLimiter({
      generalMax: 100,
      generalWindowMs: 60_000,
      expensiveMax: 2,
      expensiveWindowMs: 60_000,
    });
    const expensive = ['trigger_reflection'];
    expect(limiter.check('caller-a', expensive, 1_000).allowed).toBe(true);
    expect(limiter.check('caller-a', expensive, 2_000).allowed).toBe(true);
    const denied = limiter.check('caller-a', expensive, 3_000);
    expect(denied.allowed).toBe(false);
    expect(denied.scope).toBe('expensive');
    // General bucket still has room for a non-expensive tool.
    expect(limiter.check('caller-a', ['search_memories'], 3_000).allowed).toBe(true);
  });

  it('prunes idle entries and evicts over the max-entry cap', () => {
    const limiter = new McpRateLimiter({
      generalMax: 10,
      generalWindowMs: 1_000,
      expensiveMax: 10,
      expensiveWindowMs: 1_000,
      maxEntries: 2,
    });
    limiter.check('a', [], 1_000);
    limiter.check('b', [], 1_000);
    limiter.check('c', [], 1_000);
    expect(limiter.size).toBeLessThanOrEqual(2);

    const evictedIdle = limiter.prune(10_000);
    expect(evictedIdle.length).toBeGreaterThan(0);
    expect(limiter.size).toBe(0);
  });

  it('extracts tool names from single and batch JSON-RPC bodies', () => {
    expect(extractMcpToolCallNames({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'trigger_reflection', arguments: {} },
    })).toEqual(['trigger_reflection']);
    expect(extractMcpToolCallNames([
      { method: 'tools/list' },
      { method: 'tools/call', params: { name: 'sync_code_graph' } },
      { method: 'tools/call', params: { name: 'search_memories' } },
    ])).toEqual(['sync_code_graph', 'search_memories']);
    expect(extractMcpToolCallNames(undefined)).toEqual([]);
  });

  it('keys by hashed presented key or caller identity', () => {
    const keyedReq = fakeRequest({ 'x-mcp-auth': 'secret-key-value' });
    const key1 = mcpRateLimitKey(keyedReq, { user_id: 'alice', trusted: false });
    const key2 = mcpRateLimitKey(fakeRequest({ 'x-mcp-auth': 'secret-key-value' }), { user_id: 'bob', trusted: false });
    expect(key1).toMatch(/^key:[0-9a-f]{16}$/);
    expect(key1).toBe(key2);
    expect(mcpRateLimitKey(fakeRequest(), { user_id: 'alice', trusted: false })).toBe('user:alice');
  });

  it('returns a 429 JSON-RPC error body when the expensive bucket is exceeded', () => {
    const limiter = new McpRateLimiter({
      generalMax: 100,
      generalWindowMs: 60_000,
      expensiveMax: 1,
      expensiveWindowMs: 60_000,
    });
    const body = {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'trigger_reflection', arguments: { period_type: 'daily' } },
    };
    const req = fakeRequest();
    const first = evaluateMcpRateLimit(body, req, UNTRUSTED, 1_000, limiter);
    expect(first.allowed).toBe(true);
    const second = evaluateMcpRateLimit(body, req, UNTRUSTED, 2_000, limiter);
    expect(second.allowed).toBe(false);
    expect(second.retryAfterSec).toBeGreaterThan(0);
    expect(second.body).toMatchObject({
      jsonrpc: '2.0',
      error: { code: -32029 },
      id: 42,
    });
    expect(second.body?.error.message).toContain('expensive');
    // A different caller key is not blocked by caller A's bucket.
    const otherCaller = evaluateMcpRateLimit(
      body,
      fakeRequest({ 'x-mcp-auth': 'other-key' }),
      { user_id: 'agent-b', trusted: false },
      2_000,
      limiter,
    );
    expect(otherCaller.allowed).toBe(true);
  });

  it('wires the limiter into the HTTP handler with 429 JSON-RPC responses and cleanup', () => {
    expect(mcpServerSource).toContain('evaluateMcpRateLimit(body, req, requestCaller)');
    expect(mcpServerSource).toContain('res.writeHead(429');
    expect(mcpServerSource).toContain("'Retry-After': String(limited.retryAfterSec ?? 1)");
    expect(mcpServerSource).toContain('mcpRateLimiter.prune(Date.now())');
  });
});

describe('MCP per-request identity isolation and session owner binding', () => {
  function captureCallToolHandler() {
    const handlers = new Map<unknown, (request: any) => Promise<any>>();
    const fakeServer = {
      setRequestHandler: (schema: unknown, handler: (request: any) => Promise<any>) => {
        handlers.set(schema, handler);
      },
    };
    registerHandlers(fakeServer as any);
    return handlers.get(CallToolRequestSchema)!;
  }

  it('isolates concurrent tool invocations by each request AsyncLocalStorage caller', async () => {
    const callTool = captureCallToolHandler();
    const callAs = (userId: string) =>
      runWithCaller({ user_id: userId, trusted: false }, () =>
        callTool({ params: { name: 'get_affect_state', arguments: { format: 'compact' } } }),
      );

    const users = ['alice', 'bob', 'carol', 'alice', 'bob', 'carol'];
    const results = await Promise.all(users.map((u) => callAs(u)));
    results.forEach((result, index) => {
      expect(result.isError).toBe(false);
      const parsed = JSON.parse(result.content[0].text);
      expect(parsed.identity).toBe(users[index]);
    });
  });

  it('drops the shared transport identity WeakMap and per-transport getter', () => {
    expect(mcpServerSource).not.toContain('transportCallerIdentities');
    expect(mcpServerSource).not.toContain('new WeakMap');
    expect(mcpServerSource).toContain('export function registerHandlers(server: Server)');
    expect(mcpServerSource).toContain('registerHandlers(createdServer);');
    expect(mcpServerSource).not.toContain('registerHandlers(createdServer,');
  });

  it('binds a session to its creator and rejects cross-caller reuse with 403', () => {
    const entry = { ownerUserId: 'alice' };
    expect(checkMcpSessionOwner(entry, { user_id: 'alice' })).toEqual({ ok: true });
    expect(checkMcpSessionOwner(entry, { user_id: 'bob' })).toEqual({
      ok: false,
      status: 403,
      error: 'Forbidden: MCP session belongs to a different caller',
    });
    // Legacy entries without an owner must fail closed.
    expect(checkMcpSessionOwner({ ownerUserId: '' }, { user_id: 'alice' }).ok).toBe(false);

    expect(mcpServerSource).toContain('const ownership = checkMcpSessionOwner(entry, requestCaller);');
    expect(mcpServerSource).toContain('res.writeHead(ownership.status');
    expect(mcpServerSource).toContain('ownerUserId: requestCaller.user_id');
    expect(mcpServerSource).toContain('ownerUserId: string;');
  });
});
