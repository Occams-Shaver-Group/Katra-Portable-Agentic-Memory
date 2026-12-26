/**
 * Scheduler Registry — kernel-owned loop registration and lifecycle.
 *
 * Loops are registered once at startup and owned by the registry instead of
 * being started and stopped ad hoc from the entry point. Start is ordered
 * (registration order), idempotent, and honours per-loop `enabled` predicates
 * plus the global `KATRA_DISABLE_SCHEDULERS` kill switch. Stop is idempotent,
 * awaits async stop hooks, and still stops running loops when the kill switch
 * is set.
 *
 * Leader election (opt-in): passing `leaderLease` to startRegisteredLoops makes
 * only the replica that acquires the Redis lease start the loops. A held lease
 * or an unavailable Redis starts nothing (fail-closed); leadership is renewed
 * on an interval and losing it stops every started loop. Without `leaderLease`
 * behaviour is unchanged.
 */

import {
  tryAcquireLease,
  renewLease,
  releaseLease,
  DEFAULT_LEASE_TTL_SECONDS,
} from './leader-lease.js';

export interface ScheduledLoop {
  name: string;
  start: () => void | Promise<void>;
  stop: () => void | Promise<void>;
  enabled?: () => boolean;
}

export interface LeaderLeaseOptions {
  /** Redis key for the single scheduler leader lease. */
  key: string;
  /** Lease TTL in seconds. Default DEFAULT_LEASE_TTL_SECONDS (600). */
  ttlSeconds?: number;
  /** Renewal tick in milliseconds. Default Math.max(1000, Math.floor((ttlSeconds * 1000) / 3)). */
  renewalMs?: number;
  /** Standby re-acquire tick in milliseconds. Default Math.max(1000, Math.min(15000, Math.floor((ttlSeconds * 1000) / 3))). */
  retryMs?: number;
}

export interface LeaderLeaseStatus {
  configured: boolean;
  key: string | null;
  held: boolean;
  reason: 'acquired' | 'held' | 'unavailable' | 'released' | 'lost' | null;
}

interface LoopEntry {
  loop: ScheduledLoop;
  started: boolean;
  starting: boolean;
}

interface LeaderLeaseState {
  configured: boolean;
  key: string | null;
  held: boolean;
  reason: LeaderLeaseStatus['reason'];
  token: string | null;
  ttlSeconds: number;
  renewalTimer: NodeJS.Timeout | null;
  retryTimer: NodeJS.Timeout | null;
}

const loops = new Map<string, LoopEntry>();
let startInFlight: Promise<void> | null = null;
let stopInFlight: Promise<void> | null = null;

const leaderState: LeaderLeaseState = {
  configured: false,
  key: null,
  held: false,
  reason: null,
  token: null,
  ttlSeconds: DEFAULT_LEASE_TTL_SECONDS,
  renewalTimer: null,
  retryTimer: null,
};

function schedulersDisabled(): boolean {
  const value = process.env.KATRA_DISABLE_SCHEDULERS;
  return value === '1' || value === 'true';
}

/** Current leader-lease status (unconfigured unless a lease was requested). */
export function getLeaderLeaseStatus(): LeaderLeaseStatus {
  return {
    configured: leaderState.configured,
    key: leaderState.key,
    held: leaderState.held,
    reason: leaderState.reason,
  };
}

function clearRenewalTimer(): void {
  if (leaderState.renewalTimer) {
    clearInterval(leaderState.renewalTimer);
    leaderState.renewalTimer = null;
  }
}

function clearRetryTimer(): void {
  if (leaderState.retryTimer) {
    clearInterval(leaderState.retryTimer);
    leaderState.retryTimer = null;
  }
}

/**
 * A replica that does not hold the lease (another replica leads, or Redis was
 * unavailable at start) re-attempts the acquire on this tick, so a standby
 * takes over after the leader dies and its lease expires — no process restart
 * needed. Cleared when the lease is acquired, on stop and on clear.
 */
function armRetry(leaderLease: LeaderLeaseOptions, ttlSeconds: number): void {
  if (leaderState.retryTimer) return;
  const intervalMs =
    leaderLease.retryMs ??
    Math.max(1000, Math.min(15000, Math.floor((ttlSeconds * 1000) / 3)));
  leaderState.retryTimer = setInterval(() => {
    if (leaderState.held) return;
    void startRegisteredLoops({ leaderLease }).catch(() => {
      /* acquire failures are recorded in status; never throw from a timer */
    });
  }, intervalMs);
}

function armRenewal(
  key: string,
  token: string,
  ttlSeconds: number,
  renewalMs?: number,
): void {
  clearRenewalTimer();
  const intervalMs = renewalMs ?? Math.max(1000, Math.floor((ttlSeconds * 1000) / 3));
  leaderState.renewalTimer = setInterval(() => {
    // A stale tick from a lease we no longer own must not touch Redis.
    if (leaderState.token !== token) return;
    void (async () => {
      const renewed = await renewLease(key, token, ttlSeconds);
      if (renewed) return;
      // Ignore a late answer if ownership was already dropped or replaced.
      if (leaderState.token !== token) return;
      clearRenewalTimer();
      leaderState.token = null;
      leaderState.held = false;
      leaderState.reason = 'lost';
      await stopLoops();
    })();
  }, intervalMs);
}

/**
 * Register a loop. Registration order is preserved and is the order loops are
 * started. Registering an existing name replaces its definition.
 */
export function registerLoop(loop: ScheduledLoop): void {
  loops.set(loop.name, { loop, started: false, starting: false });
}

async function startLoops(): Promise<Record<string, boolean>> {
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

async function stopLoops(): Promise<void> {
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

/**
 * Start every registered loop whose `enabled` predicate passes (default true),
 * in registration order. Idempotent: loops already started are skipped.
 *
 * With `KATRA_DISABLE_SCHEDULERS` set to `'1'` or `'true'`, nothing starts and
 * no leader lease is requested.
 *
 * With `leaderLease`, only the replica that acquires the lease starts loops;
 * a held lease or unavailable Redis starts nothing (fail-closed).
 * Returns the current name → started status map.
 */
export async function startRegisteredLoops(opts?: {
  leaderLease?: LeaderLeaseOptions;
}): Promise<Record<string, boolean>> {
  if (schedulersDisabled()) {
    console.log('⏸️ Schedulers disabled via KATRA_DISABLE_SCHEDULERS');
    return getLoopStatus();
  }

  const leaderLease = opts?.leaderLease;
  if (!leaderLease) {
    return startLoops();
  }

  if (leaderState.held) {
    return getLoopStatus();
  }

  const ttlSeconds = leaderLease.ttlSeconds ?? DEFAULT_LEASE_TTL_SECONDS;
  const lease = await tryAcquireLease(leaderLease.key, ttlSeconds);
  if (!lease.acquired) {
    // A concurrent start in this process may have won the lease while our
    // acquire was in flight — never clobber a held status.
    if (leaderState.held) {
      return getLoopStatus();
    }
    leaderState.configured = true;
    leaderState.key = leaderLease.key;
    leaderState.held = false;
    leaderState.reason = lease.reason;
    armRetry(leaderLease, ttlSeconds);
    return getLoopStatus();
  }

  clearRetryTimer();
  leaderState.configured = true;
  leaderState.key = leaderLease.key;
  leaderState.held = true;
  leaderState.reason = 'acquired';
  leaderState.token = lease.token;
  leaderState.ttlSeconds = ttlSeconds;
  armRenewal(leaderLease.key, lease.token, ttlSeconds, leaderLease.renewalMs);

  return startLoops();
}

/**
 * Stop every started loop, awaiting async stop hooks. Idempotent, and still
 * stops running loops when the global kill switch is set.
 *
 * If a leader lease was configured, the renewal timer is cleared, any held
 * lease is released with its token, and status reports `released`.
 */
export async function stopRegisteredLoops(): Promise<void> {
  clearRenewalTimer();
  clearRetryTimer();
  const token = leaderState.token;
  const key = leaderState.key;
  leaderState.token = null;

  await stopLoops();

  if (token && key) {
    await releaseLease(key, token);
  }
  if (leaderState.configured) {
    leaderState.held = false;
    leaderState.reason = 'released';
  }
}

/** Current loop status: registered loop name → started boolean. */
export function getLoopStatus(): Record<string, boolean> {
  const status: Record<string, boolean> = {};
  for (const [name, entry] of loops) {
    status[name] = entry.started;
  }
  return status;
}

/** Clear all registered loops, their state, and any leader-lease state (tests). */
export function clearRegisteredLoops(): void {
  clearRenewalTimer();
  clearRetryTimer();
  leaderState.configured = false;
  leaderState.key = null;
  leaderState.held = false;
  leaderState.reason = null;
  leaderState.token = null;
  leaderState.ttlSeconds = DEFAULT_LEASE_TTL_SECONDS;
  loops.clear();
}
