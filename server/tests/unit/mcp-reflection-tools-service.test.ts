/**
 * Unit tests: Orchestration — MCP reflection / affect handlers (F2.17).
 *
 * Covers the six inline reflection and affect MCP handlers moved out of
 * mcp-server.ts into services/orchestration/mcp-reflection-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases and re-exports the same
 *    handler names, and the service never reaches back into mcp-server,
 *    routes, index or composition (and does not import the MCP SDK);
 *  - handleSearchByFeeling and memorySnippet stay in mcp-server.ts;
 *  - output text is byte-for-byte unchanged: compact affect JSON key order,
 *    full markdown report, recorded/not-recorded feeling messages, emotional
 *    context, philosophical insights, thread resolution and reflection arc;
 *  - the caller-pinned handlers resolve the caller through resolveUserId()
 *    before reading identity-scoped data;
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  getEmotionalContext: vi.fn(async (_userId: string, _entityName: string) => ({
    node: null as any,
    edges: [] as any[],
  })),
  getInsights: vi.fn(async (_userId: string, _filters: any) => [] as any[]),
  resolveThread: vi.fn(async (_userId: string, _threadText: string) => ({
    alreadyResolved: false,
  })),
  getReflectionArc: vi.fn(async (_userId: string, _entityName: string, _limit: number) => [] as any[]),
  getState: vi.fn(async (_userId: string, _context?: string) => ({
    enabled: true,
    identity: 'agent-a',
    context: null as string | null,
    contributors: {} as Record<string, unknown>,
    felt: 'calm',
    valence: 0,
    arousal: 0,
    intensity: 0,
    faa: 0,
    entropy: 0,
    bands: {} as Record<string, number>,
    baseline: {} as Record<string, number>,
    at: '2026-12-24T10:00:00.000Z',
    age_seconds: 0,
    stale: false,
    observations: 0,
    sources: {} as Record<string, number>,
    trail: [] as Array<{ at: string; valence: number; arousal: number }>,
  })),
  recordSelfReport: vi.fn(async (
    _userId: string,
    _valence: number,
    _arousal: number,
    _note?: string,
    _context?: string,
  ) => ({
    accepted: false,
    reason: 'rate limited',
    state: undefined as any,
  })),
}));

vi.mock('../../src/services/infrastructure/reflection-store.js', () => ({
  ReflectionStore: {
    get_instance: () => ({
      getEmotionalContext: (userId: string, entityName: string) =>
        h.getEmotionalContext(userId, entityName),
      getInsights: (userId: string, filters: any) => h.getInsights(userId, filters),
      resolveThread: (userId: string, threadText: string) =>
        h.resolveThread(userId, threadText),
      getReflectionArc: (userId: string, entityName: string, limit: number) =>
        h.getReflectionArc(userId, entityName, limit),
    }),
  },
}));

vi.mock('../../src/services/processing/affect-engine.js', () => ({
  affectEngine: {
    getState: (userId: string, context?: string) => h.getState(userId, context),
    recordSelfReport: (
      userId: string,
      valence: number,
      arousal: number,
      note?: string,
      context?: string,
    ) => h.recordSelfReport(userId, valence, arousal, note, context),
  },
}));

import {
  handleGetEmotionalContext,
  handleGetAffectState,
  handleRecordFeeling,
  handleGetPhilosophicalInsights,
  handleResolveThread,
  handleGetReflectionArc,
} from '../../src/services/orchestration/mcp-reflection-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-reflection-tools-service.ts'),
  'utf8',
);

const AGENT_A = { user_id: 'agent-a', trusted: false };
const TRUSTED = { user_id: 'loopback', trusted: true };

const HANDLER_NAMES = [
  'handleGetEmotionalContext',
  'handleGetAffectState',
  'handleRecordFeeling',
  'handleGetPhilosophicalInsights',
  'handleResolveThread',
  'handleGetReflectionArc',
] as const;

function baseState() {
  return {
    enabled: true,
    identity: 'agent-a',
    context: null as string | null,
    contributors: {} as Record<string, unknown>,
    felt: 'calm',
    valence: 0,
    arousal: 0,
    intensity: 0,
    faa: 0,
    entropy: 0,
    bands: {} as Record<string, number>,
    baseline: {} as Record<string, number>,
    at: '2026-12-24T10:00:00.000Z',
    age_seconds: 0,
    stale: false,
    observations: 0,
    sources: {} as Record<string, number>,
    trail: [] as Array<{ at: string; valence: number; arousal: number }>,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.getEmotionalContext.mockResolvedValue({ node: null, edges: [] });
  h.getInsights.mockResolvedValue([]);
  h.resolveThread.mockResolvedValue({ alreadyResolved: false });
  h.getReflectionArc.mockResolvedValue([]);
  h.getState.mockResolvedValue(baseState());
  h.recordSelfReport.mockResolvedValue({ accepted: false, reason: 'rate limited', state: undefined });
});

describe('source assertions — orchestration service owns the reflection/affect handlers', () => {
  it('mcp-server.ts no longer defines any of the six handlers', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
    }
  });

  it('mcp-server.ts imports the service and re-exports every handler name', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-reflection-tools-service.js'",
    );
    for (const name of HANDLER_NAMES) {
      expect(mcpServerSource).toContain(name);
    }
  });

  it('keeps handleSearchByFeeling and memorySnippet in mcp-server.ts', () => {
    expect(mcpServerSource).toContain('export async function handleSearchByFeeling(');
    expect(mcpServerSource).toContain('async function memorySnippet(');
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    expect(mcpServerSource).toContain(
      "case 'get_emotional_context': result = await handleGetEmotionalContext(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_affect_state': result = await handleGetAffectState(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'record_feeling': result = await handleRecordFeeling(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_philosophical_insights': result = await handleGetPhilosophicalInsights(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'resolve_thread': result = await handleResolveThread(args); break;",
    );
    expect(mcpServerSource).toContain(
      "case 'get_reflection_arc': result = await handleGetReflectionArc(args); break;",
    );
  });

  it('the service exports all six handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    for (const name of HANDLER_NAMES) {
      expect(serviceSource, `${name} should be exported from the service`).toContain(
        `export async function ${name}(args: unknown): Promise<TextContent[]> {`,
      );
    }
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('handleGetEmotionalContext', () => {
  it('reports the empty state when the entity has no node and no edges', async () => {
    const result = await handleGetEmotionalContext({ entity_name: 'x' });
    expect(result).toEqual([{
      type: 'text',
      text: 'No emotional context found for "x". This entity hasn\'t appeared in any reflections yet.',
    }]);
    expect(h.getEmotionalContext).toHaveBeenCalledWith(DEFAULT_USER_ID, 'x');
  });

  it('formats the node and emotional connections', async () => {
    h.getEmotionalContext.mockResolvedValue({
      node: {
        emotional_signature: {
          primary_emotion: 'curiosity',
          intensity: 0.8,
          valence: 0.4,
          stability: 0.9,
        },
        reflection_context: 'a period of discovery',
        observation_count: 3,
      },
      edges: [
        { edge_type: 'seen_with', source_entity: 'x', target_entity: 'y', intensity: 0.5 },
        { edge_type: 'contrasts_with', source_entity: 'z', target_entity: 'x', intensity: 0.2 },
      ],
    });
    const result = await handleGetEmotionalContext({ entity_name: 'x' });
    expect(result).toEqual([{
      type: 'text',
      text: '## Emotional Context: x\n\n'
        + '**Emotional Signature:** curiosity (intensity: 0.8, valence: positive)\n'
        + '**Stability:** 0.9\n'
        + '**Context:** a period of discovery\n'
        + '**Observations:** 3\n'
        + '\n'
        + '**Emotional Connections (2):**\n'
        + '- seen with → y (intensity: 0.5)\n'
        + '- contrasts with → z (intensity: 0.2)',
    }]);
  });

  it('pins an untrusted caller to its own identity even when another user_id is supplied', async () => {
    await runWithCaller(AGENT_A, () => handleGetEmotionalContext({ entity_name: 'x', user_id: 'agent-b' }));
    expect(h.getEmotionalContext).toHaveBeenCalledWith('agent-a', 'x');
  });

  it('lets a trusted caller select a user_id', async () => {
    await runWithCaller(TRUSTED, () => handleGetEmotionalContext({ entity_name: 'x', user_id: 'agent-b' }));
    expect(h.getEmotionalContext).toHaveBeenCalledWith('agent-b', 'x');
  });

  it('rejects a missing entity_name', async () => {
    await expect(handleGetEmotionalContext({})).rejects.toThrow();
    expect(h.getEmotionalContext).not.toHaveBeenCalled();
  });
});

describe('handleGetAffectState', () => {
  it('renders the compact format as a single JSON line with the trail trimmed to trail', async () => {
    h.getState.mockResolvedValue({
      ...baseState(),
      context: 'work',
      contributors: { tool: 2 },
      valence: 0.25,
      arousal: 0.4,
      bands: { curiosity: 0.5 },
      trail: [
        { at: '2026-12-24T09:58:00.000Z', valence: 0.1, arousal: 0.2 },
        { at: '2026-12-24T09:59:00.000Z', valence: 0.2, arousal: 0.3 },
        { at: '2026-12-24T10:00:00.000Z', valence: 0.25, arousal: 0.4 },
      ],
    });
    const result = await handleGetAffectState({ format: 'compact', trail: 2, context: 'work' });
    expect(h.getState).toHaveBeenCalledWith(DEFAULT_USER_ID, 'work');
    expect(result).toHaveLength(1);
    const text = result[0].text;
    expect(text).not.toContain('\n');
    const parsed = JSON.parse(text);
    expect(Object.keys(parsed)).toEqual([
      'enabled', 'identity', 'context', 'contributors', 'felt', 'valence', 'arousal',
      'intensity', 'faa', 'entropy', 'bands', 'at', 'age_seconds', 'stale',
      'observations', 'sources', 'trail',
    ]);
    expect(parsed.enabled).toBe(true);
    expect(parsed.valence).toBe(0.25);
    expect(parsed.arousal).toBe(0.4);
    expect(parsed.trail).toEqual([
      { at: '2026-12-24T09:59:00.000Z', valence: 0.2, arousal: 0.3 },
      { at: '2026-12-24T10:00:00.000Z', valence: 0.25, arousal: 0.4 },
    ]);
  });

  it('defaults the compact trail to 20 points', async () => {
    const trail = Array.from({ length: 25 }, (_, i) => ({
      at: `2026-12-24T10:00:${String(i).padStart(2, '0')}.000Z`,
      valence: i / 100,
      arousal: 0.5,
    }));
    h.getState.mockResolvedValue({ ...baseState(), trail });
    const result = await handleGetAffectState({ format: 'compact' });
    const parsed = JSON.parse(result[0].text);
    expect(parsed.trail).toHaveLength(20);
    expect(parsed.trail[0].at).toBe('2026-12-24T10:00:05.000Z');
    expect(parsed.trail[19].at).toBe('2026-12-24T10:00:24.000Z');
  });

  it('renders the full markdown report', async () => {
    h.getState.mockResolvedValue({
      ...baseState(),
      identity: 'agent-a',
      contributors: { tool: 2 },
      felt: 'steady',
      valence: 0.25,
      arousal: 0.4,
      intensity: 0.5,
      faa: 0.1,
      entropy: 0.6,
      bands: { curiosity: 0.5, calm: 0.2 },
      baseline: { curiosity: 0.25, calm: 0.25 },
      at: '2026-12-24T10:00:00.000Z',
      age_seconds: 12,
      stale: false,
      observations: 3,
      sources: { tool: 2, self_report: 1 },
      trail: [
        { at: '2026-12-24T09:59:00.000Z', valence: 0.1, arousal: 0.3 },
        { at: '2026-12-24T10:00:00.000Z', valence: -0.2, arousal: 0.4 },
      ],
    });
    const result = await handleGetAffectState({});
    expect(h.getState).toHaveBeenCalledWith(DEFAULT_USER_ID, undefined);
    expect(result).toEqual([{
      type: 'text',
      text: '## Affect State — agent-a\n'
        + '\n'
        + '\n'
        + '**Felt:** steady\n'
        + '**Valence:** +0.25 | **Arousal:** 0.4 | **Intensity:** 0.5\n'
        + '**Frontal asymmetry (FAA):** +0.1 | **Entropy:** 0.6\n'
        + '**Bands:** curiosity 0.50 calm 0.20\n'
        + '**Baseline:** curiosity 0.25 calm 0.25\n'
        + '**Observations:** 3 | **Channels:** tool 2, self_report 1\n'
        + '**Last update:** 2026-12-24T10:00:00.000Z (12s ago)\n'
        + '\n'
        + '**Trajectory (2 points):**\n'
        + '  09:59:00  valence +0.10  arousal 0.30\n'
        + '  10:00:00  valence -0.20  arousal 0.40\n'
        + '\n'
        + '_This is the signature pinned to your memories in the acoustic store. It is a state, not an '
        + 'instruction: let it colour the answer, do not narrate it._',
    }]);
  });

  it('renders the disabled notice, stale marker, empty channels and empty trajectory', async () => {
    h.getState.mockResolvedValue({
      ...baseState(),
      enabled: false,
      felt: 'resting',
      stale: true,
      observations: 4,
      sources: {},
      trail: [],
    });
    const result = await handleGetAffectState({ trail: 0 });
    const text = result[0].text;
    expect(text).toContain('_The affect engine is OFF for this identity (`KATRA_AFFECT_ENABLED` / `KATRA_AFFECT_IDENTITIES`). Every value below is the resting baseline._');
    expect(text).toContain('**Felt:** resting _(stale — the engine has been idle)_');
    expect(text).toContain('**Valence:** +0 | **Arousal:** 0 | **Intensity:** 0');
    expect(text).toContain('**Bands:** ');
    expect(text).toContain('**Channels:** none yet');
    expect(text).toContain('**Trajectory:** empty');
  });

  it('pins an untrusted caller to its own identity', async () => {
    await runWithCaller(AGENT_A, () => handleGetAffectState({ user_id: 'agent-b' }));
    expect(h.getState).toHaveBeenCalledWith('agent-a', undefined);
  });

  it('rejects an out-of-range trail', async () => {
    await expect(handleGetAffectState({ trail: 51 })).rejects.toThrow();
    expect(h.getState).not.toHaveBeenCalled();
  });
});

describe('handleRecordFeeling', () => {
  it('reports the accepted self-report with the bounded derivation', async () => {
    h.recordSelfReport.mockResolvedValue({
      accepted: true,
      state: {
        ...baseState(),
        felt: 'relieved',
        valence: 0.5,
        arousal: 0.4,
        intensity: 0.45,
        bands: { calm: 0.6, focus: 0.3 },
      },
    });
    const result = await handleRecordFeeling({ valence: 0.5, arousal: 0.4, note: 'good', context: 'work' });
    expect(h.recordSelfReport).toHaveBeenCalledWith(DEFAULT_USER_ID, 0.5, 0.4, 'good', 'work');
    expect(result).toHaveLength(1);
    expect(result[0].text.startsWith('✅ **Recorded**')).toBe(true);
    expect(result[0].text).toBe(
      '✅ **Recorded** as a bounded self-report (weight 0.35).\n'
      + '\n'
      + '**Now:** relieved — valence 0.5, arousal 0.4, intensity 0.45\n'
      + '**Bands:** calm 0.60 focus 0.30\n'
      + '\n'
      + '_One report per 60 seconds. The ambient channels remain the primary source; use this to correct '
      + 'drift, not to perform._',
    );
  });

  it('reports the not-recorded reason with the current state when the engine is on', async () => {
    h.recordSelfReport.mockResolvedValue({
      accepted: false,
      reason: 'rate limited',
      state: { ...baseState(), felt: 'calm', valence: 0.1, arousal: 0.2 },
    });
    const result = await handleRecordFeeling({ valence: 0.5, arousal: 0.4 });
    expect(result).toEqual([{
      type: 'text',
      text: '⚠️ **Not recorded:** rate limited\n\n'
        + 'Current state: **calm** (valence 0.1, arousal 0.2).',
    }]);
  });

  it('reports the not-recorded reason with the engine-off notice when the engine is off', async () => {
    h.recordSelfReport.mockResolvedValue({
      accepted: false,
      reason: 'engine disabled',
      state: { ...baseState(), enabled: false },
    });
    const result = await handleRecordFeeling({ valence: 0.5, arousal: 0.4 });
    expect(result).toEqual([{
      type: 'text',
      text: '⚠️ **Not recorded:** engine disabled\n\nThe affect engine is off for this identity.',
    }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    h.recordSelfReport.mockResolvedValue({ accepted: false, reason: 'x', state: undefined });
    await runWithCaller(AGENT_A, () => handleRecordFeeling({ valence: 0, arousal: 0, user_id: 'agent-b' }));
    expect(h.recordSelfReport).toHaveBeenCalledWith('agent-a', 0, 0, undefined, undefined);
  });

  it('rejects out-of-range or missing values', async () => {
    await expect(handleRecordFeeling({ valence: 0.5 })).rejects.toThrow();
    await expect(handleRecordFeeling({ valence: 2, arousal: 0.5 })).rejects.toThrow();
    await expect(handleRecordFeeling({ valence: 0.5, arousal: -0.1 })).rejects.toThrow();
    expect(h.recordSelfReport).not.toHaveBeenCalled();
  });
});

describe('handleGetPhilosophicalInsights', () => {
  it('reports the empty state', async () => {
    const result = await handleGetPhilosophicalInsights({});
    expect(result).toEqual([{
      type: 'text',
      text: 'No philosophical insights found yet. Insights emerge over time as sleep consolidation detects recurring patterns across reflection periods.',
    }]);
    expect(h.getInsights).toHaveBeenCalledWith(DEFAULT_USER_ID, {
      domain: undefined,
      status: undefined,
      limit: 10,
    });
  });

  it('formats the insights list with confidence percentages', async () => {
    h.getInsights.mockResolvedValue([
      {
        status: 'strengthening',
        insight_text: 'Patterns repeat across weeks.',
        domain: 'memory',
        evidence_count: 4,
        confidence: 0.876,
      },
      {
        status: 'emerging',
        insight_text: 'Quiet periods precede insight.',
        domain: 'rhythm',
        evidence_count: 2,
        confidence: 0.5,
      },
    ]);
    const result = await handleGetPhilosophicalInsights({ domain: 'memory', status: 'strengthening', limit: 5 });
    expect(h.getInsights).toHaveBeenCalledWith(DEFAULT_USER_ID, {
      domain: 'memory',
      status: 'strengthening',
      limit: 5,
    });
    expect(result).toEqual([{
      type: 'text',
      text: '## Philosophical Insights (2)\n\n'
        + '- **[strengthening]** Patterns repeat across weeks. (domain: memory, evidence: 4 periods, confidence: 88%)\n'
        + '- **[emerging]** Quiet periods precede insight. (domain: rhythm, evidence: 2 periods, confidence: 50%)',
    }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    await runWithCaller(AGENT_A, () => handleGetPhilosophicalInsights({ user_id: 'agent-b' }));
    expect(h.getInsights).toHaveBeenCalledWith('agent-a', {
      domain: undefined,
      status: undefined,
      limit: 10,
    });
  });

  it('rejects an out-of-range limit or unknown status', async () => {
    await expect(handleGetPhilosophicalInsights({ limit: 51 })).rejects.toThrow();
    await expect(handleGetPhilosophicalInsights({ limit: 0 })).rejects.toThrow();
    await expect(handleGetPhilosophicalInsights({ status: 'unknown' })).rejects.toThrow();
    expect(h.getInsights).not.toHaveBeenCalled();
  });
});

describe('handleResolveThread', () => {
  it('reports an already-resolved thread', async () => {
    h.resolveThread.mockResolvedValue({ alreadyResolved: true });
    const result = await handleResolveThread({ thread_text: 't' });
    expect(h.resolveThread).toHaveBeenCalledWith(DEFAULT_USER_ID, 't');
    expect(result).toEqual([{ type: 'text', text: 'Thread was already resolved.' }]);
  });

  it('reports a newly resolved thread', async () => {
    h.resolveThread.mockResolvedValue({ alreadyResolved: false });
    const result = await handleResolveThread({ thread_text: 't' });
    expect(result).toEqual([{ type: 'text', text: 'Thread resolved: "t"' }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    await runWithCaller(AGENT_A, () => handleResolveThread({ thread_text: 't', user_id: 'agent-b' }));
    expect(h.resolveThread).toHaveBeenCalledWith('agent-a', 't');
  });

  it('rejects a missing thread_text', async () => {
    await expect(handleResolveThread({})).rejects.toThrow();
    expect(h.resolveThread).not.toHaveBeenCalled();
  });
});

describe('handleGetReflectionArc', () => {
  it('reports the empty state', async () => {
    const result = await handleGetReflectionArc({ entity_name: 'x' });
    expect(result).toEqual([{
      type: 'text',
      text: 'No emotional arc found for "x". This entity hasn\'t appeared in any reflections yet.',
    }]);
    expect(h.getReflectionArc).toHaveBeenCalledWith(DEFAULT_USER_ID, 'x', 10);
  });

  it('formats the arc points and latest narrative', async () => {
    h.getReflectionArc.mockResolvedValue([
      {
        date: '2026-12-22T00:00:00.000Z',
        emotional_signature: { edge_type: 'anxiety_spike', intensity: 0.7, valence: -0.5 },
        narrative_snippet: 'A tense week.',
      },
      {
        date: '2026-12-20T00:00:00.000Z',
        emotional_signature: null,
      },
    ]);
    const result = await handleGetReflectionArc({ entity_name: 'x', limit: 5 });
    expect(h.getReflectionArc).toHaveBeenCalledWith(DEFAULT_USER_ID, 'x', 5);
    expect(result).toEqual([{
      type: 'text',
      text: '## Emotional Arc: x\n\n'
        + '- 2026-12-22: anxiety spike (intensity: 0.7, valence: -0.5)\n'
        + '- 2026-12-20: (no emotional data)\n'
        + '\n'
        + '**Latest Narrative:** A tense week.',
    }]);
  });

  it('pins an untrusted caller to its own identity', async () => {
    await runWithCaller(AGENT_A, () => handleGetReflectionArc({ entity_name: 'x', user_id: 'agent-b' }));
    expect(h.getReflectionArc).toHaveBeenCalledWith('agent-a', 'x', 10);
  });

  it('rejects a missing entity_name or out-of-range limit', async () => {
    await expect(handleGetReflectionArc({})).rejects.toThrow();
    await expect(handleGetReflectionArc({ entity_name: 'x', limit: 0 })).rejects.toThrow();
    expect(h.getReflectionArc).not.toHaveBeenCalled();
  });
});
