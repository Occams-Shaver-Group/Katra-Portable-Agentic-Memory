/**
 * F2.6: thin Hono adapter for the read-only ITER-9 imagination dashboard API.
 *
 * Contract: CONTRACT-iter9-observability.md §C. All query, gate, scoping,
 * privacy-indicator and response-shaping logic lives in
 * `services/orchestration/imagination-dashboard-service.ts`; this module
 * parses params/query/body, resolves the caller once, calls the read model and
 * returns its `{ status, body }`.
 *
 * What this adapter still owns:
 *   - the route registrations and their literal paths (the surface contract);
 *   - the `/traces` view-level basis field declaration (values come from the
 *     service) and the `/rollout` `env_var` naming of the reported flags and
 *     kill switches (the process state itself comes from the service);
 *   - the ONE write registration `POST /experiments/observations`, mounted
 *     after every GET and delegating to `recordObservation` (the service owns
 *     the gate, caller-ownership, idempotence and audit write).
 */
import { Hono } from 'hono';
import { getCaller } from '../utils/caller-identity.js';
import {
  getOverview,
  getCycles,
  getCycleDetail,
  getTraces,
  getArchive,
  getBatons,
  getTeam,
  getMetrics,
  getExperiments,
  compareExperiments,
  recordObservation,
  getRollout,
} from '../services/orchestration/imagination-dashboard-service.js';

// Kept as literal declarations in the route module (the source-compatibility
// contract pins the paths here); the values mirror the service's constants.
export const IMAGINATION_FLAG = 'FOCUSED_IMAGINATION';
export const TEAM_FLAG = 'COGNITIVE_TEAM_ALLOCATION';
export const OBSERVATION_WRITE_PATH = '/experiments/observations';

export {
  resolveViewScope,
  resolveIdentityScope,
} from '../services/orchestration/imagination-dashboard-service.js';
export type {
  ViewScope,
  ViewScopeKind,
} from '../services/orchestration/imagination-dashboard-service.js';

export const createImaginationDashboardRoutes = (): Hono => {
  const router = new Hono();

  // ── Overview: what this identity's imagination has been doing ────────────
  router.get('/overview', async (c) => {
    const caller = getCaller();
    const result = await getOverview(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Cycles list ─────────────────────────────────────────────────────────
  router.get('/cycles', async (c) => {
    const caller = getCaller();
    const result = await getCycles(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Cycle detail: conditions + evidence, stop reason, rejections ─────────
  router.get('/cycles/:cycleId', async (c) => {
    const caller = getCaller();
    const result = await getCycleDetail(c.req.param('cycleId'), caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Traces (own only): signals + calibration + evidence counts ───────────
  router.get('/traces', async (c) => {
    const caller = getCaller();
    const result = await getTraces(caller, c.req.query());
    const body = result.body as Record<string, any>;
    if (body.basis && typeof body.basis === 'object') {
      // The view-level basis declares its house-shape fields here while the
      // values come from the read model.
      return c.json(
        {
          ...body,
          basis: {
            window: body.basis.window,
            n: body.basis.n,
            sources: body.basis.sources,
            minimum: body.basis.minimum,
            measurement: body.basis.measurement,
          },
        },
        result.status as any,
      );
    }
    return c.json(result.body, result.status as any);
  });

  // ── Archive: coverage + sanitised incumbents ─────────────────────────────
  router.get('/archive', async (c) => {
    const caller = getCaller();
    const result = await getArchive(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Batons + the promotion audit (sanitised) ─────────────────────────────
  router.get('/batons', async (c) => {
    const caller = getCaller();
    const result = await getBatons(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Team: modes, envelopes, allocation reports ───────────────────────────
  router.get('/team', async (c) => {
    const caller = getCaller();
    const result = await getTeam(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Metrics: the §7.3 set, each with its basis ───────────────────────────
  router.get('/metrics', async (c) => {
    const caller = getCaller();
    const result = await getMetrics(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Experiments: records + the comparison ────────────────────────────────
  router.get('/experiments', async (c) => {
    const caller = getCaller();
    const result = await getExperiments(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // The explicit compare route sits before the parameterised one so
  // /experiments/compare is never read as an experiment id.
  router.get('/experiments/compare', async (c) => {
    const caller = getCaller();
    const result = await compareExperiments(undefined, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  router.get('/experiments/:experimentId/compare', async (c) => {
    const caller = getCaller();
    const result = await compareExperiments(c.req.param('experimentId'), caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Rollout: flag and kill-switch state read from THIS process ───────────
  // Always reachable (like /status): the operator has to be able to see that a
  // stage is off. The flags, kill switches, stage gates, rollback commands and
  // the identity-scoped deprecation counters are derived in the service; the
  // adapter keeps the response's `env_var` naming for every reported flag and
  // kill switch (each is its own environment variable).
  router.get('/rollout', async (c) => {
    const caller = getCaller();
    const result = await getRollout(caller, c.req.query());
    const body = result.body as Record<string, any>;
    return c.json(
      {
        ...body,
        flags: (body.flags as Array<Record<string, any>>).map((flag) => ({
          name: flag.name,
          env_var: flag.name,
          stage: flag.stage,
          on: flag.on,
        })),
        kill_switches: (body.kill_switches as Array<Record<string, any>>).map((row) => ({
          name: row.name,
          env_var: row.name,
          armed: row.armed,
          forces: row.forces,
        })),
      },
      result.status as any,
    );
  });

  // ── The ONE write: an experiment observation ─────────────────────────────
  router.post(OBSERVATION_WRITE_PATH, async (c) => {
    const caller = getCaller();
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const result = await recordObservation(caller, body);
    return c.json(result.body, result.status as any);
  });

  return router;
};
