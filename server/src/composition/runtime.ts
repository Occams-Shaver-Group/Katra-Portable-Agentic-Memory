/**
 * Composition root — runtime lifecycle (F1.6).
 *
 * Starts the kernel boot, registers the default scheduler loops with the
 * kernel scheduler registry and starts them through the registry. Returns a
 * shutdown handle that stops loops through the registry, flushes the
 * SelfModel procedural patterns, and closes Redis and MongoDB. Shutdown is
 * idempotent. HTTP/MCP server startup stays in the entrypoints.
 */
import { close_connection } from '../kernel/platform/connection.js';
import { close_redis_connection } from '../kernel/platform/redis-connection.js';
import {
  registerLoop,
  startRegisteredLoops,
  stopRegisteredLoops,
} from '../kernel/scheduler/registry.js';
import { BackgroundProcessor } from '../services/processing/background-processor.js';
import { SleepConsolidationService } from '../services/processing/sleep-consolidation-service.js';
import { AutonomousExecutive } from '../services/processing/autonomous-executive.js';
import { SelfModelService } from '../services/processing/self-model-service.js';
import {
  bootstrapKernel,
  type BootstrapOptions,
  type KernelBootstrapResult,
} from './bootstrap.js';

export { startRegisteredLoops, stopRegisteredLoops };

function isDisableFlagSet(name: string): boolean {
  const value = process.env[name];
  return value === '1' || value === 'true';
}

export function registerDefaultLoops(): void {
  const bgProcessor = BackgroundProcessor.get_instance();
  const sleepService = SleepConsolidationService.get_instance();
  const executive = AutonomousExecutive.get_instance();

  registerLoop({
    name: 'background-processor',
    // Existing flag semantics: only the exact string 'true' disabled it.
    enabled: () => process.env.KATRA_DISABLE_BACKGROUND_PROCESSOR !== 'true',
    start: async () => {
      // Restore ACC state from database before starting processing
      try {
        const { DecisionActionService } = await import(
          '../services/processing/decision-action-service.js'
        );
        await DecisionActionService.get_instance().restoreFromDB();
      } catch { /* non-critical */ }
      bgProcessor.start(30000); // 30 second interval
    },
    stop: () => bgProcessor.stop(),
  });

  registerLoop({
    name: 'sleep-consolidation',
    enabled: () => !isDisableFlagSet('KATRA_DISABLE_SLEEP_CONSOLIDATION'),
    start: () => {
      sleepService.schedule({
        daily:  { hour: 2, minute: 0 },            // 2:00 AM daily
        weekly: { dayOfWeek: 0, hour: 3, minute: 0 },  // Sunday 3:00 AM
        monthly:{ dayOfMonth: 1, hour: 4, minute: 0 }, // 1st of month 4:00 AM
      });
    },
    stop: () => sleepService.stop(),
  });

  registerLoop({
    name: 'autonomous-executive',
    enabled: () => !isDisableFlagSet('KATRA_DISABLE_AUTONOMOUS_EXECUTIVE'),
    start: () => executive.start(),
    stop: () => executive.stop(),
  });
}

export interface RuntimeHandle {
  (): Promise<void>;
  shutdown: () => Promise<void>;
  bootstrap: KernelBootstrapResult;
  loopStatus: Record<string, boolean>;
}

export interface RuntimeOptions extends BootstrapOptions {}

/**
 * Boot the kernel and start the default scheduler loops through the kernel
 * registry. Returns a callable shutdown handle (also exposed as `.shutdown`)
 * that is idempotent.
 */
export async function startRuntime(options: RuntimeOptions = {}): Promise<RuntimeHandle> {
  const bootstrap = await bootstrapKernel(options);

  registerDefaultLoops();
  const loopStatus = await startRegisteredLoops();

  let shutdownPromise: Promise<void> | null = null;

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        await stopRegisteredLoops();
        // ITER-4: procedural observations are batched before they reach the
        // store, so land the pending ones before the process goes away. The
        // flush never rejects and reports what did not make it, so a failed
        // shutdown flush is surfaced instead of looking like a clean exit.
        try {
          const flushed = await SelfModelService.get_instance().flushProceduralPatterns();
          if (flushed.patterns_written > 0) {
            console.log(`  Persisted ${flushed.patterns_written} pending procedural pattern(s)`);
          }
          if (flushed.errors.length > 0) {
            console.warn(
              `  ⚠️ ${flushed.errors.length} procedural pattern(s) could not be persisted before shutdown:`,
              flushed.errors,
            );
          }
        } catch (error) {
          console.error('  ⚠️ Could not flush procedural patterns on shutdown:', error);
        }
        await close_redis_connection();
        await close_connection();
      })();
    }
    return shutdownPromise;
  };

  const handle = shutdown as RuntimeHandle;
  handle.shutdown = shutdown;
  handle.bootstrap = bootstrap;
  handle.loopStatus = loopStatus;
  return handle;
}
