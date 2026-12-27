/**
 * Security regression: skill names are validated at the MCP boundary before
 * reaching the loader / feedback / refinement services (FINDING b9f02ba1).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  load: vi.fn((_name: string) => null as any),
  search: vi.fn(() => [] as any[]),
  list: vi.fn(() => [] as any[]),
  getFeedbackHistory: vi.fn(async () => [] as any[]),
  refineSkill: vi.fn(async () => ({ success: false, error: 'unset' })),
}));

vi.mock('../../src/services/memory/skill-loader-service.js', () => ({
  SkillLoaderService: {
    get_instance: () => ({
      load: (name: string) => h.load(name),
      search: (...args: any[]) => (h.search as any)(...args),
      list: (...args: any[]) => (h.list as any)(...args),
      recordFeedback: vi.fn(),
      getActivationContext: vi.fn(),
    }),
  },
}));

vi.mock('../../src/services/processing/operational-distillation-service.js', () => ({
  OperationalDistillationService: {
    get_instance: () => ({ runDistillation: vi.fn(), getCandidates: () => [] }),
  },
}));

vi.mock('../../src/services/processing/skill-synthesis-service.js', () => ({
  SkillSynthesisService: {
    get_instance: () => ({ synthesizeFromDescription: vi.fn() }),
  },
}));

vi.mock('../../src/services/processing/skill-refinement-service.js', () => ({
  SkillRefinementService: {
    get_instance: () => ({
      getFeedbackHistory: (name: string, limit?: number, offset?: number) =>
        h.getFeedbackHistory(name, limit, offset),
      refineSkill: (name: string) => h.refineSkill(name),
    }),
  },
}));

import {
  handleLoadKatraSkill,
  handleGetSkillFeedback,
  handleListSkillFeedback,
  handleRecordSkillOutcome,
  handleRefineSkill,
} from '../../src/services/orchestration/mcp-skill-tools-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';

const TRUSTED = { user_id: 'operator', trusted: true };

beforeEach(() => {
  vi.clearAllMocks();
  h.load.mockReturnValue(null);
  h.getFeedbackHistory.mockResolvedValue([]);
  h.refineSkill.mockResolvedValue({ success: false, error: 'unset' });
});

describe('MCP skill tools — skill name validation', () => {
  const badNames = [
    '../../../../etc/passwd',
    '..',
    'foo/bar',
    'foo\\bar',
    '.*',
    'UPPER-CASE',
    'has space',
    'a'.repeat(65),
    '',
  ];

  it('handleLoadKatraSkill rejects path traversal / malformed names before loading', async () => {
    for (const name of badNames) {
      await expect(handleLoadKatraSkill({ name })).rejects.toThrow();
    }
    expect(h.load).not.toHaveBeenCalled();
  });

  it('handleLoadKatraSkill accepts a valid kebab-case skill name', async () => {
    const result = await handleLoadKatraSkill({ name: 'deploy-app' });
    expect(result[0].text).toContain('not found');
    expect(h.load).toHaveBeenCalledWith('deploy-app');
  });

  it('feedback and refinement handlers reject traversal names before service calls', async () => {
    for (const name of ['../../secret', 'a/b', 'x'.repeat(65)]) {
      await expect(handleGetSkillFeedback({ skill_name: name })).rejects.toThrow();
      await expect(handleListSkillFeedback({ skill_name: name })).rejects.toThrow();
      await expect(
        runWithCaller(TRUSTED, () =>
          handleRecordSkillOutcome({ skill_name: name, outcome: 'success' }),
        ),
      ).rejects.toThrow();
      await expect(
        runWithCaller(TRUSTED, () => handleRefineSkill({ skill_name: name })),
      ).rejects.toThrow();
    }
    expect(h.load).not.toHaveBeenCalled();
    expect(h.getFeedbackHistory).not.toHaveBeenCalled();
    expect(h.refineSkill).not.toHaveBeenCalled();
  });
});
