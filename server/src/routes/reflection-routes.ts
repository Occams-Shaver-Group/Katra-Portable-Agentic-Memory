/**
 * Reflection Routes — REST API for sleep consolidation reflections
 *
 * F2.9: thin Hono adapter. All handler logic and store access live in
 * `services/orchestration/reflection-routes-service.ts`; this module keeps
 * the rate-limiter + auth middleware and the route registrations.
 *
 * F2 (identity separation): every read is resolved to the CALLER's user_id
 * (getCaller()) instead of the process-wide DEFAULT_USER_ID, so each machine
 * sees only its own journals, reflections, insights, and unresolved threads.
 */

import { Hono, type Context } from 'hono';
import { createKatraAuthMiddleware } from '../middleware/katra-auth.js';
import { create_rate_limiter } from '../middleware/rate-limit.js';
import {
  getAllReflectionNodes,
  getEmotionalContext,
  getInsights,
  getJournal,
  getLatestJournal,
  getReflectionArc,
  getUnresolvedThreads,
  type ReflectionRouteResult,
} from '../services/orchestration/reflection-routes-service.js';

const send = (c: Context, result: ReflectionRouteResult) => c.json(result.body, result.status as any);

export const create_reflection_routes = (): Hono => {
  const router = new Hono();

  // Auth middleware + rate limiting
  router.use('*', create_rate_limiter({ keyPrefix: 'reflection', max: 60, windowMs: 60_000 }));
  router.use('*', createKatraAuthMiddleware());

  /**
   * GET /api/v1/reflection/journal
   */
  router.get('/journal', async (c) => {
    return send(c, await getJournal(c.req.query()));
  });

  /**
   * GET /api/v1/reflection/journal/latest
   * Get the most recent journal entry.
   */
  router.get('/journal/latest', async (c) => {
    return send(c, await getLatestJournal(c.req.query()));
  });

  /**
   * GET /api/v1/reflection/emotional-context/:entity
   * Get emotional/reflective context for an entity.
   */
  router.get('/emotional-context/:entity', async (c) => {
    return send(c, await getEmotionalContext(c.req.param('entity')));
  });

  /**
   * GET /api/v1/reflection/insights
   * Query philosophical insights.
   */
  router.get('/insights', async (c) => {
    return send(c, await getInsights(c.req.query()));
  });

  /**
   * GET /api/v1/reflection/unresolved
   * Get currently unresolved threads.
   */
  router.get('/unresolved', async (c) => {
    return send(c, await getUnresolvedThreads());
  });

  /**
   * GET /api/v1/reflection/arc/:entity
   * Trace emotional trajectory for an entity over time.
   */
  router.get('/arc/:entity', async (c) => {
    return send(c, await getReflectionArc(c.req.param('entity'), c.req.query()));
  });

  /**
   * GET /api/v1/reflection/nodes
   * Get all reflection nodes (entities with emotional signatures).
   */
  router.get('/nodes', async (c) => {
    return send(c, await getAllReflectionNodes());
  });

  return router;
};
