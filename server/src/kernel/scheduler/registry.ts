/**
 * Scheduler Registry — kernel-owned loop registration and lifecycle.
 *
 * Loops are registered once at startup and owned by the registry instead of
 * being started and stopped ad hoc from the entry point. Start is ordered
 * (registration order), idempotent, and honours per-loop `enabled` predicates
 * plus the global `KATRA_DISABLE_SCHEDULERS` kill switch. Stop is idempotent,
 * awaits async stop hooks, and still stops running loops when the kill switch
 * is set.
 */

export interface ScheduledLoop {
  name: string;
  start: () => void | Promise<void>;
  stop: () => void | Promise<void>;
  enabled?: () => boolean;
}

interface LoopEntry {
  loop: ScheduledLoop;
  started: boolean;
  starting: boolean;
}

const loops = new Map<string, LoopEntry>();
let startInFlight: Promise<void> | null = null;
let stopInFlight: Promise<void> | null = null;

function schedulersDisabled(): boolean {
  const value = process.env.KATRA_DISABLE_SCHEDULERS;
  return value === '1' || value === 'true';
}

/**
 * Register a loop. Registration order is preserved and is the order loops are
 * started. Registering an existing name replaces its definition.
 */
export function registerLoop(loop: ScheduledLoop): void {
  loops.set(loop.name, { loop, started: false, starting: false });
}

/**
 * Start every registered loop whose `enabled` predicate passes (default true),
 * in registration order. Idempotent: loops already started are skipped.
 *
 * With `KATRA_DISABLE_SCHEDULERS` set to `'1'` or `'true'`, nothing starts.
 * Returns the current name → started status map.
 */
export async function startRegisteredLoops(): Promise<Record<string, boolean>> {
  if (schedulersDisabled()) {
    console.log('⏸️ Schedulers disabled via KATRA_DISABLE_SCHEDULERS');
    return getLoopStatus();
  }

  if (!startInFlight) {
    startInFlight = (async () => {
      for (const entry of loops.values()) {
        if (entry.started || entry.starting) continue;

        let enabled = true;
        try {
          enabled = entry.loop.enabled ? entry.loop.enabled() : true;
        } catch (err) {
          console.error(`❌ Scheduler enabled() check failed for "${entry.loop.name}":`, err);
          enabled = false;
        }
        if (!enabled) continue;

        entry.starting = true;
        try {
          await entry.loop.start();
          entry.started = true;
        } catch (err) {
          console.error(`❌ Failed to start scheduled loop "${entry.loop.name}":`, err);
        } finally {
          entry.starting = false;
        }
      }
    })().finally(() => {
      startInFlight = null;
    });
  }

  await startInFlight;
  return getLoopStatus();
}

/**
 * Stop every started loop, awaiting async stop hooks. Idempotent, and still
 * stops running loops when the global kill switch is set.
 */
export async function stopRegisteredLoops(): Promise<void> {
  if (!stopInFlight) {
    stopInFlight = (async () => {
      for (const entry of loops.values()) {
        if (!entry.started) continue;
        try {
          await entry.loop.stop();
        } catch (err) {
          console.error(`❌ Failed to stop scheduled loop "${entry.loop.name}":`, err);
        } finally {
          entry.started = false;
        }
      }
    })().finally(() => {
      stopInFlight = null;
    });
  }

  await stopInFlight;
}

/** Current loop status: registered loop name → started boolean. */
export function getLoopStatus(): Record<string, boolean> {
  const status: Record<string, boolean> = {};
  for (const [name, entry] of loops) {
    status[name] = entry.started;
  }
  return status;
}

/** Clear all registered loops and their state (tests). */
export function clearRegisteredLoops(): void {
  loops.clear();
}
