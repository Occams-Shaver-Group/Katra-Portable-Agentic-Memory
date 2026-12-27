/**
 * Unit tests: Orchestration — MCP diagnostics & config handlers (F2.18).
 *
 * Covers the seven inline system / diagnostics MCP handlers moved out of
 * mcp-server.ts into services/orchestration/mcp-diagnostics-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases, the tool registrations and
 *    re-exports the same handler and schema names, and the service never
 *    reaches back into mcp-server, routes, index or composition (and does not
 *    import the MCP SDK);
 *  - handleListAssets / handleSearchByFeeling / memorySnippet stay in
 *    mcp-server.ts (handleExploreGraph / handleWorkingMemory moved to
 *    mcp-history-graph-tools-service.ts in F2.20);
 *  - output text is byte-for-byte unchanged: disconnected guards, markdown
 *    tables, emoji markers, heartbeat status normalisation, memory scope
 *    messages, provider defaults and error paths;
 *  - the admin gates reject until isKatraAuthConfigured() is true;
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  connected: false,
  unprocessed: 0,
  lastProcessed: [] as any[],
  recentRuns: [] as any[],
  heartbeatConfig: {} as Record<string, any>,
  countDocumentsArgs: [] as any[],
  getDatabaseCalls: 0,
  updateOneCalls: [] as any[][],
  updateOneError: null as Error | null,
  redisHealthy: true,
  embedding: { modelName: 'test-embed', isReady: true },
  llmStatus: {
    provider: 'none',
    model: '',
    available: false,
    providers: [] as string[],
  },
  integrityReport: {
    episodic_events: { total: 0, orphaned: 0 },
    semantic_facts: { total: 0, stale: 0, missing_embeddings: 0 },
    healthy: true,
  },
  dbConfig: null as any,
  saveLLMConfig: vi.fn(async (_config: any) => {}),
  applyConfig: vi.fn((_config: any) => true),
  scope: {
    mode: 'personal',
    shared_id: null as string | null,
    hybrid_visible_user_ids: [] as string[],
  },
  scopeCalls: 0,
  invalidateScopeCache: vi.fn(),
  katraAuthConfigured: false,
  caller: { user_id: 'admin', trusted: true, resolved: true } as {
    user_id: string;
    trusted: boolean;
    resolved?: boolean;
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  is_database_connected: () => h.connected,
  get_database: () => {
    h.getDatabaseCalls += 1;
    return {
      collection: (name: string) => {
        if (name === 'episodic_events') {
          return {
            countDocuments: async (filter: any) => {
              h.countDocumentsArgs.push(filter);
              return h.unprocessed;
            },
            find: (_filter: any) => {
              const cursor = {
                sort: () => cursor,
                limit: () => cursor,
                toArray: async () => h.lastProcessed,
              };
              return cursor;
            },
          };
        }
        if (name === 'heartbeat_runs') {
          return {
            find: () => {
              const cursor = {
                sort: () => cursor,
                limit: () => cursor,
                toArray: async () => h.recentRuns,
              };
              return cursor;
            },
          };
        }
        if (name === 'heartbeat_config') {
          return { findOne: async () => h.heartbeatConfig };
        }
        if (name === 'system_settings') {
          return {
            updateOne: async (...args: any[]) => {
              h.updateOneCalls.push(args);
              if (h.updateOneError) throw h.updateOneError;
              return { acknowledged: true };
            },
          };
        }
        throw new Error(`unexpected collection ${name}`);
      },
    };
  },
}));

vi.mock('../../src/database/redis-connection.js', () => ({
  is_redis_healthy: async () => h.redisHealthy,
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    getServiceStatus: () => h.llmStatus,
    apply_config: (config: any) => h.applyConfig(config),
  },
  get_llm_config_from_db: async () => h.dbConfig,
  save_llm_config_to_db: (config: any) => h.saveLLMConfig(config),
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    get modelName() {
      return h.embedding.modelName;
    },
    get isReady() {
      return h.embedding.isReady;
    },
  },
}));

vi.mock('../../src/services/infrastructure/memory-integrity.js', () => ({
  MemoryIntegrityService: {
    get_instance: () => ({
      getIntegrityReport: async () => h.integrityReport,
    }),
  },
}));

vi.mock('../../src/services/memory/memory-scope-service.js', () => ({
  getMemoryScope: async () => {
    h.scopeCalls += 1;
    return h.scope;
  },
  invalidateScopeCache: () => h.invalidateScopeCache(),
}));

vi.mock('../../src/utils/api-key-manager.js', () => ({
  isKatraAuthConfigured: () => h.katraAuthConfigured,
}));

vi.mock('../../src/kernel/auth/caller-identity.js', () => ({
  getCaller: () => h.caller,
}));

import {
  handleGetBackgroundStatus,
  handleGetHealth,
  handleGetHeartbeatStatus,
  handleGetMemoryScope,
  handleSetMemoryScope,
  handleGetLLMConfig,
  handleConfigureLLM,
  SetMemoryScopeInput,
  ConfigureLLMInput,
} from '../../src/services/orchestration/mcp-diagnostics-tools-service.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-diagnostics-tools-service.ts'),
  'utf8',
);

const HANDLER_NAMES = [
  'handleGetBackgroundStatus',
  'handleGetHealth',
  'handleGetHeartbeatStatus',
  'handleGetMemoryScope',
  'handleSetMemoryScope',
  'handleGetLLMConfig',
  'handleConfigureLLM',
] as const;

const SCHEMA_NAMES = ['SetMemoryScopeInput', 'ConfigureLLMInput'] as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.connected = false;
  h.unprocessed = 0;
  h.lastProcessed = [];
  h.recentRuns = [];
  h.heartbeatConfig = {};
  h.countDocumentsArgs = [];
  h.getDatabaseCalls = 0;
  h.updateOneCalls = [];
  h.updateOneError = null;
  h.redisHealthy = true;
  h.embedding = { modelName: 'test-embed', isReady: true };
  h.llmStatus = { provider: 'none', model: '', available: false, providers: [] };
  h.integrityReport = {
    episodic_events: { total: 0, orphaned: 0 },
    semantic_facts: { total: 0, stale: 0, missing_embeddings: 0 },
    healthy: true,
  };
  h.dbConfig = null;
  h.saveLLMConfig.mockResolvedValue(undefined);
  h.applyConfig.mockReturnValue(true);
  h.scope = { mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] };
  h.scopeCalls = 0;
  h.katraAuthConfigured = false;
  h.caller = { user_id: 'admin', trusted: true, resolved: true };
});

describe('source assertions — orchestration service owns the diagnostics/config handlers', () => {
  it('mcp-server.ts no longer defines any of the seven handlers', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
      expect(mcpServerSource).not.toMatch(new RegExp(`\\basync function ${name}\\b`));
    }
  });

  it('mcp-server.ts imports and re-exports the handlers and both schemas from the service', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-diagnostics-tools-service.js'",
    );
    expect(mcpServerSource).toMatch(
      /export \{\s*handleGetBackgroundStatus,\s*handleGetHealth,\s*handleGetHeartbeatStatus,\s*handleGetMemoryScope,\s*handleSetMemoryScope,\s*handleGetLLMConfig,\s*handleConfigureLLM,\s*SetMemoryScopeInput,\s*ConfigureLLMInput,\s*\};/,
    );
    for (const name of [...HANDLER_NAMES, ...SCHEMA_NAMES]) {
      expect(mcpServerSource).toContain(name);
    }
  });

  it('the tool registrations still build JSON schemas from the moved zod schemas', () => {
    expect(mcpServerSource).toContain('zodToJsonSchema(SetMemoryScopeInput)');
    expect(mcpServerSource).toContain('zodToJsonSchema(ConfigureLLMInput)');
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    expect(mcpServerSource).toContain(
      "case 'get_background_status': result = await handleGetBackgroundStatus(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_health': result = await handleGetHealth(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_heartbeat_status': result = await handleGetHeartbeatStatus(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_memory_scope': result = await handleGetMemoryScope(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'set_memory_scope': result = await handleSetMemoryScope(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_llm_config': result = await handleGetLLMConfig(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'configure_llm': result = await handleConfigureLLM(args); break;",
    );
  });

  it('leaves the other inline handlers in mcp-server.ts', () => {
    expect(mcpServerSource).toMatch(/^async function handleListAssets\(/m);
    expect(mcpServerSource).toMatch(/^export async function handleSearchByFeeling\(/m);
    expect(mcpServerSource).toMatch(/^async function memorySnippet\(/m);
  });

  it('the service exports all seven handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    const expected = [
      'export async function handleGetBackgroundStatus(_args: unknown): Promise<TextContent[]> {',
      'export async function handleGetHealth(): Promise<TextContent[]> {',
      'export async function handleGetHeartbeatStatus(_args: unknown): Promise<TextContent[]> {',
      'export async function handleGetMemoryScope(): Promise<TextContent[]> {',
      'export async function handleSetMemoryScope(args: unknown): Promise<TextContent[]> {',
      'export async function handleGetLLMConfig(): Promise<TextContent[]> {',
      'export async function handleConfigureLLM(args: unknown): Promise<TextContent[]> {',
    ];
    for (const signature of expected) {
      expect(serviceSource, `${signature} should be exported from the service`).toContain(signature);
    }
  });

  it('the service exports the two zod schemas verbatim', () => {
    expect(serviceSource).toContain('export const SetMemoryScopeInput = z.object({');
    expect(serviceSource).toContain("mode: z.enum(['personal', 'shared', 'hybrid']).describe('Memory scope mode')");
    expect(serviceSource).toContain("shared_id: z.string().optional().describe('Shared ID for communal memory (required for shared/hybrid modes)')");
    expect(serviceSource).toContain("hybrid_visible_user_ids: z.array(z.string()).optional().describe('User IDs visible in hybrid mode (in addition to caller)')");
    expect(serviceSource).toContain('export const ConfigureLLMInput = z.object({');
    expect(serviceSource).toContain("provider: z.enum(['deepseek', 'openai', 'moonshot', 'ollama', 'custom']).describe('LLM provider name')");
    expect(serviceSource).toContain("api_key: z.string().describe('API key for the provider (not required for ollama)')");
    expect(serviceSource).toContain("base_url: z.string().optional().describe('Base URL for the provider API (defaults applied per provider)')");
    expect(serviceSource).toContain("model: z.string().optional().describe('Model name (defaults applied per provider)')");
    expect(SetMemoryScopeInput.parse({ mode: 'personal' })).toEqual({ mode: 'personal' });
    expect(ConfigureLLMInput.parse({ provider: 'ollama', api_key: '' })).toEqual({
      provider: 'ollama',
      api_key: '',
    });
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('handleGetBackgroundStatus', () => {
  it('returns the disconnected guard without touching the database', async () => {
    h.connected = false;
    const result = await handleGetBackgroundStatus({});
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB disconnected.' }]);
    expect(h.getDatabaseCalls).toBe(0);
    expect(h.countDocumentsArgs).toEqual([]);
  });

  it('renders the background processor table and the manageable-backlog line', async () => {
    h.connected = true;
    h.unprocessed = 42;
    h.lastProcessed = [{ metadata: { processed_at: new Date('2026-12-24T10:00:00.000Z') } }];
    h.embedding = { modelName: 'test-embed', isReady: true };

    const result = await handleGetBackgroundStatus({});
    expect(h.countDocumentsArgs).toEqual([{ 'metadata.processed': { $ne: true } }]);
    expect(result).toEqual([{
      type: 'text',
      text: '## Background Processor\n'
        + '| Metric | Value |\n'
        + '|--------|-------|\n'
        + '| Interval | 30s |\n'
        + '| Unprocessed | 42 |\n'
        + '| Last Processed | 2026-12-24T10:00:00.000Z |\n'
        + '| Embedding Model | test-embed |\n'
        + '| Model Ready | ✅ |\n'
        + '\n'
        + '✅ Backlog manageable.',
    }]);
  });

  it('renders N/A when nothing was processed and the backlog warning over 100 events', async () => {
    h.connected = true;
    h.unprocessed = 150;
    h.lastProcessed = [];
    h.embedding = { modelName: 'test-embed', isReady: false };

    const result = await handleGetBackgroundStatus({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Background Processor\n'
        + '| Metric | Value |\n'
        + '|--------|-------|\n'
        + '| Interval | 30s |\n'
        + '| Unprocessed | 150 |\n'
        + '| Last Processed | N/A |\n'
        + '| Embedding Model | test-embed |\n'
        + '| Model Ready | ❌ |\n'
        + '\n'
        + '⚠️ Backlog: 150 events (~3 cycles)',
    }]);
  });
});

describe('handleGetHealth', () => {
  it('renders 🟢 / ✅ markers for a healthy stack and the integrity rows', async () => {
    h.connected = true;
    h.redisHealthy = true;
    h.llmStatus = {
      provider: 'deepseek',
      model: 'deepseek-flash',
      available: true,
      providers: ['deepseek'],
    };
    h.embedding = { modelName: 'test-embed', isReady: true };
    h.integrityReport = {
      episodic_events: { total: 120, orphaned: 3 },
      semantic_facts: { total: 80, stale: 5, missing_embeddings: 2 },
      healthy: true,
    };

    const result = await handleGetHealth();
    expect(result).toEqual([{
      type: 'text',
      text: '## Health\n'
        + '| Service | Status |\n'
        + '|---------|--------|\n'
        + '| MongoDB | 🟢 |\n'
        + '| Redis | 🟢 |\n'
        + '| LLM | 🟢 deepseek |\n'
        + '| Embeddings | 🟢 |\n'
        + '\n'
        + '**Version:** 3.0.0\n'
        + '\n'
        + '## Memory Integrity\n'
        + '| Metric | Value |\n'
        + '|--------|-------|\n'
        + '| Episodic Events (total/orphaned) | 120/3 |\n'
        + '| Semantic Facts (total/stale/missing emb) | 80/5/2 |\n'
        + '| Healthy | ✅ |',
    }]);
  });

  it('renders 🔴 / ❌ markers when services are down', async () => {
    h.connected = false;
    h.redisHealthy = false;
    h.llmStatus = {
      provider: 'deepseek',
      model: 'deepseek-flash',
      available: false,
      providers: ['deepseek'],
    };
    h.embedding = { modelName: 'test-embed', isReady: false };
    h.integrityReport = {
      episodic_events: { total: 0, orphaned: 0 },
      semantic_facts: { total: 0, stale: 0, missing_embeddings: 0 },
      healthy: false,
    };

    const result = await handleGetHealth();
    expect(result).toEqual([{
      type: 'text',
      text: '## Health\n'
        + '| Service | Status |\n'
        + '|---------|--------|\n'
        + '| MongoDB | 🔴 |\n'
        + '| Redis | 🔴 |\n'
        + '| LLM | 🔴 |\n'
        + '| Embeddings | 🔴 |\n'
        + '\n'
        + '**Version:** 3.0.0\n'
        + '\n'
        + '## Memory Integrity\n'
        + '| Metric | Value |\n'
        + '|--------|-------|\n'
        + '| Episodic Events (total/orphaned) | 0/0 |\n'
        + '| Semantic Facts (total/stale/missing emb) | 0/0/0 |\n'
        + '| Healthy | ❌ |',
    }]);
  });
});

describe('handleGetHeartbeatStatus', () => {
  it('returns the disconnected guard without touching the database', async () => {
    h.connected = false;
    const result = await handleGetHeartbeatStatus({});
    expect(result).toEqual([{ type: 'text', text: '⚠️ MongoDB disconnected.' }]);
    expect(h.getDatabaseCalls).toBe(0);
  });

  it('renders config, recent runs and normalises the heartbeat status vocabulary', async () => {
    h.connected = true;
    h.heartbeatConfig = { interval_minutes: 30, enabled: true, tasks: ['digest', 'reflect'] };
    h.recentRuns = [
      { status: 'ok', started_at: new Date('2026-12-24T10:00:00.000Z'), tasks_due: ['digest'] },
      { status: 'HEARTBEAT_OK', started_at: new Date('2026-12-24T09:00:00.000Z'), tasks_due: [] },
      { status: 'completed', started_at: new Date('2026-12-24T08:00:00.000Z'), tasks_due: ['reflect'] },
      { status: 'action_needed', started_at: new Date('2026-12-24T07:00:00.000Z'), tasks_due: ['digest', 'reflect'] },
      { status: 'alert', started_at: new Date('2026-12-24T06:00:00.000Z'), tasks_due: ['digest'] },
      { status: 'weird', started_at: null, tasks_due: [] },
    ];

    const result = await handleGetHeartbeatStatus({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Heartbeat Status\n'
        + '**Interval:** 30 min\n'
        + '**Enabled:** 🟢 yes\n'
        + '**Tasks:** digest, reflect\n'
        + '\n'
        + '### Recent Runs (6)\n'
        + '- ✅ [2026-12-24T10:00:00.000Z] ok — digest\n'
        + '- ✅ [2026-12-24T09:00:00.000Z] HEARTBEAT_OK — no tasks\n'
        + '- ✅ [2026-12-24T08:00:00.000Z] completed — reflect\n'
        + '- ⚠️ [2026-12-24T07:00:00.000Z] action_needed — digest, reflect\n'
        + '- ⚠️ [2026-12-24T06:00:00.000Z] alert — digest\n'
        + '- ❌ [?] weird — no tasks',
    }]);
  });

  it('falls back to defaults when config is empty and reports no runs', async () => {
    h.connected = true;
    h.heartbeatConfig = {};
    h.recentRuns = [];

    const result = await handleGetHeartbeatStatus({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Heartbeat Status\n'
        + '**Interval:** 25 min\n'
        + '**Enabled:** 🟢 yes\n'
        + '**Tasks:** (none)\n'
        + '\n'
        + '### Recent Runs (0)\n'
        + '*No runs recorded.*',
    }]);
  });

  it('renders 🔴 no when the heartbeat is disabled', async () => {
    h.connected = true;
    h.heartbeatConfig = { enabled: false };
    h.recentRuns = [];

    const result = await handleGetHeartbeatStatus({});
    expect(result[0].text).toContain('**Enabled:** 🔴 no');
  });
});

describe('handleGetMemoryScope', () => {
  it('renders mode, shared id, visible ids and the mode descriptions', async () => {
    h.scope = { mode: 'hybrid', shared_id: 'team-x', hybrid_visible_user_ids: ['agent-a', 'agent-b'] };
    const result = await handleGetMemoryScope();
    expect(result).toEqual([{
      type: 'text',
      text: '## Memory Scope Settings\n'
        + '\n'
        + '**Mode:** hybrid\n'
        + '**Shared ID:** team-x\n'
        + '**Hybrid Visible User IDs:** agent-a, agent-b\n'
        + '\n'
        + '### Mode Descriptions\n'
        + '- **personal**: Memories isolated by user_id (default, backward-compatible)\n'
        + '- **shared**: Communal memory via shared_id — all machines with same shared_id see everything\n'
        + '- **hybrid**: Personal (user_id) + shared (shared_id) + other users (hybrid_visible_user_ids)',
    }]);
  });

  it('renders placeholders when shared id and visible ids are unset', async () => {
    h.scope = { mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] };
    const result = await handleGetMemoryScope();
    expect(result[0].text).toContain('**Mode:** personal');
    expect(result[0].text).toContain('**Shared ID:** (not set)');
    expect(result[0].text).toContain('**Hybrid Visible User IDs:** (none)');
  });
});

describe('handleSetMemoryScope', () => {
  it('rejects with the admin gate when KATRA_API_KEY is not configured', async () => {
    h.katraAuthConfigured = false;
    const result = await handleSetMemoryScope({ mode: 'shared', shared_id: 'team-x' });
    expect(result).toEqual([{
      type: 'text',
      text: '⛔ set_memory_scope requires KATRA_API_KEY to be configured. This is an admin-level operation.',
    }]);
    expect(h.updateOneCalls).toEqual([]);
    expect(h.invalidateScopeCache).not.toHaveBeenCalled();
  });

  it('rejects an untrusted caller even when KATRA_API_KEY is configured', async () => {
    h.katraAuthConfigured = true;
    h.caller = { user_id: 'agent-x', trusted: false, resolved: true };
    const result = await handleSetMemoryScope({ mode: 'shared', shared_id: 'team-x' });
    expect(result[0].text).toContain('requires a trusted caller');
    expect(h.updateOneCalls).toEqual([]);
    expect(h.invalidateScopeCache).not.toHaveBeenCalled();
  });

  it('rejects the unresolved safe-default caller even when KATRA_API_KEY is configured', async () => {
    h.katraAuthConfigured = true;
    h.caller = { user_id: 'katra', trusted: false, resolved: false };
    const result = await handleSetMemoryScope({ mode: 'personal' });
    expect(result[0].text).toContain('requires a trusted caller');
    expect(h.updateOneCalls).toEqual([]);
  });

  it('requires a shared_id for shared/hybrid mode when the current scope has none', async () => {
    h.katraAuthConfigured = true;
    h.scope = { mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] };
    const result = await handleSetMemoryScope({ mode: 'shared' });
    expect(result).toEqual([{
      type: 'text',
      text: '⚠️ shared_id is required when mode is "shared" or "hybrid".',
    }]);
    expect(h.updateOneCalls).toEqual([]);
    expect(h.invalidateScopeCache).not.toHaveBeenCalled();
  });

  it('upserts the memory_scope document into system_settings and invalidates the cache', async () => {
    h.katraAuthConfigured = true;
    h.scope = { mode: 'shared', shared_id: 'team-x', hybrid_visible_user_ids: [] };

    const result = await handleSetMemoryScope({ mode: 'shared', shared_id: 'team-x' });
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Memory scope updated.\n'
        + '\n'
        + '**Mode:** shared\n'
        + '**Shared ID:** team-x\n'
        + '**Hybrid Visible User IDs:** (none)',
    }]);
    expect(h.updateOneCalls).toHaveLength(1);
    const [filter, update, options] = h.updateOneCalls[0];
    expect(filter).toEqual({ key: 'memory_scope' });
    expect(update).toEqual({
      $set: {
        key: 'memory_scope',
        mode: 'shared',
        shared_id: 'team-x',
        updated_at: expect.any(Date),
      },
    });
    expect(options).toEqual({ upsert: true });
    expect(h.invalidateScopeCache).toHaveBeenCalledTimes(1);
  });

  it('accepts hybrid mode without a new shared_id when the current scope already has one', async () => {
    h.katraAuthConfigured = true;
    h.scope = { mode: 'hybrid', shared_id: 'existing', hybrid_visible_user_ids: [] };

    const result = await handleSetMemoryScope({
      mode: 'hybrid',
      hybrid_visible_user_ids: ['agent-a', 'agent-b'],
    });
    expect(result[0].text).toContain('✅ Memory scope updated.');
    expect(h.updateOneCalls).toHaveLength(1);
    const [, update] = h.updateOneCalls[0];
    expect(update.$set).toMatchObject({
      key: 'memory_scope',
      mode: 'hybrid',
      hybrid_visible_user_ids: ['agent-a', 'agent-b'],
    });
    expect(update.$set).not.toHaveProperty('shared_id');
    expect(h.invalidateScopeCache).toHaveBeenCalledTimes(1);
  });

  it('reports the failure message when the database write throws', async () => {
    h.katraAuthConfigured = true;
    h.updateOneError = new Error('boom');
    const result = await handleSetMemoryScope({ mode: 'personal' });
    expect(result).toEqual([{ type: 'text', text: '⚠️ Failed to set memory scope: boom' }]);
    expect(h.invalidateScopeCache).not.toHaveBeenCalled();
  });

  it('rejects an invalid mode via zod', async () => {
    h.katraAuthConfigured = true;
    await expect(handleSetMemoryScope({ mode: 'invalid' })).rejects.toThrow();
    expect(h.updateOneCalls).toEqual([]);
  });
});

describe('handleGetLLMConfig', () => {
  it('renders the configuration table from the database source with base URL', async () => {
    h.llmStatus = {
      provider: 'deepseek',
      model: 'deepseek-flash',
      available: true,
      providers: ['deepseek', 'openai', 'ollama'],
    };
    h.dbConfig = {
      provider: 'deepseek',
      api_key: 'sk-x',
      base_url: 'https://api.deepseek.com/v1',
      model: 'deepseek-flash',
    };

    const result = await handleGetLLMConfig();
    expect(result).toEqual([{
      type: 'text',
      text: '## LLM Configuration\n'
        + '\n'
        + '| Field | Value |\n'
        + '|-------|-------|\n'
        + '| Provider | deepseek |\n'
        + '| Model | deepseek-flash |\n'
        + '| Available | ✅ Yes |\n'
        + '| Source | database |\n'
        + '| Base URL | https://api.deepseek.com/v1 |\n'
        + '\n'
        + '**Providers:** deepseek, openai, ollama',
    }]);
  });

  it('reports env-var sourcing when no DB config exists', async () => {
    h.llmStatus = {
      provider: 'openai',
      model: 'gpt-4o',
      available: true,
      providers: ['openai'],
    };
    h.dbConfig = null;

    const result = await handleGetLLMConfig();
    expect(result[0].text).toContain('| Source | env vars |');
    expect(result[0].text).not.toContain('| Base URL |');
    expect(result[0].text).not.toContain('No LLM configured');
  });

  it('renders the not-configured table and setup hint when no provider is set', async () => {
    h.llmStatus = { provider: 'none', model: '', available: false, providers: [] };
    h.dbConfig = null;

    const result = await handleGetLLMConfig();
    expect(result).toEqual([{
      type: 'text',
      text: '## LLM Configuration\n'
        + '\n'
        + '| Field | Value |\n'
        + '|-------|-------|\n'
        + '| Provider | none |\n'
        + '| Model |  |\n'
        + '| Available | ❌ No |\n'
        + '| Source | not configured |\n'
        + '\n'
        + '**Providers:** none\n'
        + '\n'
        + '⚠️ No LLM configured. Semantic extraction, auto-journaling, and summaries are disabled.\n'
        + '\n'
        + 'Configure via the `configure_llm` MCP tool or the dashboard at http://localhost:9012/dashboard/',
    }]);
  });
});

describe('handleConfigureLLM', () => {
  it('rejects with the admin gate before parsing when KATRA_API_KEY is not configured', async () => {
    h.katraAuthConfigured = false;
    const result = await handleConfigureLLM({});
    expect(result).toEqual([{
      type: 'text',
      text: '⛔ configure_llm requires KATRA_API_KEY to be configured. This is an admin-level operation.',
    }]);
    expect(h.saveLLMConfig).not.toHaveBeenCalled();
    expect(h.applyConfig).not.toHaveBeenCalled();
  });

  it('rejects an untrusted caller even when KATRA_API_KEY is configured', async () => {
    h.katraAuthConfigured = true;
    h.caller = { user_id: 'agent-x', trusted: false, resolved: true };
    const result = await handleConfigureLLM({ provider: 'openai', api_key: 'sk-x' });
    expect(result[0].text).toContain('requires a trusted caller');
    expect(h.saveLLMConfig).not.toHaveBeenCalled();
    expect(h.applyConfig).not.toHaveBeenCalled();
  });

  it('requires an api_key for non-ollama providers', async () => {
    h.katraAuthConfigured = true;
    const result = await handleConfigureLLM({ provider: 'openai', api_key: '' });
    expect(result).toEqual([{ type: 'text', text: '❌ api_key is required for this provider.' }]);
    expect(h.saveLLMConfig).not.toHaveBeenCalled();
  });

  it('applies provider defaults, saves the config and reports success', async () => {
    h.katraAuthConfigured = true;
    const result = await handleConfigureLLM({ provider: 'openai', api_key: 'sk-test' });
    expect(result).toEqual([{
      type: 'text',
      text: '✅ LLM configured: openai (gpt-4o) at https://api.openai.com/v1\n'
        + '\n'
        + 'Validation is running in the background. Call get_health or get_llm_config to check status.',
    }]);
    const expectedConfig = {
      provider: 'openai',
      api_key: 'sk-test',
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o',
    };
    expect(h.saveLLMConfig).toHaveBeenCalledWith(expectedConfig);
    expect(h.applyConfig).toHaveBeenCalledWith(expectedConfig);
  });

  it('allows ollama without an api_key and applies its defaults', async () => {
    h.katraAuthConfigured = true;
    const result = await handleConfigureLLM({ provider: 'ollama', api_key: '' });
    expect(result[0].text).toContain(
      '✅ LLM configured: ollama (llama3.2) at http://host.docker.internal:11434/v1',
    );
    expect(h.saveLLMConfig).toHaveBeenCalledWith({
      provider: 'ollama',
      api_key: '',
      base_url: 'http://host.docker.internal:11434/v1',
      model: 'llama3.2',
    });
  });

  it('honours explicit base_url and model overrides', async () => {
    h.katraAuthConfigured = true;
    const result = await handleConfigureLLM({
      provider: 'custom',
      api_key: 'sk-custom',
      base_url: 'https://custom.example/v1',
      model: 'my-model',
    });
    expect(result[0].text).toContain(
      '✅ LLM configured: custom (my-model) at https://custom.example/v1',
    );
    expect(h.saveLLMConfig).toHaveBeenCalledWith({
      provider: 'custom',
      api_key: 'sk-custom',
      base_url: 'https://custom.example/v1',
      model: 'my-model',
    });
  });

  it('rejects when base_url or model cannot be determined', async () => {
    h.katraAuthConfigured = true;
    const result = await handleConfigureLLM({ provider: 'custom', api_key: 'sk-custom' });
    expect(result).toEqual([{
      type: 'text',
      text: '❌ Could not determine base_url or model for provider "custom". Please provide base_url and model explicitly.',
    }]);
    expect(h.saveLLMConfig).not.toHaveBeenCalled();
  });

  it('reports failure when the live service refuses the config', async () => {
    h.katraAuthConfigured = true;
    h.applyConfig.mockReturnValue(false);
    const result = await handleConfigureLLM({ provider: 'deepseek', api_key: 'sk-test' });
    expect(result).toEqual([{
      type: 'text',
      text: '❌ Failed to apply LLM config. Check server logs.',
    }]);
    expect(h.saveLLMConfig).toHaveBeenCalledTimes(1);
  });

  it('rejects malformed input via zod before saving', async () => {
    h.katraAuthConfigured = true;
    await expect(handleConfigureLLM({ provider: 'openai' })).rejects.toThrow();
    await expect(handleConfigureLLM({ provider: 'anthropic', api_key: 'sk' })).rejects.toThrow();
    expect(h.saveLLMConfig).not.toHaveBeenCalled();
  });
});
