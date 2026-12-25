// Autonomous caller for the cognition scheduler pass (F4.7 / K11).
//
// The scheduler service was only ever invoked from two MCP tool handlers, so
// `cognitive_work_items` were never ranked unless a human called a tool. This
// runner is the deterministic pass the background trigger sweep calls: it walks
// active missions, runs the scheduler's shadow pass for each, and records one
// decision per mission. It never changes real allocation (runShadowPass only
// records decisions/advisories), makes no model calls, and honours
// `schedulerMode()` — when the mode is `off` (or the kill switch is active) it
// returns before touching the database.
import type { Db } from 'mongodb';
import { COLLECTIONS } from './collections.js';
import { SchedulerService } from './scheduler-service.js';
import { schedulerMode } from './scheduler-mode.js';
import type { SchedulerMode } from '../../types/cognitive-control.js';

export interface SchedulerPassResult {
  mode: SchedulerMode;
  skipped_reason: 'mode_off' | null;
  missions_scanned: number;
  missions_ranked: number;
  decisions_recorded: number;
  errors: Array<{ mission_id: string; error: string }>;
}

export async function runCognitionSchedulerPass(
  db: Db,
  opts: { limit?: number; runner?: (missionId: string) => Promise<unknown> } = {},
): Promise<SchedulerPassResult> {
  const mode = schedulerMode();
  if (mode === 'off') {
    return {
      mode: 'off',
      skipped_reason: 'mode_off',
      missions_scanned: 0,
      missions_ranked: 0,
      decisions_recorded: 0,
      errors: [],
    };
  }

  const states = (await db
    .collection(COLLECTIONS.missionStates)
    .find({ status: 'active' }, { projection: { _id: 0, mission_id: 1 } })
    .sort({ mission_id: 1 })
    .limit(opts.limit ?? 100)
    .toArray()) as unknown as Array<{ mission_id: string }>;

  const result: SchedulerPassResult = {
    mode,
    skipped_reason: null,
    missions_scanned: states.length,
    missions_ranked: 0,
    decisions_recorded: 0,
    errors: [],
  };

  for (const state of states) {
    try {
      if (opts.runner) await opts.runner(state.mission_id);
      else await new SchedulerService(db).runShadowPass(state.mission_id);
      result.missions_ranked += 1;
      result.decisions_recorded += 1;
    } catch (err) {
      // One bad mission must not cost the pass; the failure is recorded by id.
      result.errors.push({
        mission_id: state.mission_id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}
