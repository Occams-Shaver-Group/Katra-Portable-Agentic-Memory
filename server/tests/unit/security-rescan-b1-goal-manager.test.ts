/**
 * Security rescan regression tests: GoalManager.decomposeGoal authorizes the
 * caller/owner and bounds goal text before any DB read or LLM spend.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const h = vi.hoisted(() => ({
  db: null as any,
  extractJson: vi.fn(),
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    extractJson: (...args: any[]) => h.extractJson(...args),
  },
}));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => h.db,
  is_database_connected: () => true,
}));

vi.mock('../../src/services/processing/decision-action-service.js', () => ({
  DecisionActionService: {
    get_instance: () => ({
      selectAction: () => ({ crossed: false, selected_action: null }),
      recordOutcome: () => {},
    }),
  },
}));

import { FakeDb } from '../helpers/fake-mongo.js';
import { GoalManager } from '../../src/services/processing/goal-manager.js';
import { runWithCaller } from '../../src/utils/caller-identity.js';

const gm = GoalManager.get_instance();
let fake: FakeDb;

beforeEach(() => {
  fake = new FakeDb();
  h.db = fake.asDb();
  h.extractJson.mockReset();
  h.extractJson.mockResolvedValue({
    subtasks: [{ id: 't1', title: 'task one', dependsOn: [], estimatedEffort: 'small' }],
  });
});

describe('GoalManager.decomposeGoal — authorization and input bounds', () => {
  it('rejects an untrusted caller decomposing a goal for another user_id before LLM/DB', async () => {
    await expect(
      runWithCaller({ user_id: 'agent-b', trusted: false }, () =>
        gm.decomposeGoal('agent-a', 'do something'),
      ),
    ).rejects.toThrow(/Not authorized/);

    expect(h.extractJson).not.toHaveBeenCalled();
    expect(fake.collection('goal_plans').docs).toHaveLength(0);
  });

  it('rejects an oversized goal text before any LLM spend', async () => {
    await expect(gm.decomposeGoal('agent-a', 'x'.repeat(4001))).rejects.toThrow(
      /maximum length/,
    );
    expect(h.extractJson).not.toHaveBeenCalled();
    expect(fake.collection('goal_plans').docs).toHaveLength(0);
  });

  it('allows an authorized caller and stores the plan under the resolved owner', async () => {
    const plan = await runWithCaller({ user_id: 'agent-a', trusted: false }, () =>
      gm.decomposeGoal('agent-a', 'ship the fix'),
    );

    expect(plan.userId).toBe('agent-a');
    expect(h.extractJson).toHaveBeenCalledTimes(1);
    expect(fake.collection('goal_plans').docs).toHaveLength(1);
    expect((fake.collection('goal_plans').docs[0] as any).userId).toBe('agent-a');
  });
});
