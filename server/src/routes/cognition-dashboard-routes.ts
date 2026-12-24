// Phase 7 + F2.5: read-only dashboard API for the cognitive control plane.
//
// Thin Hono adapter: parse params/query/body, resolve the caller once, call
// the read-model service and return its `{ status, body }`. All query, gate
// and response-shaping logic lives in
// `services/orchestration/cognition-dashboard-service.ts`.
//
// Contract CONTRACT-phase7.md:
//   §4.4  empty with a stated reason, never invented data — every response
//         carries `basis` fields or explicit reasons
//   §4.5  every GET is read-only: no collection is ever written on a GET path
//   §4.6  obeys the gates: respects caller authority (trusted vs client key),
//         the plane flag, the mode ladder and the kill switch — no path the
//         MCP surface refuses
//   §4.7  COGNITIVE_CONTROL_ENABLED=off -> views explicitly say so (no back door)
//   §4.8-10  baton redaction + blindness summary; no journal/reflection/emotional
//         content reachable anywhere (pinned by the privacy fixture test)
//   §4.11 every displayed number traces to a stored record; the UI states the basis
//   §4.14 custodian controls (rebuild) are trusted-only and audited
//   §4.17 no admin key required for reads — any valid key works; visibility is
//         the same as the MCP surface (trusted = all, untrusted = own/shared)
//
// Part of the no-publish branch feat/cognitive-control-local.
import { Hono } from 'hono';
import { getCaller } from '../utils/caller-identity.js';
import {
  getStatus,
  listMissions,
  getMissionOverview,
  getMissionObjectives,
  getMissionEpistemics,
  getMissionUncertainties,
  getMissionWork,
  getMissionScheduler,
  getMissionBatons,
  getMissionSkills,
  getOperations,
  getActivation,
  getExecutive,
  rebuildOperations,
} from '../services/orchestration/cognition-dashboard-service.js';

export const createCognitionDashboardRoutes = (): Hono => {
  const router = new Hono();

  // ── Status: flags + evidence gate (always reachable — the UI must be able
  //    to say "disabled" explicitly, criterion 7) ──────────────────────────
  router.get('/status', async (c) => {
    const caller = getCaller();
    const result = await getStatus(caller);
    return c.json(result.body, result.status as any);
  });

  // ── Missions list ───────────────────────────────────────────────────────
  router.get('/missions', async (c) => {
    const caller = getCaller();
    const result = await listMissions(caller);
    return c.json(result.body, result.status as any);
  });

  // ── (a) Mission overview + version timeline ────────────────────────────
  router.get('/missions/:id/overview', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionOverview(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (b) Objectives + dependency graph ───────────────────────────────────
  router.get('/missions/:id/objectives', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionObjectives(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (c) Claims / evidence / assumptions / decisions / contradictions ────
  router.get('/missions/:id/epistemics', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionEpistemics(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (d) Uncertainty register + trigger history ──────────────────────────
  router.get('/missions/:id/uncertainties', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionUncertainties(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (e) Work queue, ownership, leases, blockers ─────────────────────────
  router.get('/missions/:id/work', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionWork(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (f) Scheduler explanation + shadow comparison ───────────────────────
  router.get('/missions/:id/scheduler', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionScheduler(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (g) Baton inspector — redaction + blindness-policy summary ──────────
  router.get('/missions/:id/batons', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionBatons(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (h) Skill versions, outcomes, challenge state, canary status ────────
  router.get('/missions/:id/skills', async (c) => {
    const missionId = c.req.param('id');
    const caller = getCaller();
    const result = await getMissionSkills(missionId, caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── (i) Operations: integrity, projection lag, reconstruction ───────────
  router.get('/operations', async (c) => {
    const caller = getCaller();
    const result = await getOperations(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Activation view: mode, gate, opt-ins, ledger, counterfactuals ───────
  router.get('/activation', async (c) => {
    const caller = getCaller();
    const result = await getActivation(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Executive view: why the system is doing its current work ────────────
  router.get('/executive', async (c) => {
    const caller = getCaller();
    const result = await getExecutive(caller, c.req.query());
    return c.json(result.body, result.status as any);
  });

  // ── Custodian control: rebuild from checkpoint (trusted only, audited) ──
  router.post('/operations/rebuild', async (c) => {
    const caller = getCaller();
    const body = (await c.req.json().catch(() => ({}))) as { mission_id?: string };
    const result = await rebuildOperations(caller, body);
    return c.json(result.body, result.status as any);
  });

  return router;
};
