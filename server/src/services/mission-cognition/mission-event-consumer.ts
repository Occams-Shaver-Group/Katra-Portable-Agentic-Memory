// Mission event consumer — drains the durable outbox written by the event rail.
//
// The rail (F4.3) writes every mission event to `mission_events` and publishes
// it to an advisory Redis channel, but nothing read the durable outbox back
// (K25). This consumer drains unconsumed events oldest-first, hands
// `trigger.fired` events to an injected waker, and marks each delivered event
// consumed. Consumed events stay in the collection (only a marker is added) so
// the dashboard, which reads `mission_events` directly, still sees them.
//
// The waker is injected because mission-cognition must not import processing;
// the processing layer supplies a callback that wakes the Autonomous Executive.
// No model calls, no deletes, deterministic.
import type { Db } from 'mongodb';
import { COLLECTIONS } from './collections.js';
import type { MissionEvent } from '../../types/cognitive-control.js';

export type MissionEventWaker = (event: MissionEvent) => void | Promise<void>;

export interface MissionEventDrainResult {
  scanned: number;
  consumed: number;
  failed: number;
  errors: Array<{ event_id: string; error: string }>;
}

const DEFAULT_DRAIN_LIMIT = 100;
const MAX_DRAIN_LIMIT = 500;

export async function drainMissionEvents(
  db: Db,
  opts: { limit?: number; wake?: MissionEventWaker; now?: number } = {},
): Promise<MissionEventDrainResult> {
  const requested = opts.limit ?? DEFAULT_DRAIN_LIMIT;
  const limit = Math.min(Math.max(0, Math.floor(requested)), MAX_DRAIN_LIMIT);
  const consumedAt = new Date(opts.now ?? Date.now()).toISOString();

  const result: MissionEventDrainResult = {
    scanned: 0,
    consumed: 0,
    failed: 0,
    errors: [],
  };

  const events = (await db
    .collection(COLLECTIONS.missionEvents)
    .find({ consumed_at: { $exists: false } })
    .sort({ created_at: 1 })
    .limit(limit)
    .toArray()) as unknown as MissionEvent[];

  result.scanned = events.length;

  for (const event of events) {
    if (event.event_type === 'trigger.fired' && opts.wake) {
      try {
        await opts.wake(event);
      } catch (err) {
        // A failing waker leaves the event unconsumed so the next drain retries
        // it, and never blocks the remaining events in this batch.
        result.failed += 1;
        result.errors.push({
          event_id: event.event_id,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
    }

    await db.collection(COLLECTIONS.missionEvents).updateOne(
      { event_id: event.event_id },
      {
        $set: {
          consumed_at: consumedAt,
          consumed_by: 'mission-event-consumer',
        },
      },
    );
    result.consumed += 1;
  }

  return result;
}
