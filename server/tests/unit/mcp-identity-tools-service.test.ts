/**
 * Unit tests: Orchestration — MCP identity / mind-wander handlers (F2.21).
 *
 * Covers the two inline MCP handlers moved out of mcp-server.ts into
 * services/orchestration/mcp-identity-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases and re-exports the same
 *    handler names, locked/remaining handlers stay in mcp-server.ts, and the
 *    service never reaches back into mcp-server, routes, index or composition
 *    (and does not import the MCP SDK);
 *  - the exact `## Identity` markdown block (with rationale only when set,
 *    `—` placeholders when fields are missing) is unchanged;
 *  - the exact `## Mind Wander` markdown block (narrative, optional path
 *    joined with ` → `, optional stored episodic-event line) is unchanged;
 *  - caller pinning resolves untrusted callers through resolveUserId();
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  getAgentIdentity: vi.fn(async (_userId: string) => ({
    name: 'Katra',
    chosen_by: 'operator',
    established: '2026-08-19',
    rationale: undefined as string | undefined,
  })),
  generateMindWander: vi.fn(async (_userId: string) => ({
    path: [] as string[],
    narrative: '',
    stored_event_id: null as string | null,
  })),
}));

vi.mock('../../src/services/infrastructure/agent-identity.js', () => ({
  getAgentIdentity: (userId: string) => h.getAgentIdentity(userId),
}));

vi.mock('../../src/services/processing/self-model-service.js', () => ({
  SelfModelService: {
    get_instance: () => ({
      generateMindWander: (userId: string) => h.generateMindWander(userId),
    }),
  },
}));

import {
  handleGetMyIdentity,
  handleGetMindWander,
} from '../../src/services/orchestration/mcp-identity-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-identity-tools-service.ts'),
  'utf8',
);

const AGENT_A = { user_id: 'agent-a', trusted: false };
const TRUSTED = { user_id: 'loopback', trusted: true };

const HANDLER_NAMES = [
  'handleGetMyIdentity',
  'handleGetMindWander',
] as const;

const KEPT_IN_MCP_SERVER = [
  'handleGetMyPersonality',
  'readNewestLiveMode',
  'handleGetAgentBeliefs',
  'handleGetProceduralTemplates',
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.getAgentIdentity.mockImplementation(async () => ({
    name: 'Katra',
    chosen_by: 'operator',
    established: '2026-08-19',
    rationale: undefined,
  }));
  h.generateMindWander.mockImplementation(async () => ({
    path: [],
    narrative: 'The store is quiet.',
    stored_event_id: null,
  }));
});

describe('source assertions — orchestration service owns the identity / mind-wander handlers', () => {
  it('mcp-server.ts no longer defines either handler', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
    }
  });

  it('mcp-server.ts imports the service and re-exports every handler name', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-identity-tools-service.js'",
    );
    for (const name of HANDLER_NAMES) {
      expect(mcpServerSource).toContain(name);
    }
    const exportBlock = mcpServerSource.slice(
      mcpServerSource.indexOf("export {\n  handleGetMyIdentity"),
      mcpServerSource.indexOf('};', mcpServerSource.indexOf("export {\n  handleGetMyIdentity")) + 2,
    );
    expect(exportBlock).toContain('handleGetMyIdentity');
    expect(exportBlock).toContain('handleGetMindWander');
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    expect(mcpServerSource).toContain(
      "case 'get_my_identity': result = await handleGetMyIdentity(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_mind_wander': result = await handleGetMindWander(args); break;",
    );
  });

  it('kept handlers are still defined in mcp-server.ts', () => {
    for (const name of KEPT_IN_MCP_SERVER) {
      expect(
        mcpServerSource,
        `${name} should still be defined in mcp-server.ts`,
      ).toContain(`function ${name}`);
    }
  });

  it('the service exports both handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    expect(serviceSource).toContain('export async function handleGetMyIdentity(args: unknown): Promise<TextContent[]> {');
    expect(serviceSource).toContain('export async function handleGetMindWander(args: unknown): Promise<TextContent[]> {');
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('handleGetMyIdentity', () => {
  it('renders the identity block without a rationale line when none is set', async () => {
    const result = await handleGetMyIdentity({});
    expect(h.getAgentIdentity).toHaveBeenCalledWith(DEFAULT_USER_ID);
    expect(result).toEqual([{
      type: 'text',
      text: '## Identity\n\n'
        + '**name:** Katra\n'
        + `**user_id:** ${DEFAULT_USER_ID}\n`
        + '**established:** 2026-08-19\n'
        + '**chosen_by:** operator',
    }]);
  });

  it('includes the rationale line only when a rationale is present', async () => {
    h.getAgentIdentity.mockResolvedValue({
      name: 'Shoshin',
      chosen_by: 'agent',
      established: '2026-07-01',
      rationale: 'A beginner mind that never stops asking.',
    });
    const result = await handleGetMyIdentity({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Identity\n\n'
        + '**name:** Shoshin\n'
        + `**user_id:** ${DEFAULT_USER_ID}\n`
        + '**established:** 2026-07-01\n'
        + '**chosen_by:** agent\n'
        + '**rationale:** A beginner mind that never stops asking.',
    }]);
  });

  it('falls back to em-dash placeholders when established or chosen_by are missing', async () => {
    h.getAgentIdentity.mockResolvedValue({
      name: 'Katra',
      chosen_by: undefined as any,
      established: undefined as any,
    });
    const result = await handleGetMyIdentity({});
    expect(result[0].text).toContain('**established:** —');
    expect(result[0].text).toContain('**chosen_by:** —');
  });

  it('pins an untrusted caller to its own identity even when another user_id is supplied', async () => {
    await runWithCaller(AGENT_A, () => handleGetMyIdentity({ user_id: 'agent-b' }));
    expect(h.getAgentIdentity).toHaveBeenCalledWith('agent-a');
    const result = await runWithCaller(AGENT_A, () => handleGetMyIdentity({ user_id: 'agent-b' }));
    expect(result[0].text).toContain('**user_id:** agent-a');
  });

  it('lets a trusted caller select a user_id', async () => {
    await runWithCaller(TRUSTED, () => handleGetMyIdentity({ user_id: 'agent-b' }));
    expect(h.getAgentIdentity).toHaveBeenCalledWith('agent-b');
  });

  it('rejects malformed arguments', async () => {
    await expect(handleGetMyIdentity({ user_id: 123 })).rejects.toThrow();
    expect(h.getAgentIdentity).not.toHaveBeenCalled();
  });
});

describe('handleGetMindWander', () => {
  it('renders the narrative only when the path is empty and nothing was stored', async () => {
    const result = await handleGetMindWander({});
    expect(h.generateMindWander).toHaveBeenCalledWith(DEFAULT_USER_ID);
    expect(result).toEqual([{
      type: 'text',
      text: '## Mind Wander\n\n**Narrative:** The store is quiet.',
    }]);
  });

  it('adds the path line joined with arrows when the wander has a path', async () => {
    h.generateMindWander.mockResolvedValue({
      path: ['episodic', 'semantic', 'reflection'],
      narrative: 'One memory pulled the next.',
      stored_event_id: null,
    });
    const result = await handleGetMindWander({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Mind Wander\n\n'
        + '**Narrative:** One memory pulled the next.\n'
        + '\n'
        + '**Path:** episodic → semantic → reflection',
    }]);
  });

  it('adds the stored episodic-event line when an event id was returned', async () => {
    h.generateMindWander.mockResolvedValue({
      path: [],
      narrative: 'A stray thought settled.',
      stored_event_id: 'evt-42',
    });
    const result = await handleGetMindWander({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Mind Wander\n\n'
        + '**Narrative:** A stray thought settled.\n'
        + '\n'
        + '**Stored as episodic event:** `evt-42`',
    }]);
  });

  it('renders narrative, path and stored-event lines together in order', async () => {
    h.generateMindWander.mockResolvedValue({
      path: ['a', 'b'],
      narrative: 'Walking the graph.',
      stored_event_id: 'evt-7',
    });
    const result = await handleGetMindWander({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Mind Wander\n\n'
        + '**Narrative:** Walking the graph.\n'
        + '\n'
        + '**Path:** a → b\n'
        + '\n'
        + '**Stored as episodic event:** `evt-7`',
    }]);
  });

  it('pins an untrusted caller to its own identity even when another user_id is supplied', async () => {
    await runWithCaller(AGENT_A, () => handleGetMindWander({ user_id: 'agent-b' }));
    expect(h.generateMindWander).toHaveBeenCalledWith('agent-a');
  });

  it('lets a trusted caller select a user_id', async () => {
    await runWithCaller(TRUSTED, () => handleGetMindWander({ user_id: 'agent-b' }));
    expect(h.generateMindWander).toHaveBeenCalledWith('agent-b');
  });

  it('rejects malformed arguments', async () => {
    await expect(handleGetMindWander({ user_id: 123 })).rejects.toThrow();
    expect(h.generateMindWander).not.toHaveBeenCalled();
  });
});
