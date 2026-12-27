/**
 * Security regression tests — MCP tools batch:
 *  - temporal_search query escaping, empty-query rejection and scope preservation
 *  - code-graph root allowlist + realpath symlink containment
 *  - MCP resource/prompt handler explicit caller wrapping
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';

const state = vi.hoisted(() => ({
  connected: true,
  settingsDoc: {
    key: 'memory_scope',
    mode: 'hybrid',
    shared_id: 'team-x',
    hybrid_visible_user_ids: [] as string[],
  } as Record<string, unknown> | null,
  finds: [] as any[],
  limits: [] as number[],
  sortCalls: [] as any[],
  docs: [] as any[],
  firstError: null as Error | null,
  findCalls: 0,
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => ({
      findOne: async () => (name === 'system_settings' ? state.settingsDoc : null),
      find: (filter: any) => {
        state.findCalls += 1;
        const callNo = state.findCalls;
        state.finds.push(filter);
        const cursor: any = {
          sort: (s: any) => {
            state.sortCalls.push(s);
            return cursor;
          },
          limit: (n: number) => {
            state.limits.push(n);
            return cursor;
          },
          toArray: async () => {
            if (callNo === 1 && state.firstError) throw state.firstError;
            return state.docs;
          },
        };
        return cursor;
      },
    }),
  }),
  is_database_connected: () => state.connected,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

import { handleTemporalSearch } from '../../src/mcp-server.js';
import { invalidateScopeCache } from '../../src/services/memory/memory-scope-service.js';
import {
  ScanCodebaseInput,
  resolveAllowedCodeGraphRoot,
} from '../../src/services/code-graph/tool-schemas.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');

beforeEach(() => {
  state.connected = true;
  state.settingsDoc = {
    key: 'memory_scope',
    mode: 'hybrid',
    shared_id: 'team-x',
    hybrid_visible_user_ids: [],
  };
  state.finds = [];
  state.limits = [];
  state.sortCalls = [];
  state.docs = [];
  state.firstError = null;
  state.findCalls = 0;
  invalidateScopeCache();
});

describe('temporal_search hardening', () => {
  it('rejects a whitespace-only query without touching the database', async () => {
    const result = await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      handleTemporalSearch({ user_id: 'alice', query: '   ' }),
    );
    expect(result[0].text).toContain('cannot be empty');
    expect(state.finds).toHaveLength(0);
  });

  it('escapes regex metacharacters and preserves hybrid scope under $and', async () => {
    await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      handleTemporalSearch({ user_id: 'alice', query: 'bug.*fix (now)' }),
    );

    expect(state.finds).toHaveLength(2);
    const textFilter = state.finds[0];
    expect(textFilter).toHaveProperty('$and');
    expect(textFilter.$and[0]).toEqual({
      $or: [{ user_id: 'alice' }, { shared_id: 'team-x' }],
    });
    expect(textFilter.$and[1].$text).toEqual({ $search: 'bug.*fix (now)' });
    expect(textFilter).not.toHaveProperty('$or');

    const regexFilter = state.finds[1];
    expect(regexFilter).toHaveProperty('$and');
    expect(regexFilter.$and[0]).toEqual({
      $or: [{ user_id: 'alice' }, { shared_id: 'team-x' }],
    });
    const regex = regexFilter.$and[1].$or[0]['content.message'] as RegExp;
    expect(regex).toBeInstanceOf(RegExp);
    expect(regex.source).toBe('bug\\.\\*fix|\\(now\\)');
    expect(regex.flags).toBe('i');
    expect(regexFilter).not.toHaveProperty('$or');
  });

  it('falls back to regex only for missing text index and propagates other DB errors', async () => {
    state.firstError = new Error('text index required');
    await runWithCaller({ user_id: 'alice', trusted: false }, () =>
      handleTemporalSearch({ user_id: 'alice', query: 'needle' }),
    );
    expect(state.finds).toHaveLength(2);

    state.finds = [];
    state.findCalls = 0;
    state.firstError = new Error('connection reset by peer');
    await expect(
      runWithCaller({ user_id: 'alice', trusted: false }, () =>
        handleTemporalSearch({ user_id: 'alice', query: 'needle' }),
      ),
    ).rejects.toThrow('connection reset by peer');
  });
});

describe('code-graph root allowlist', () => {
  let allowedRoot: string;
  let outsideRoot: string;
  let previousAllowed: string | undefined;

  afterAll(async () => {
    if (previousAllowed === undefined) delete process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS;
    else process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS = previousAllowed;
    if (allowedRoot) await rm(allowedRoot, { recursive: true, force: true });
    if (outsideRoot) await rm(outsideRoot, { recursive: true, force: true });
  });

  it('rejects roots outside the allowed root and traversal at schema parse', () => {
    previousAllowed = process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS;
    process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS = '/repos';
    expect(() => ScanCodebaseInput.parse({ root: '/etc' })).toThrow();
    expect(() => ScanCodebaseInput.parse({ root: '/repos/../etc' })).toThrow();
    expect(() => ScanCodebaseInput.parse({ root: '../etc' })).toThrow();
    expect(ScanCodebaseInput.parse({ root: '/repos/project' }).root).toBe('/repos/project');
  });

  it('resolves within the allowed root and rejects symlink escapes via realpath', async () => {
    allowedRoot = await mkdtemp(join(tmpdir(), 'katra-allowed-'));
    outsideRoot = await mkdtemp(join(tmpdir(), 'katra-outside-'));
    const sub = join(allowedRoot, 'project');
    await mkdir(sub);
    const escapeLink = join(allowedRoot, 'escape');
    await symlink(outsideRoot, escapeLink);

    process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS = allowedRoot;
    await expect(resolveAllowedCodeGraphRoot(sub)).resolves.toBe(sub);
    await expect(resolveAllowedCodeGraphRoot(escapeLink)).rejects.toThrow();
    await expect(resolveAllowedCodeGraphRoot('/etc')).rejects.toThrow();
  });
});

describe('MCP resource/prompt handler caller identity', () => {
  it('wraps every handler in runWithCaller with the explicitly resolved identity', () => {
    expect(mcpServerSource).toContain('const resolveHandlerCaller = (): CallerIdentity =>');
    const wraps = mcpServerSource.match(/runWithCaller\(resolveHandlerCaller\(\)/g) ?? [];
    expect(wraps.length).toBeGreaterThanOrEqual(2);
    expect(mcpServerSource).toContain('const caller = resolveHandlerCaller();');
    expect(mcpServerSource).toContain('return runWithCaller(caller, async () => {');
    expect(mcpServerSource).toContain('const userId = resolveUserId(requestedUserId);');
  });
});
