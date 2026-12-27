/**
 * Security rescan regression tests: skill feedback query rejects NoSQL
 * operator injection in skillName and clamps pagination.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  findCalls: [] as Array<{ collection: string; filter: any }>,
  lastLimit: null as number | null,
  lastSkip: null as number | null,
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: { generateResponse: vi.fn() },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => ({
      find: (filter: any) => {
        h.findCalls.push({ collection: name, filter });
        const cursor: any = {
          sort: () => cursor,
          skip: (n: number) => {
            h.lastSkip = n;
            return cursor;
          },
          limit: (n: number) => {
            h.lastLimit = n;
            return cursor;
          },
          toArray: async () => [],
        };
        return cursor;
      },
    }),
  }),
  is_database_connected: () => true,
}));

import { SkillRefinementService } from '../../src/services/processing/skill-refinement-service.js';

const svc = SkillRefinementService.get_instance();

beforeEach(() => {
  h.findCalls = [];
  h.lastLimit = null;
  h.lastSkip = null;
});

describe('SkillRefinementService.getFeedbackHistory — input validation', () => {
  it('rejects a Mongo operator object as skillName without querying the DB', async () => {
    await expect(
      svc.getFeedbackHistory({ $ne: null } as any),
    ).rejects.toThrow(/Invalid skill name/);
    expect(h.findCalls).toHaveLength(0);
  });

  it('rejects non-slug skill names without querying the DB', async () => {
    for (const bad of ['', '   ', '../secret', 'My Skill', 'a'.repeat(65)]) {
      await expect(svc.getFeedbackHistory(bad as any)).rejects.toThrow(/Invalid skill name/);
    }
    expect(h.findCalls).toHaveLength(0);
  });

  it('queries with the validated string and clamps limit/offset', async () => {
    await svc.getFeedbackHistory('my-skill', 999999, -10);
    expect(h.findCalls).toEqual([
      { collection: 'skill_feedback', filter: { skill_name: 'my-skill' } },
    ]);
    expect(h.lastLimit).toBe(100);
    expect(h.lastSkip).toBe(0);

    h.findCalls = [];
    await svc.getFeedbackHistory('my-skill', 0, 5);
    expect(h.findCalls).toEqual([
      { collection: 'skill_feedback', filter: { skill_name: 'my-skill' } },
    ]);
    expect(h.lastLimit).toBe(1);
    expect(h.lastSkip).toBe(5);
  });
});
