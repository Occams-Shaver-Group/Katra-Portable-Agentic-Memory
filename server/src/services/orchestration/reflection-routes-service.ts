/**
 * F2.9: reflection-routes service — handler logic extracted out of
 * `routes/reflection-routes.ts`.
 *
 * `routes/reflection-routes.ts` is now a thin Hono adapter: it keeps the
 * rate-limiter + auth middleware block, parses params/query, calls one of the
 * functions below and returns the `{ status, body }` envelope unchanged.
 *
 * Every read is resolved to the CALLER's user_id (getCaller()) so each machine
 * sees only its own journals, reflections, insights, and unresolved threads.
 *
 * Endpoint → service function mapping:
 *
 *   GET /journal                    → getJournal(query)
 *   GET /journal/latest             → getLatestJournal(query)
 *   GET /emotional-context/:entity  → getEmotionalContext(entity)
 *   GET /insights                   → getInsights(query)
 *   GET /unresolved                 → getUnresolvedThreads()
 *   GET /arc/:entity                → getReflectionArc(entity, query)
 *   GET /nodes                      → getAllReflectionNodes()
 */
import { ReflectionStore } from '../../services/infrastructure/reflection-store.js';
import { getCaller } from '../../utils/caller-identity.js';

/** Result envelope returned by every service function (status + response body). */
export interface ReflectionRouteResult<T = any> {
  status: number;
  body: T;
}

export type ReflectionRouteQuery = Record<string, string | undefined>;

const reply = <T = any>(body: T, status = 200): ReflectionRouteResult<T> => ({ status, body });

const store = ReflectionStore.get_instance();

/**
 * GET /api/v1/reflection/journal
 */
export async function getJournal(query: ReflectionRouteQuery = {}): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const periodType = query.period_type;
    const limit = Math.min(parseInt(query.limit || '10'), 100);
    const from = query.from ? new Date(query.from) : undefined;
    const to = query.to ? new Date(query.to) : undefined;

    const journals = await store.getJournals(userId, { periodType, limit, from, to });
    return reply({ success: true, count: journals.length, journals });
  } catch (error: any) {
    console.error('Error retrieving journals:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/journal/latest
 * Get the most recent journal entry.
 */
export async function getLatestJournal(query: ReflectionRouteQuery = {}): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const periodType = query.period_type || 'daily';
    const journal = await store.getLatestJournal(userId, periodType);
    return reply({ success: true, journal });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/emotional-context/:entity
 * Get emotional/reflective context for an entity.
 */
export async function getEmotionalContext(entityName: string): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const context = await store.getEmotionalContext(userId, entityName);
    return reply({ success: true, ...context });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/insights
 * Query philosophical insights.
 */
export async function getInsights(query: ReflectionRouteQuery = {}): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const domain = query.domain;
    const status = query.status;
    const limit = Math.min(parseInt(query.limit || '10'), 100);

    const insights = await store.getInsights(userId, { domain, status, limit });
    return reply({ success: true, count: insights.length, insights });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/unresolved
 * Get currently unresolved threads.
 */
export async function getUnresolvedThreads(): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const threads = await store.getUnresolvedThreads(userId);
    return reply({ success: true, count: threads.length, threads });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/arc/:entity
 * Trace emotional trajectory for an entity over time.
 */
export async function getReflectionArc(entityName: string, query: ReflectionRouteQuery = {}): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const limit = Math.min(parseInt(query.limit || '10'), 100);

    const arc = await store.getReflectionArc(userId, entityName, limit);
    return reply({ success: true, entity: entityName, points: arc.length, arc });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}

/**
 * GET /api/v1/reflection/nodes
 * Get all reflection nodes (entities with emotional signatures).
 */
export async function getAllReflectionNodes(): Promise<ReflectionRouteResult> {
  try {
    const userId = getCaller().user_id;
    const nodes = await store.getAllReflectionNodes(userId);
    return reply({ success: true, count: nodes.length, nodes });
  } catch (error: any) {
    console.error('Reflection route error:', error.message);
    return reply({ success: false, error: 'Internal server error' }, 500);
  }
}
