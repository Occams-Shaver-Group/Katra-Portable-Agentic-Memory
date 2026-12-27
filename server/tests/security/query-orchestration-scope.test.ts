/**
 * Security tests: query orchestration read-scope enforcement (F0.2 / K13)
 *
 * Every query built by buildQueryPlan (episodic, semantic, knowledge_graph and
 * asset) must carry the memory scope filter — never an unscoped query and
 * never the wrong `userId` field name.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const state = vi.hoisted(() => ({ settingsDoc: null as Record<string, unknown> | null }));

vi.mock('../../src/database/connection.js', () => ({
  get_database: () => ({
    collection: (name: string) => ({
      findOne: async () => (name === 'system_settings' ? state.settingsDoc : null),
    }),
  }),
  is_database_connected: () => true,
  connect_to_mongodb: async () => null,
  close_connection: async () => {},
}));

import { queryOrchestrationService } from '../../src/services/infrastructure/query-orchestration-service.js';
import { runWithCaller } from '../../src/kernel/auth/caller-identity.js';
import { DEFAULT_USER_ID, invalidateScopeCache } from '../../src/services/memory/memory-scope-service.js';

const ALL_TYPES_NEED = 'what is the knowledge related to entity file';
const QUERY_TYPES = ['episodic', 'semantic', 'knowledge_graph', 'asset'];

describe('query orchestration — read scope on every query', () => {
  beforeEach(() => {
    state.settingsDoc = null;
    invalidateScopeCache();
  });

  afterEach(() => {
    state.settingsDoc = null;
    invalidateScopeCache();
  });

  it('builds all four query types for an information need that spans them', async () => {
    const plan = await queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, {});
    const types = plan.queries.map((q) => q.type);
    expect(types).toEqual(expect.arrayContaining(QUERY_TYPES));
  });

  it('personal-scope default: every query carries a user_id predicate, none unscoped, no userId key', async () => {
    const plan = await queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, {});
    const byType = new Map(plan.queries.map((q) => [q.type, q]));

    for (const type of QUERY_TYPES) {
      const step = byType.get(type);
      expect(step, `expected a ${type} query`).toBeDefined();
      expect(step!.query).not.toEqual({});
      expect(step!.query.user_id).toBe(DEFAULT_USER_ID);
      expect(step!.query).not.toHaveProperty('userId');
    }
  });

  it('a trusted caller may scope every query by context.userId and preserve the session filter', async () => {
    const plan = await runWithCaller({ user_id: 'operator', trusted: true }, () =>
      queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, {
        userId: 'agent-a',
        sessionId: 'session-7',
      }),
    );
    const byType = new Map(plan.queries.map((q) => [q.type, q]));

    for (const type of QUERY_TYPES) {
      expect(byType.get(type)!.query.user_id).toBe('agent-a');
      expect(byType.get(type)!.query).not.toHaveProperty('userId');
    }

    expect(byType.get('episodic')!.query.session_id).toBe('session-7');
    expect(byType.get('episodic')!.query.user_id).toBe('agent-a');
  });

  it('an untrusted caller cannot scope queries to a supplied context.userId', async () => {
    const plan = await runWithCaller({ user_id: 'agent-a', trusted: false }, () =>
      queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, {
        userId: 'victim',
        sessionId: 'session-7',
      }),
    );
    for (const step of plan.queries) {
      expect(step.query.user_id).toBe('agent-a');
      expect(JSON.stringify(step.query)).not.toContain('victim');
    }
  });

  it('empty or non-string context.userId falls back to the default user (never unscoped)', async () => {
    for (const userId of ['', '   ', null, undefined, 42, { $ne: null }]) {
      const plan = await queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, { userId });
      expect(plan.queries.length).toBeGreaterThan(0);
      for (const step of plan.queries) {
        expect(step.query).not.toEqual({});
        expect(step.query.user_id).toBe(DEFAULT_USER_ID);
        expect(step.query).not.toHaveProperty('userId');
      }
    }
  });

  it('hybrid scope merges the shared/$or filter into every query', async () => {
    state.settingsDoc = {
      key: 'memory_scope',
      mode: 'hybrid',
      shared_id: 'team-x',
      hybrid_visible_user_ids: [],
    };
    invalidateScopeCache();

    const plan = await runWithCaller({ user_id: 'operator', trusted: true }, () =>
      queryOrchestrationService.buildQueryPlan(ALL_TYPES_NEED, { userId: 'agent-a' }),
    );
    for (const step of plan.queries) {
      expect(step.query).not.toEqual({});
      expect(step.query).not.toHaveProperty('userId');
      expect(step.query.$or).toEqual([
        { user_id: 'agent-a' },
        { shared_id: 'team-x' },
      ]);
    }
  });
});
