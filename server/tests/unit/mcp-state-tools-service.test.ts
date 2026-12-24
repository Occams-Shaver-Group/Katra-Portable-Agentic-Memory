/**
 * Unit tests: Orchestration — MCP state / motivation / self-model report
 * handlers (F2.13).
 *
 * Covers the eight inline "state report" MCP handlers moved out of
 * mcp-server.ts into services/orchestration/mcp-state-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases and re-exports the same
 *    handler names, and the service never reaches back into mcp-server,
 *    routes, index or composition (and does not import the MCP SDK);
 *  - empty-state strings and the exact markdown output (decimal formats,
 *    distribution counts, table rows, footer) are unchanged;
 *  - the caller-pinned handlers resolve the caller through resolveUserId()
 *    before reading identity-scoped state;
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  getDecayStats: vi.fn(async (_userId: string) => [] as any[]),
  getQuarantinedMemories: vi.fn(async (_userId: string) => [] as any[]),
  getAttentionReport: vi.fn(() => ({
    meta_state: 'idle',
    threshold: 0.5,
    weights: {} as Record<string, number>,
    goal_count: 0,
    recent_scores: [] as number[],
  })),
  getDriveState: vi.fn(async () => ({
    dominant: 'idle',
    drives: {} as Record<string, { current: number; target: number; strength: number; trend: string }>,
    timestamp: '',
  })),
  getSourceTrust: vi.fn(async (sourceId: string) => ({
    sourceId,
    trustScore: 0.5,
    corroborationCount: 0,
    contradictionCount: 0,
    lastUpdated: new Date(0),
  })),
  getPolicy: vi.fn((_stateKey: string) => [] as any[]),
  getIdentityKernel: vi.fn(async (_userId: string) => ({
    narrative: '',
    insights: [] as any[],
    stability_score: 1,
    generated_at: '',
  })),
}));

vi.mock('../../src/services/processing/memory-decay-service.js', () => ({
  MemoryDecayService: {
    get_instance: () => ({
      getDecayStats: (userId: string) => h.getDecayStats(userId),
    }),
  },
}));

vi.mock('../../src/services/processing/anomaly-detection-service.js', () => ({
  AnomalyDetectionService: {
    get_instance: () => ({
      getQuarantinedMemories: (userId: string) => h.getQuarantinedMemories(userId),
    }),
  },
}));

vi.mock('../../src/services/processing/salience-service.js', () => ({
  SalienceService: {
    get_instance: () => ({
      getAttentionReport: () => h.getAttentionReport(),
    }),
  },
}));

vi.mock('../../src/services/processing/motivational-engine.js', () => ({
  MotivationalEngine: {
    get_instance: () => ({
      getSourceTrust: (sourceId: string) => h.getSourceTrust(sourceId),
    }),
  },
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: {
    get_instance: () => ({
      getPolicy: (stateKey: string) => h.getPolicy(stateKey),
    }),
  },
}));

vi.mock('../../src/services/orchestration/orchestration-services.js', () => ({
  driveStateService: {
    getDriveState: () => h.getDriveState(),
  },
  identityKernelService: {
    getIdentityKernel: (userId: string) => h.getIdentityKernel(userId),
  },
}));

import {
  handleGetMemoryDecayStats,
  handleGetQuarantinedMemories,
  handleGetSalienceState,
  handleGetAttentionReport,
  handleGetDriveState,
  handleGetSourceTrust,
  handleGetActionPolicy,
  handleGetIdentityKernel,
} from '../../src/services/orchestration/mcp-state-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-state-tools-service.ts'),
  'utf8',
);

const AGENT_A = { user_id: 'agent-a', trusted: false };
const TRUSTED = { user_id: 'loopback', trusted: true };

const HANDLER_NAMES = [
  'handleGetMemoryDecayStats',
  'handleGetQuarantinedMemories',
  'handleGetSalienceState',
  'handleGetAttentionReport',
  'handleGetDriveState',
  'handleGetSourceTrust',
  'handleGetActionPolicy',
  'handleGetIdentityKernel',
] as const;

beforeEach(() => {
  vi.clearAllMocks();
  h.getDecayStats.mockResolvedValue([]);
  h.getQuarantinedMemories.mockResolvedValue([]);
  h.getAttentionReport.mockReturnValue({
    meta_state: 'idle',
    threshold: 0.5,
    weights: {},
    goal_count: 0,
    recent_scores: [],
  });
  h.getDriveState.mockResolvedValue({ dominant: 'idle', drives: {}, timestamp: '' });
  h.getSourceTrust.mockImplementation(async (sourceId: string) => ({
    sourceId,
    trustScore: 0.5,
    corroborationCount: 0,
    contradictionCount: 0,
    lastUpdated: new Date(0),
  }));
  h.getPolicy.mockReturnValue([]);
  h.getIdentityKernel.mockResolvedValue({
    narrative: 'Identity is forming. No reflective journals yet.',
    insights: [],
    stability_score: 1,
    generated_at: '',
  });
});

describe('source assertions — orchestration service owns the state-report handlers', () => {
  it('mcp-server.ts no longer defines any of the eight handlers', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
    }
  });

  it('mcp-server.ts imports the service and re-exports every handler name', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-state-tools-service.js'",
    );
    for (const name of HANDLER_NAMES) {
      expect(mcpServerSource).toContain(name);
    }
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    expect(mcpServerSource).toContain(
      "case 'get_memory_decay_stats': result = await handleGetMemoryDecayStats(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_quarantined_memories': result = await handleGetQuarantinedMemories(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_salience_state': result = await handleGetSalienceState(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_attention_report': result = await handleGetAttentionReport(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_drive_state': result = await handleGetDriveState(); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_source_trust': result = await handleGetSourceTrust(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_action_policy': result = await handleGetActionPolicy(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_identity_kernel': result = await handleGetIdentityKernel(args); break;",
    );
  });

  it('the service exports all eight handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    const expected: Array<[string, string]> = [
      ['handleGetMemoryDecayStats', 'export async function handleGetMemoryDecayStats(args: unknown): Promise<TextContent[]> {'],
      ['handleGetQuarantinedMemories', 'export async function handleGetQuarantinedMemories(args: unknown): Promise<TextContent[]> {'],
      ['handleGetSalienceState', 'export async function handleGetSalienceState(): Promise<TextContent[]> {'],
      ['handleGetAttentionReport', 'export async function handleGetAttentionReport(): Promise<TextContent[]> {'],
      ['handleGetDriveState', 'export async function handleGetDriveState(): Promise<TextContent[]> {'],
      ['handleGetSourceTrust', 'export async function handleGetSourceTrust(args: unknown): Promise<TextContent[]> {'],
      ['handleGetActionPolicy', 'export async function handleGetActionPolicy(args: unknown): Promise<TextContent[]> {'],
      ['handleGetIdentityKernel', 'export async function handleGetIdentityKernel(args: unknown): Promise<TextContent[]> {'],
    ];
    for (const [name, signature] of expected) {
      expect(serviceSource, `${name} should be exported from the service`).toContain(signature);
    }
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('handleGetMemoryDecayStats', () => {
  it('reports the empty state when no decay stats exist', async () => {
    const result = await handleGetMemoryDecayStats({});
    expect(result).toEqual([{ type: 'text', text: 'No memory decay data available yet.' }]);
    expect(h.getDecayStats).toHaveBeenCalledWith(DEFAULT_USER_ID);
  });

  it('formats one block per memory type and falls back to UNKNOWN for a missing type', async () => {
    h.getDecayStats.mockResolvedValue([
      {
        memoryType: 'episodic',
        totalMemories: 10,
        decayedCount: 4,
        reinforcedCount: 2,
        averageStrength: 0.7213,
        minStrength: 0.1,
        maxStrength: 0.99,
      },
      {
        memoryType: '',
        totalMemories: 3,
        decayedCount: 0,
        reinforcedCount: 0,
        averageStrength: 0,
        minStrength: 0,
        maxStrength: 0,
      },
    ]);
    const result = await handleGetMemoryDecayStats({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Memory Decay Statistics\n\n'
        + '**EPISODIC** — 10 total, 4 decayed, 2 reinforced (avg strength: 0.7213, min: 0.1, max: 0.99)\n\n'
        + '**UNKNOWN** — 3 total, 0 decayed, 0 reinforced (avg strength: 0, min: 0, max: 0)',
    }]);
  });

  it('pins an untrusted caller to its own identity even when another user_id is supplied', async () => {
    h.getDecayStats.mockResolvedValue([]);
    await runWithCaller(AGENT_A, () => handleGetMemoryDecayStats({ user_id: 'agent-b' }));
    expect(h.getDecayStats).toHaveBeenCalledWith('agent-a');
  });

  it('lets a trusted caller select a user_id', async () => {
    h.getDecayStats.mockResolvedValue([]);
    await runWithCaller(TRUSTED, () => handleGetMemoryDecayStats({ user_id: 'agent-b' }));
    expect(h.getDecayStats).toHaveBeenCalledWith('agent-b');
  });
});

describe('handleGetQuarantinedMemories', () => {
  it('reports the empty state when nothing is quarantined', async () => {
    const result = await handleGetQuarantinedMemories({});
    expect(result).toEqual([{ type: 'text', text: 'No quarantined memories.' }]);
    expect(h.getQuarantinedMemories).toHaveBeenCalledWith(DEFAULT_USER_ID);
  });

  it('formats the numbered list with z-score, date and the auto-rehab footer', async () => {
    h.getQuarantinedMemories.mockResolvedValue([
      {
        memory_id: 'mem-1',
        z_score: 4.567,
        memory_type: 'semantic',
        quarantined_at: new Date('2026-03-04T10:00:00.000Z'),
        content_preview: 'x',
        auto_rehabilitate: true,
      },
      {
        memory_id: 'mem-2',
        z_score: 3.1,
        memory_type: 'episodic',
        quarantined_at: new Date('2026-03-05T23:59:59.000Z'),
        content_preview: 'y',
        auto_rehabilitate: true,
      },
    ]);
    const result = await handleGetQuarantinedMemories({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Quarantined Memories (2)\n\n'
        + '1. `mem-1` — z=4.57, type=semantic, quarantine: 2026-03-04\n'
        + '2. `mem-2` — z=3.10, type=episodic, quarantine: 2026-03-05\n\n'
        + '*Auto-rehab at 3 independent corroborations.*',
    }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    await runWithCaller(AGENT_A, () => handleGetQuarantinedMemories({ user_id: 'agent-b' }));
    expect(h.getQuarantinedMemories).toHaveBeenCalledWith('agent-a');
  });
});

describe('handleGetSalienceState', () => {
  it('renders meta-state, threshold, average score and distribution counts', async () => {
    h.getAttentionReport.mockReturnValue({
      meta_state: 'task_execution',
      threshold: 0.5375,
      weights: { goal: 0.45 },
      goal_count: 3,
      recent_scores: [0.9, 0.5, 0.2],
    });
    const result = await handleGetSalienceState();
    expect(result).toEqual([{
      type: 'text',
      text: '## Salience / Attention State\n\n'
        + '**Meta-State:** `task_execution`\n'
        + '**Attention Threshold:** 0.5375\n'
        + '**Avg Score:** 0.5333\n'
        + '**Active Goals:** 3\n'
        + '\n'
        + '### Distribution\n'
        + '- High (>0.7): 1\n'
        + '- Medium (0.35-0.7): 1\n'
        + '- Low (<0.35): 1',
    }]);
  });

  it('handles an empty score history and a missing goal count', async () => {
    h.getAttentionReport.mockReturnValue({
      meta_state: 'idle',
      threshold: 0.5,
      weights: {},
      goal_count: undefined as any,
      recent_scores: [],
    });
    const result = await handleGetSalienceState();
    expect(result[0].text).toContain('**Avg Score:** 0');
    expect(result[0].text).toContain('**Active Goals:** 0');
    expect(result[0].text).toContain('- High (>0.7): 0');
    expect(result[0].text).toContain('- Medium (0.35-0.7): 0');
    expect(result[0].text).toContain('- Low (<0.35): 0');
  });
});

describe('handleGetAttentionReport', () => {
  it('renders the report with the processing distribution block and footer', async () => {
    h.getAttentionReport.mockReturnValue({
      meta_state: 'reflection',
      threshold: 0.5,
      weights: {},
      goal_count: 1,
      recent_scores: [0.8, 0.5],
    });
    const result = await handleGetAttentionReport();
    expect(result).toEqual([{
      type: 'text',
      text: '## Attention Report\n\n'
        + '**Meta-State:** `reflection`\n'
        + '**Threshold:** 0.5\n'
        + '**Avg Score:** 0.65\n'
        + '\n'
        + '### Processing Distribution (last 50)\n'
        + '- High (>0.7): 1\n'
        + '- Medium (0.35-0.7): 1\n'
        + '- Low (<0.35): 0\n'
        + '\n'
        + '*High → full processing. Medium → embedding only. Low → minimal storage, faster decay.*',
    }]);
  });
});

describe('handleGetDriveState', () => {
  it('renders the dominant drive and one markdown table row per drive', async () => {
    h.getDriveState.mockResolvedValue({
      dominant: 'curiosity',
      drives: {
        curiosity: { current: 0.7, target: 0.5, strength: 0.85, trend: 'rising' },
        coherence: { current: 0.4, target: 0.6, strength: 0.5, trend: 'falling' },
      },
      timestamp: '2026-12-24T00:00:00.000Z',
    });
    const result = await handleGetDriveState();
    expect(result).toEqual([{
      type: 'text',
      text: '## Homeostatic Drive State\n\n'
        + '**Dominant Drive:** `curiosity`\n'
        + '\n'
        + '| Drive | Level | Strength | Trend |\n'
        + '|-------|-------|----------|-------|\n'
        + '| curiosity | 70% | 85% | rising |\n'
        + '| coherence | 40% | 50% | falling |',
    }]);
  });
});

describe('handleGetSourceTrust', () => {
  it('renders the source trust record with the score formatted to three decimals', async () => {
    h.getSourceTrust.mockResolvedValue({
      sourceId: 'src-1',
      trustScore: 0.75,
      corroborationCount: 4,
      contradictionCount: 1,
      lastUpdated: new Date('2026-01-02T03:04:05.000Z'),
    });
    const result = await handleGetSourceTrust({ source_id: 'src-1' });
    expect(h.getSourceTrust).toHaveBeenCalledWith('src-1');
    expect(result).toEqual([{
      type: 'text',
      text: '## Source Trust\n\n'
        + '**Source:** `src-1`\n'
        + '**Trust Score:** 0.750\n'
        + '**Corroborations:** 4\n'
        + '**Contradictions:** 1\n'
        + '**Last Updated:** 2026-01-02T03:04:05.000Z',
    }]);
  });

  it('rejects a missing source_id', async () => {
    await expect(handleGetSourceTrust({})).rejects.toThrow();
    expect(h.getSourceTrust).not.toHaveBeenCalled();
  });
});

describe('handleGetActionPolicy', () => {
  it('reports the empty state when no policy has been learned for the state key', async () => {
    const result = await handleGetActionPolicy({ state_key: 'k' });
    expect(h.getPolicy).toHaveBeenCalledWith('k');
    expect(result).toEqual([{ type: 'text', text: 'No policy learned yet for `k`.' }]);
  });

  it('formats the learned policy entries with Q values and selection probabilities', async () => {
    h.getPolicy.mockReturnValue([
      { actionId: 'action_a', qValue: 0.8123, probability: 0.6667 },
      { actionId: 'action_b', qValue: 0.2, probability: 0.3333 },
    ]);
    const result = await handleGetActionPolicy({ state_key: 'k' });
    expect(result).toEqual([{
      type: 'text',
      text: '## Action Policy `k`\n\n'
        + '1. `action_a` — Q=0.8123, P(select)=66.7%\n'
        + '2. `action_b` — Q=0.2, P(select)=33.3%',
    }]);
  });

  it('rejects a missing state_key', async () => {
    await expect(handleGetActionPolicy({})).rejects.toThrow();
    expect(h.getPolicy).not.toHaveBeenCalled();
  });
});

describe('handleGetIdentityKernel', () => {
  it('renders the narrative and numbered insights', async () => {
    h.getIdentityKernel.mockResolvedValue({
      narrative: 'I am a careful archivist.',
      insights: [
        { domain: 'memory', insight_text: 'I remember what matters.', confidence: 0.9, status: 'strengthening' },
        { domain: 'rhythm', insight_text: 'Regular consolidation keeps the store clean.', confidence: 0.5, status: 'stable' },
      ],
      stability_score: 1,
      generated_at: '2026-12-24T00:00:00.000Z',
    });
    const result = await handleGetIdentityKernel({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Identity Kernel\n\n'
        + '**Narrative:** I am a careful archivist.\n\n'
        + '### Top Insights\n\n'
        + '1. **memory** (90% confidence, strengthening)\n'
        + '   I remember what matters.\n\n'
        + '2. **rhythm** (50% confidence, stable)\n'
        + '   Regular consolidation keeps the store clean.\n',
    }]);
  });

  it('shows the empty-insights line when no stable or strengthening insights exist', async () => {
    h.getIdentityKernel.mockResolvedValue({
      narrative: 'Identity is forming. No reflective journals yet.',
      insights: [],
      stability_score: 1,
      generated_at: '',
    });
    const result = await handleGetIdentityKernel({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Identity Kernel\n\n'
        + '**Narrative:** Identity is forming. No reflective journals yet.\n\n'
        + '*No stable or strengthening insights found.*',
    }]);
  });

  it('pins an untrusted caller to its own identity before reading the kernel', async () => {
    await runWithCaller(AGENT_A, () => handleGetIdentityKernel({ user_id: 'agent-b' }));
    expect(h.getIdentityKernel).toHaveBeenCalledWith('agent-a');
  });

  it('lets a trusted caller select a user_id and defaults to the system identity otherwise', async () => {
    await runWithCaller(TRUSTED, () => handleGetIdentityKernel({ user_id: 'agent-b' }));
    expect(h.getIdentityKernel).toHaveBeenLastCalledWith('agent-b');

    await handleGetIdentityKernel({});
    expect(h.getIdentityKernel).toHaveBeenLastCalledWith(DEFAULT_USER_ID);
  });
});
