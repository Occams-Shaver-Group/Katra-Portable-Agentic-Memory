/**
 * Unit tests: Orchestration — MCP Katra skill library / distillation /
 * skill feedback handlers (F2.19).
 *
 * Covers the eleven inline MCP handlers moved out of mcp-server.ts into
 * services/orchestration/mcp-skill-tools-service.ts:
 *  - the thin MCP layer keeps the dispatch cases and re-exports the same
 *    handler names, and the service never reaches back into mcp-server,
 *    routes, index or composition (and does not import the MCP SDK);
 *  - output text is byte-for-byte unchanged: empty states, markdown tables,
 *    emoji markers, confidence percentages and error paths;
 *  - handleRunOperationalDistillation pins the caller through resolveUserId()
 *    before reading identity-scoped procedural patterns;
 *  - zod input validation still rejects malformed arguments.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const h = vi.hoisted(() => ({
  search: vi.fn((_query: string, _topK?: number, _category?: string) => [] as any[]),
  load: vi.fn((_name: string) => null as any),
  list: vi.fn((_category?: string, _status?: string) => [] as any[]),
  getActivationContext: vi.fn(async (_task: string, _maxSkills?: number) => ({
    task_description: '',
    skills: [] as any[],
    activation_paths: {
      context_pre_seed: [] as any[],
      trigger_match: [] as any[],
      embedding_match: [] as any[],
    },
  })),
  recordFeedback: vi.fn(),
  runDistillation: vi.fn(async (_options: any) => ({
    candidates_found: 0,
    skills_synthesized: 0,
    skills_promoted: 0,
    candidates: [] as any[],
    errors: [] as string[],
  })),
  getCandidates: vi.fn(() => [] as any[]),
  synthesizeFromDescription: vi.fn(async (_description: string, _category: string) => ({
    success: false,
    error: 'unset',
  })),
  getFeedbackHistory: vi.fn(async (_skillName: string, _limit?: number, _offset?: number) => [] as any[]),
  refineSkill: vi.fn(async (_skillName: string) => ({ success: false, error: 'unset' })),
}));

vi.mock('../../src/services/memory/skill-loader-service.js', () => ({
  SkillLoaderService: {
    get_instance: () => ({
      search: (query: string, topK?: number, category?: string) =>
        h.search(query, topK, category),
      load: (name: string) => h.load(name),
      list: (category?: string, status?: string) => h.list(category, status),
      getActivationContext: (task: string, maxSkills?: number) =>
        h.getActivationContext(task, maxSkills),
      recordFeedback: (...args: any[]) => h.recordFeedback(...args),
    }),
  },
}));

vi.mock('../../src/services/processing/operational-distillation-service.js', () => ({
  OperationalDistillationService: {
    get_instance: () => ({
      runDistillation: (options: any) => h.runDistillation(options),
      getCandidates: () => h.getCandidates(),
    }),
  },
}));

vi.mock('../../src/services/processing/skill-synthesis-service.js', () => ({
  SkillSynthesisService: {
    get_instance: () => ({
      synthesizeFromDescription: (description: string, category: string) =>
        h.synthesizeFromDescription(description, category),
    }),
  },
}));

vi.mock('../../src/services/processing/skill-refinement-service.js', () => ({
  SkillRefinementService: {
    get_instance: () => ({
      getFeedbackHistory: (skillName: string, limit?: number, offset?: number) =>
        h.getFeedbackHistory(skillName, limit, offset),
      refineSkill: (skillName: string) => h.refineSkill(skillName),
    }),
  },
}));

import {
  handleSearchKatraSkills,
  handleLoadKatraSkill,
  handleListKatraSkills,
  handleRequestSkill,
  handleGetSkillFeedback,
  handleGetSkillActivationContext,
  handleRunOperationalDistillation,
  handleListSkillCandidates,
  handleRecordSkillOutcome,
  handleListSkillFeedback,
  handleRefineSkill,
} from '../../src/services/orchestration/mcp-skill-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const here = dirname(fileURLToPath(import.meta.url));
const mcpServerSource = readFileSync(join(here, '../../src/mcp-server.ts'), 'utf8');
const serviceSource = readFileSync(
  join(here, '../../src/services/orchestration/mcp-skill-tools-service.ts'),
  'utf8',
);

const AGENT_A = { user_id: 'agent-a', trusted: false };
const TRUSTED = { user_id: 'loopback', trusted: true };

const HANDLER_NAMES = [
  'handleSearchKatraSkills',
  'handleLoadKatraSkill',
  'handleListKatraSkills',
  'handleRequestSkill',
  'handleGetSkillFeedback',
  'handleGetSkillActivationContext',
  'handleRunOperationalDistillation',
  'handleListSkillCandidates',
  'handleRecordSkillOutcome',
  'handleListSkillFeedback',
  'handleRefineSkill',
] as const;

const DISPATCH_CASES = [
  "case 'search_katra_skills': result = await handleSearchKatraSkills(args); break;",
  "case 'load_katra_skill': result = await handleLoadKatraSkill(args); break;",
  "case 'list_katra_skills': result = await handleListKatraSkills(args); break;",
  "case 'request_skill': result = await handleRequestSkill(args); break;",
  "case 'get_skill_feedback': result = await handleGetSkillFeedback(args); break;",
  "case 'get_skill_activation_context': result = await handleGetSkillActivationContext(args); break;",
  "case 'run_operational_distillation': result = await handleRunOperationalDistillation(args); break;",
  "case 'list_skill_candidates': result = await handleListSkillCandidates(args); break;",
  "case 'record_skill_outcome': result = await handleRecordSkillOutcome(args); break;",
  "case 'list_skill_feedback': result = await handleListSkillFeedback(args); break;",
  "case 'refine_skill': result = await handleRefineSkill(args); break;",
];

const SKILL_META = {
  name: 'deploy-app',
  title: 'Deploy App',
  category: 'operational',
  description: 'Deploy the app safely.',
  status: 'stable',
  observation_count: 5,
  success_count: 4,
  failure_count: 1,
  confidence: 0.87,
  triggers: ['deploy', 'release'],
  created_at: new Date('2026-01-01T00:00:00Z'),
  source: 'auto-distilled',
};

const SEARCH_RESULT = {
  name: 'deploy-app',
  title: 'Deploy App',
  category: 'operational',
  description: 'Deploy the app safely.',
  status: 'stable',
  confidence: 0.87,
  triggers: ['deploy', 'release'],
  score: 0.912,
};

const CANDIDATE = {
  name: 'deploy',
  title: 'Deploy',
  category: 'operational',
  description: 'Deploy the app.',
  trigger_conditions: ['deploy'],
  observed_sequence: ['a', 'b'],
  observation_count: 4,
  success_count: 3,
  failure_count: 1,
  source_session_ids: ['s1'],
  first_observed: new Date('2026-12-01T00:00:00Z'),
  last_observed: new Date('2026-12-20T00:00:00Z'),
  auto_promote: true,
};

beforeEach(() => {
  vi.clearAllMocks();
  h.search.mockReturnValue([]);
  h.load.mockReturnValue(null);
  h.list.mockReturnValue([]);
  h.getActivationContext.mockResolvedValue({
    task_description: '',
    skills: [],
    activation_paths: {
      context_pre_seed: [],
      trigger_match: [],
      embedding_match: [],
    },
  });
  h.runDistillation.mockResolvedValue({
    candidates_found: 0,
    skills_synthesized: 0,
    skills_promoted: 0,
    candidates: [],
    errors: [],
  });
  h.getCandidates.mockReturnValue([]);
  h.synthesizeFromDescription.mockResolvedValue({ success: false, error: 'unset' });
  h.getFeedbackHistory.mockResolvedValue([]);
  h.refineSkill.mockResolvedValue({ success: false, error: 'unset' });
});

describe('source assertions — orchestration service owns the skill library handlers', () => {
  it('mcp-server.ts no longer defines any of the eleven handlers', () => {
    for (const name of HANDLER_NAMES) {
      expect(
        mcpServerSource,
        `${name} should no longer be defined in mcp-server.ts`,
      ).not.toContain(`async function ${name}`);
      expect(mcpServerSource).not.toMatch(new RegExp(`\\basync function ${name}\\b`));
    }
  });

  it('mcp-server.ts imports and re-exports all eleven handlers from the service', () => {
    expect(mcpServerSource).toContain(
      "from './services/orchestration/mcp-skill-tools-service.js'",
    );
    expect(mcpServerSource).toMatch(
      /export \{\s*handleSearchKatraSkills,\s*handleLoadKatraSkill,\s*handleListKatraSkills,\s*handleRequestSkill,\s*handleGetSkillFeedback,\s*handleGetSkillActivationContext,\s*handleRunOperationalDistillation,\s*handleListSkillCandidates,\s*handleRecordSkillOutcome,\s*handleListSkillFeedback,\s*handleRefineSkill,\s*\};/,
    );
    for (const name of HANDLER_NAMES) {
      expect(mcpServerSource).toContain(name);
    }
  });

  it('mcp-server.ts no longer constructs the four skill service singletons', () => {
    expect(mcpServerSource).not.toContain('SkillLoaderService.get_instance()');
    expect(mcpServerSource).not.toContain('OperationalDistillationService.get_instance()');
    expect(mcpServerSource).not.toContain('SkillSynthesisService.get_instance()');
    expect(mcpServerSource).not.toContain('SkillRefinementService.get_instance()');
  });

  it('the dispatch switch still calls each handler with its original arity', () => {
    for (const dispatchCase of DISPATCH_CASES) {
      expect(mcpServerSource).toContain(dispatchCase);
    }
  });

  it('the service exports all eleven handlers with the local TextContent shape', () => {
    expect(serviceSource).toContain("type TextContent = { type: 'text'; text: string };");
    expect(serviceSource).not.toContain('@modelcontextprotocol/sdk');
    for (const name of HANDLER_NAMES) {
      const signature = name === 'handleListSkillCandidates'
        ? `export async function ${name}(_args: unknown): Promise<TextContent[]> {`
        : `export async function ${name}(args: unknown): Promise<TextContent[]> {`;
      expect(serviceSource, `${signature} should be exported from the service`).toContain(signature);
    }
    expect(serviceSource).toContain('const skillLoaderService = SkillLoaderService.get_instance();');
    expect(serviceSource).toContain('const operationalDistillationService = OperationalDistillationService.get_instance();');
    expect(serviceSource).toContain('const skillSynthesisService = SkillSynthesisService.get_instance();');
    expect(serviceSource).toContain('const skillRefinementService = SkillRefinementService.get_instance();');
  });

  it('the service pins the distillation caller through resolveUserId', () => {
    expect(serviceSource).toContain("import { resolveUserId } from '../../kernel/auth/caller-identity.js';");
    expect(serviceSource).toContain('userId: resolveUserId(input.user_id),');
  });

  it('the service does not reach back into mcp-server, routes, index or composition', () => {
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*mcp-server/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/routes\//);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/index\.js/);
    expect(serviceSource).not.toMatch(/from\s+['"][^'"]*\/composition\//);
  });
});

describe('handleSearchKatraSkills', () => {
  it('returns the empty-state message when nothing matches', async () => {
    const result = await handleSearchKatraSkills({ query: 'deploy' });
    expect(result).toEqual([{
      type: 'text',
      text: 'No Katra skills found matching "deploy".',
    }]);
    expect(h.search).toHaveBeenCalledWith('deploy', 10, undefined);
  });

  it('formats the result list with score and confidence', async () => {
    h.search.mockReturnValue([SEARCH_RESULT]);
    const result = await handleSearchKatraSkills({ query: 'deploy', top_k: 3, category: 'operational' });
    expect(h.search).toHaveBeenCalledWith('deploy', 3, 'operational');
    expect(result).toEqual([{
      type: 'text',
      text: '## Katra Skill Search: "deploy"\n'
        + '\n'
        + 'Found 1 results:\n'
        + '\n'
        + '- **Deploy App** (`deploy-app`) — _operational_ — score: 0.912\n'
        + '  Deploy the app safely.\n'
        + '  Status: stable | Confidence: 87% | Triggers: deploy, release\n',
    }]);
  });

  it('rejects malformed input via zod', async () => {
    await expect(handleSearchKatraSkills({})).rejects.toThrow();
    await expect(handleSearchKatraSkills({ query: 'x', top_k: 0 })).rejects.toThrow();
    await expect(handleSearchKatraSkills({ query: 'x', category: 'nope' })).rejects.toThrow();
    expect(h.search).not.toHaveBeenCalled();
  });
});

describe('handleLoadKatraSkill', () => {
  it('returns the not-found message with the discovery hint', async () => {
    const result = await handleLoadKatraSkill({ name: 'missing' });
    expect(result).toEqual([{
      type: 'text',
      text: 'Skill "missing" not found. Use search_katra_skills to discover available skills.',
    }]);
  });

  it('renders the metadata header and body for a found skill', async () => {
    h.load.mockReturnValue({ metadata: SKILL_META, content: '# Deploy\n\nSteps here.' });
    const result = await handleLoadKatraSkill({ name: 'deploy-app' });
    expect(result).toEqual([{
      type: 'text',
      text: '## Deploy App\n'
        + '\n'
        + '**Name:** `deploy-app`\n'
        + '**Category:** operational\n'
        + '**Status:** stable\n'
        + '**Confidence:** 87%\n'
        + '**Triggers:** deploy, release\n'
        + '\n'
        + '# Deploy\n\nSteps here.',
    }]);
  });
});

describe('handleListKatraSkills', () => {
  it('returns the empty message when no skills exist', async () => {
    const result = await handleListKatraSkills({});
    expect(result).toEqual([{ type: 'text', text: 'No Katra skills found.' }]);
    expect(h.list).toHaveBeenCalledWith(undefined, undefined);
  });

  it('groups skills under category headings and forwards the filters', async () => {
    h.list.mockReturnValue([
      SKILL_META,
      {
        ...SKILL_META,
        name: 'pick-db',
        title: 'Pick DB',
        category: 'decision',
        description: 'Choose a database.',
        status: 'candidate',
        confidence: 0.5,
      },
    ]);
    const result = await handleListKatraSkills({ category: 'decision', status: 'candidate' });
    expect(h.list).toHaveBeenCalledWith('decision', 'candidate');
    expect(result).toEqual([{
      type: 'text',
      text: '## Katra Skills (2)\n'
        + '\n'
        + '### operational\n'
        + '- **Deploy App** (`deploy-app`) — stable — 87% confidence\n'
        + '  Deploy the app safely.\n'
        + '### decision\n'
        + '- **Pick DB** (`pick-db`) — candidate — 50% confidence\n'
        + '  Choose a database.',
    }]);
  });
});

describe('handleRequestSkill', () => {
  it('defaults the category to operational and reports synthesis success', async () => {
    h.synthesizeFromDescription.mockResolvedValue({ success: true, skillPath: '/skills/deploy.md' });
    const result = await runWithCaller(TRUSTED, () =>
      handleRequestSkill({ description: 'deploy the app' }),
    );
    expect(h.synthesizeFromDescription).toHaveBeenCalledWith('deploy the app', 'operational');
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Skill synthesized successfully!\n'
        + '\n'
        + '**Path:** `/skills/deploy.md`\n'
        + '**Category:** operational\n'
        + '\n'
        + 'Use `load_katra_skill` to view the full content.',
    }]);
  });

  it('reports the synthesis failure message', async () => {
    h.synthesizeFromDescription.mockResolvedValue({ success: false, error: 'LLM down' });
    const result = await runWithCaller(TRUSTED, () =>
      handleRequestSkill({ description: 'deploy the app', category: 'decision' }),
    );
    expect(h.synthesizeFromDescription).toHaveBeenCalledWith('deploy the app', 'decision');
    expect(result).toEqual([{
      type: 'text',
      text: '❌ Skill synthesis failed: LLM down',
    }]);
  });

  it('rejects an invalid category via zod', async () => {
    await expect(handleRequestSkill({ description: 'x', category: 'nope' })).rejects.toThrow();
    expect(h.synthesizeFromDescription).not.toHaveBeenCalled();
  });

  it('refuses an untrusted caller without calling synthesis', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleRequestSkill({ description: 'deploy the app' }),
    );
    expect(h.synthesizeFromDescription).not.toHaveBeenCalled();
    expect(result[0].text).toContain('Not authorized');
  });
});

describe('handleGetSkillFeedback', () => {
  it('returns not-found when the skill does not exist', async () => {
    const result = await handleGetSkillFeedback({ skill_name: 'missing' });
    expect(result).toEqual([{ type: 'text', text: 'Skill "missing" not found.' }]);
    expect(h.getFeedbackHistory).not.toHaveBeenCalled();
  });

  it('renders the metadata summary and recent feedback entries', async () => {
    h.load.mockReturnValue({ metadata: SKILL_META, content: '' });
    h.getFeedbackHistory.mockResolvedValue([
      {
        skill_name: 'deploy-app',
        session_id: 's1',
        outcome: 'success',
        notes: 'worked',
        timestamp: new Date('2026-12-20T12:00:00Z'),
      },
      {
        skill_name: 'deploy-app',
        session_id: 's2',
        outcome: 'failure',
        timestamp: new Date('2026-12-01T12:00:00Z'),
      },
    ]);
    const result = await handleGetSkillFeedback({ skill_name: 'deploy-app' });
    expect(h.getFeedbackHistory).toHaveBeenCalledWith('deploy-app', 5, 0);
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Feedback: Deploy App\n'
        + '\n'
        + '**Total Uses:** 5\n'
        + '**Successes:** 4\n'
        + '**Failures:** 1\n'
        + '**Confidence:** 87%\n'
        + '**Status:** stable\n'
        + '\n'
        + '### Recent Feedback\n'
        + '\n'
        + '- **success** (2026-12-20): worked\n'
        + '- **failure** (2026-12-01): no notes\n',
    }]);
  });

  it('falls back to the unavailable notice when history lookup throws', async () => {
    h.load.mockReturnValue({ metadata: SKILL_META, content: '' });
    h.getFeedbackHistory.mockRejectedValue(new Error('mongo down'));
    const result = await handleGetSkillFeedback({ skill_name: 'deploy-app' });
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Feedback: Deploy App\n'
        + '\n'
        + '**Total Uses:** 5\n'
        + '**Successes:** 4\n'
        + '**Failures:** 1\n'
        + '**Confidence:** 87%\n'
        + '**Status:** stable\n'
        + '\n'
        + '*Feedback history unavailable.*\n',
    }]);
  });
});

describe('handleGetSkillActivationContext', () => {
  it('renders the empty ranking and all three empty activation paths', async () => {
    const result = await handleGetSkillActivationContext({ task_description: 'deploy safely' });
    expect(h.getActivationContext).toHaveBeenCalledWith('deploy safely', 5);
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Activation Context\n'
        + '\n'
        + '**Task:** "deploy safely"\n'
        + '\n'
        + '*No relevant Katra skills found for this task.*\n'
        + '### Path A — Context Pre-seed (0 skills)\n'
        + '\n'
        + '*No matches*\n'
        + '\n'
        + '### Path B — Trigger Match (0 skills)\n'
        + '\n'
        + '*No trigger matches*\n'
        + '\n'
        + '### Path C — Embedding Match (0 skills)\n'
        + '\n'
        + '*No embedding matches*\n',
    }]);
  });

  it('renders the unified ranking and populated paths', async () => {
    const second = {
      ...SEARCH_RESULT,
      name: 'pick-db',
      title: 'Pick DB',
      category: 'decision',
      score: 0.5,
    };
    h.getActivationContext.mockResolvedValue({
      task_description: 'deploy safely',
      skills: [SEARCH_RESULT, second],
      activation_paths: {
        context_pre_seed: [SEARCH_RESULT],
        trigger_match: [],
        embedding_match: [second],
      },
    });
    const result = await handleGetSkillActivationContext({
      task_description: 'deploy safely',
      max_skills: 3,
    });
    expect(h.getActivationContext).toHaveBeenCalledWith('deploy safely', 3);
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Activation Context\n'
        + '\n'
        + '**Task:** "deploy safely"\n'
        + '\n'
        + '### Unified Ranking (2 skills)\n'
        + '\n'
        + '- **Deploy App** (`deploy-app`) — score: 0.912 [operational]\n'
        + '- **Pick DB** (`pick-db`) — score: 0.500 [decision]\n'
        + '\n'
        + '### Path A — Context Pre-seed (1 skills)\n'
        + '\n'
        + '- **Deploy App** (`deploy-app`) — score: 0.912\n'
        + '  Deploy the app safely.\n'
        + '\n'
        + '### Path B — Trigger Match (0 skills)\n'
        + '\n'
        + '*No trigger matches*\n'
        + '\n'
        + '### Path C — Embedding Match (1 skills)\n'
        + '\n'
        + '- **Pick DB** (`pick-db`) — score: 0.500\n',
    }]);
  });

  it('rejects max_skills outside the allowed range', async () => {
    await expect(
      handleGetSkillActivationContext({ task_description: 'x', max_skills: 21 }),
    ).rejects.toThrow();
    expect(h.getActivationContext).not.toHaveBeenCalled();
  });
});

describe('handleRunOperationalDistillation', () => {
  it('pins an untrusted caller to its own user_id and forwards the options', async () => {
    h.runDistillation.mockResolvedValue({
      candidates_found: 1,
      skills_synthesized: 1,
      skills_promoted: 0,
      candidates: [CANDIDATE],
      errors: ['one warning'],
    });

    const result = await runWithCaller(AGENT_A, () =>
      handleRunOperationalDistillation({
        user_id: 'agent-b',
        min_observations: 5,
        auto_synthesize: false,
      }),
    );

    expect(h.runDistillation).toHaveBeenCalledWith({
      userId: 'agent-a',
      minObservations: 5,
      autoSynthesize: false,
    });
    expect(result).toEqual([{
      type: 'text',
      text: '## Operational Distillation Results\n'
        + '\n'
        + '**Candidates Found:** 1\n'
        + '**Skills Synthesized:** 1\n'
        + '**Skills Promoted:** 0\n'
        + '\n'
        + '### Candidates\n'
        + '\n'
        + '- **Deploy** (`deploy`) — 4 observations, 2-step sequence\n'
        + '  Sequence: a → b\n'
        + '  Success rate: 75%\n'
        + '  Auto-promote: ✅ yes\n'
        + '\n'
        + '### Errors\n'
        + '\n'
        + '- one warning',
    }]);
  });

  it('uses the default caller, defaults and the empty candidate/error layout', async () => {
    const result = await handleRunOperationalDistillation({});
    expect(h.runDistillation).toHaveBeenCalledWith({
      userId: DEFAULT_USER_ID,
      minObservations: 3,
      autoSynthesize: true,
    });
    expect(result).toEqual([{
      type: 'text',
      text: '## Operational Distillation Results\n'
        + '\n'
        + '**Candidates Found:** 0\n'
        + '**Skills Synthesized:** 0\n'
        + '**Skills Promoted:** 0\n',
    }]);
  });

  it('honours a trusted caller-supplied user_id and renders ❌ auto-promote with 0% success', async () => {
    h.runDistillation.mockResolvedValue({
      candidates_found: 1,
      skills_synthesized: 0,
      skills_promoted: 0,
      candidates: [{
        ...CANDIDATE,
        observation_count: 0,
        success_count: 0,
        auto_promote: false,
      }],
      errors: [],
    });

    const result = await runWithCaller(TRUSTED, () =>
      handleRunOperationalDistillation({ user_id: 'agent-b' }),
    );

    expect(h.runDistillation).toHaveBeenCalledWith({
      userId: 'agent-b',
      minObservations: 3,
      autoSynthesize: true,
    });
    expect(result[0].text).toContain('  Success rate: 0%');
    expect(result[0].text).toContain('  Auto-promote: ❌ no');
  });

  it('rejects min_observations outside the allowed range', async () => {
    await expect(handleRunOperationalDistillation({ min_observations: 1 })).rejects.toThrow();
    expect(h.runDistillation).not.toHaveBeenCalled();
  });
});

describe('handleListSkillCandidates', () => {
  it('returns the empty message when there are no candidates', async () => {
    h.getCandidates.mockReturnValue([]);
    const result = await handleListSkillCandidates({});
    expect(result).toEqual([{
      type: 'text',
      text: 'No candidate skills found. Run `run_operational_distillation` to scan for patterns.',
    }]);
  });

  it('lists candidates with observation count, sequence and flags', async () => {
    h.getCandidates.mockReturnValue([CANDIDATE]);
    const result = await handleListSkillCandidates({});
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Candidates (1)\n'
        + '\n'
        + '- **Deploy** (`deploy`) — 4 obs — a → b\n'
        + '  Category: operational | Auto-promote: true',
    }]);
  });
});

describe('handleRecordSkillOutcome', () => {
  it('records feedback with an mcp session id and reports the new confidence', async () => {
    h.load.mockReturnValue({ metadata: SKILL_META, content: '' });
    const result = await runWithCaller(TRUSTED, () =>
      handleRecordSkillOutcome({
        skill_name: 'deploy-app',
        outcome: 'success',
        notes: 'great',
        task_description: 'deploy',
      }),
    );
    expect(h.recordFeedback).toHaveBeenCalledTimes(1);
    const [skillName, sessionId, outcome, notes, taskDescription] = h.recordFeedback.mock.calls[0];
    expect(skillName).toBe('deploy-app');
    expect(sessionId).toMatch(/^mcp:\d+$/);
    expect(outcome).toBe('success');
    expect(notes).toBe('great');
    expect(taskDescription).toBe('deploy');
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Outcome recorded for `deploy-app`: **success**\n'
        + '\n'
        + '**New confidence:** 87%\n'
        + '\n'
        + 'Feedback is persisted to MongoDB and will inform future skill refinement.',
    }]);
  });

  it('renders ? when the skill cannot be re-loaded', async () => {
    h.load.mockReturnValue(null);
    const result = await runWithCaller(TRUSTED, () =>
      handleRecordSkillOutcome({ skill_name: 'ghost', outcome: 'failure' }),
    );
    expect(h.recordFeedback).toHaveBeenCalledWith('ghost', expect.any(String), 'failure', undefined, undefined);
    expect(result[0].text).toContain('**New confidence:** ?%');
  });

  it('rejects an invalid outcome via zod before recording', async () => {
    await expect(
      handleRecordSkillOutcome({ skill_name: 'deploy-app', outcome: 'maybe' }),
    ).rejects.toThrow();
    expect(h.recordFeedback).not.toHaveBeenCalled();
  });

  it('refuses an untrusted caller without recording feedback', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleRecordSkillOutcome({ skill_name: 'deploy-app', outcome: 'failure' }),
    );
    expect(h.recordFeedback).not.toHaveBeenCalled();
    expect(result[0].text).toContain('Not authorized');
  });
});

describe('handleListSkillFeedback', () => {
  it('returns the empty message with the default limit and offset', async () => {
    h.getFeedbackHistory.mockResolvedValue([]);
    const result = await handleListSkillFeedback({ skill_name: 'deploy-app' });
    expect(h.getFeedbackHistory).toHaveBeenCalledWith('deploy-app', 20, 0);
    expect(result).toEqual([{
      type: 'text',
      text: 'No feedback records found for "deploy-app".',
    }]);
  });

  it('renders markdown table rows with confidence deltas and placeholders', async () => {
    h.getFeedbackHistory.mockResolvedValue([
      {
        skill_name: 'deploy-app',
        session_id: 's1',
        outcome: 'success',
        notes: 'great',
        confidence_before: 0.5,
        confidence_after: 0.8,
        timestamp: new Date('2026-12-24T10:05:09Z'),
      },
      {
        skill_name: 'deploy-app',
        session_id: 's2',
        outcome: 'partial',
        timestamp: new Date('2026-12-24T10:00:00Z'),
      },
    ]);
    const result = await handleListSkillFeedback({
      skill_name: 'deploy-app',
      limit: 5,
      offset: 5,
    });
    expect(h.getFeedbackHistory).toHaveBeenCalledWith('deploy-app', 5, 5);
    expect(result).toEqual([{
      type: 'text',
      text: '## Skill Feedback: deploy-app\n'
        + '\n'
        + 'Showing 2 records (offset: 5):\n'
        + '\n'
        + '| Timestamp | Outcome | Confidence Δ | Notes |\n'
        + '|-----------|---------|-------------|-------|\n'
        + '| 2026-12-24 10:05:09 | success | 50% → 80% | great |\n'
        + '| 2026-12-24 10:00:00 | partial | ? | - |',
    }]);
  });

  it('rejects limit and offset outside the allowed range', async () => {
    await expect(handleListSkillFeedback({ skill_name: 'x', limit: 0 })).rejects.toThrow();
    await expect(handleListSkillFeedback({ skill_name: 'x', offset: -1 })).rejects.toThrow();
    expect(h.getFeedbackHistory).not.toHaveBeenCalled();
  });
});

describe('handleRefineSkill', () => {
  it('reports the refined path, changes and backup notice', async () => {
    h.refineSkill.mockResolvedValue({
      success: true,
      newPath: '/skills/deploy-app/SKILL.md',
      changes: 'improved steps',
    });
    const result = await runWithCaller(TRUSTED, () =>
      handleRefineSkill({ skill_name: 'deploy-app' }),
    );
    expect(h.refineSkill).toHaveBeenCalledWith('deploy-app');
    expect(result).toEqual([{
      type: 'text',
      text: '✅ Skill `deploy-app` refined successfully!\n'
        + '\n'
        + '**New path:** `/skills/deploy-app/SKILL.md`\n'
        + '**Changes:** improved steps\n'
        + '**Backup:** Original saved as SKILL.md.bak\n'
        + '\n'
        + 'Use `load_katra_skill` to view the refined content.',
    }]);
  });

  it('falls back to the default changes line when none are reported', async () => {
    h.refineSkill.mockResolvedValue({ success: true, newPath: '/skills/deploy-app/SKILL.md' });
    const result = await runWithCaller(TRUSTED, () =>
      handleRefineSkill({ skill_name: 'deploy-app' }),
    );
    expect(result[0].text).toContain('**Changes:** See refined SKILL.md for details');
  });

  it('reports the refinement failure message', async () => {
    h.refineSkill.mockResolvedValue({ success: false, error: 'not challenged' });
    const result = await runWithCaller(TRUSTED, () =>
      handleRefineSkill({ skill_name: 'deploy-app' }),
    );
    expect(result).toEqual([{ type: 'text', text: '❌ Refinement failed: not challenged' }]);
  });

  it('refuses an untrusted caller without refining', async () => {
    const result = await runWithCaller(AGENT_A, () =>
      handleRefineSkill({ skill_name: 'deploy-app' }),
    );
    expect(h.refineSkill).not.toHaveBeenCalled();
    expect(result[0].text).toContain('Not authorized');
  });
});
