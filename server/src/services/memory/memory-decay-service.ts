/**
 * Memory Decay Service
 *
 * Implements power-law decay (S(t) = a * t^(-d)), retrieval-strength tracking,
 * and spaced repetition boosting for all memory types.
 */

import { get_database, is_database_connected } from '../../database/connection.js';
import {
  DEFAULT_DECAY_CONFIGS,
  SPACED_REPETITION_INTERVALS_DAYS,
  DEFAULT_REINFORCEMENT_FACTOR,
} from '../../types/memory.js';
import type { DecayStats, DecayConfig } from '../../types/memory.js';
import { tryAcquireLease, releaseLease } from '../../kernel/scheduler/leader-lease.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DECAY_MAINTENANCE_LEASE_KEY = 'katra:decay-maintenance';
const DECAY_MAINTENANCE_LEASE_TTL_SECONDS = 600;
const DEFAULT_DECAY_MAINTENANCE_INTERVAL_MS = 6 * 60 * 60 * 1000;

export interface DecayMaintenanceCandidate {
  collection: 'episodic_events' | 'semantic_facts';
  id: string;                 // doc.id ?? String(doc._id)
  memoryType: 'episodic' | 'semantic';
  strength: number;           // computeRetrievalStrength(...) rounded to 4 decimals
  accessCount: number;
  ageDays: number;            // days since last access (min 1), 2 decimals
}

export interface DecayMaintenanceReport {
  ran: boolean;
  reason?: string;            // 'database_disconnected' | 'lease_held' | 'disabled'
  scanned: number;
  updated: number;
  weakest: DecayMaintenanceCandidate[];
  generated_at: string;       // ISO
}

function to_date_or_null(value: any): Date | null {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value : new Date(value);
}

export class MemoryDecayService {
  private static instance: MemoryDecayService;
  private maintenanceRunning = false;
  private decayMaintenanceInterval: NodeJS.Timeout | null = null;

  private constructor() {}

  static get_instance(): MemoryDecayService {
    if (!MemoryDecayService.instance) {
      MemoryDecayService.instance = new MemoryDecayService();
    }
    return MemoryDecayService.instance;
  }

  getConfig(memoryType: string): DecayConfig {
    const config = DEFAULT_DECAY_CONFIGS[memoryType];
    if (!config) {
      return { memoryType, decayExponent: 0.3, initialStrength: 1.0 };
    }
    return config;
  }

  computeRetrievalStrength(
    memoryType: string,
    createdAt: Date,
    lastAccessedAt: Date | null,
    accessCount: number,
    emotionalArousal?: number,
    decayResistant?: boolean
  ): number {
    const config = this.getConfig(memoryType);
    const lastAccess = lastAccessedAt || createdAt;
    const t = Math.max(1, (Date.now() - lastAccess.getTime()) / DAY_MS);
    const a = config.initialStrength;
    let d = config.decayExponent;

    // ── Emotional modulation of decay ──────────────────────────
    // High-arousal events resist forgetting (amygdala modulation)
    if (decayResistant) {
      d *= 0.3;  // 70% slower decay for emotionally charged events
    } else if (emotionalArousal !== undefined && emotionalArousal > 0.6) {
      d *= 0.5;  // 50% slower decay for high-arousal events
    } else if (emotionalArousal !== undefined && emotionalArousal < 0.2) {
      d *= 1.5;  // 50% faster decay for low-arousal (boring) events
    }

    let strength = a * Math.pow(t, -d);

    if (accessCount > 0) {
      strength = Math.min(1.0, strength * (1 + 0.01 * Math.log(accessCount + 1)));
    }

    return Math.max(0, Math.min(1.0, strength));
  }

  boostOnRecall(
    memoryType: string,
    currentStrength: number,
    accessCount: number
  ): { newStrength: number; newDecayExponent: number } {
    const config = this.getConfig(memoryType);
    const newAccessCount = accessCount + 1;

    const newStrength = Math.min(1.0, config.initialStrength);
    const newDecayExponent = config.decayExponent * Math.pow(DEFAULT_REINFORCEMENT_FACTOR, Math.min(newAccessCount, 10));

    return { newStrength, newDecayExponent };
  }

  getCurrentInterval(accessCount: number): number {
    if (accessCount <= 0) return 1;
    const idx = Math.min(accessCount - 1, SPACED_REPETITION_INTERVALS_DAYS.length - 1);
    return SPACED_REPETITION_INTERVALS_DAYS[idx];
  }

  async getDecayStats(userId: string): Promise<DecayStats[]> {
    const db = get_database();
    const stats: DecayStats[] = [];

    const collections = [
      { name: 'episodic_events', type: 'episodic' },
      { name: 'semantic_facts', type: 'semantic' },
      { name: 'knowledge_relationships', type: 'knowledge' },
    ];

    for (const { name, type } of collections) {
      try {
        const memories = await db.collection(name)
          .find({ user_id: userId })
          .sort({ timestamp: -1, created_at: -1 } as any)
          .limit(1000)
          .toArray();

        if (memories.length === 0) {
          stats.push({
            memoryType: type,
            totalMemories: 0,
            averageStrength: 0,
            minStrength: 0,
            maxStrength: 0,
            decayedCount: 0,
            reinforcedCount: 0,
          });
          continue;
        }

        // Compute real-time decay strengths instead of reading stale cached values
        const strengths: number[] = [];
        let decayedCount = 0;
        let reinforcedCount = 0;

        for (const m of memories) {
          const createdAt = m.created_at || m.timestamp || new Date();
          const lastAccessedAt = m.last_accessed_at || m.last_accessed
            || m.metadata?.last_accessed_at || null;
          const accessCount = m.access_count || m.metadata?.access_count || 0;

          const strength = this.computeRetrievalStrength(
            type, createdAt, lastAccessedAt, accessCount
          );
          strengths.push(strength);

          if (strength < 0.3) decayedCount++;
          if (accessCount > 1) reinforcedCount++;
        }

        const avg = strengths.reduce((a: number, b: number) => a + b, 0) / strengths.length;

        stats.push({
          memoryType: type,
          totalMemories: memories.length,
          averageStrength: parseFloat(avg.toFixed(4)),
          minStrength: parseFloat(Math.min(...strengths).toFixed(4)),
          maxStrength: parseFloat(Math.max(...strengths).toFixed(4)),
          decayedCount,
          reinforcedCount,
        });
      } catch {
        stats.push({
          memoryType: type,
          totalMemories: 0,
          averageStrength: 0,
          minStrength: 0,
          maxStrength: 0,
          decayedCount: 0,
          reinforcedCount: 0,
        });
      }
    }

    return stats;
  }

  /**
   * Ranked decay maintenance: recompute retrieval strength from timestamps and
   * access counts, persist stale strengths, and report the weakest memories.
   */
  async runMaintenance(options: {
    limit?: number;
    weakest?: number;
    dryRun?: boolean;
    now?: Date;
  } = {}): Promise<DecayMaintenanceReport> {
    const now = options.now ?? new Date();
    const limit = options.limit ?? 1000;
    const weakestLimit = options.weakest ?? 10;
    const dryRun = options.dryRun ?? false;

    const disconnected = (): DecayMaintenanceReport => ({
      ran: false,
      reason: 'database_disconnected',
      scanned: 0,
      updated: 0,
      weakest: [],
      generated_at: now.toISOString(),
    });

    if (!is_database_connected()) {
      return disconnected();
    }

    let db;
    try {
      db = get_database();
    } catch {
      return disconnected();
    }

    const collections: Array<{
      name: 'episodic_events' | 'semantic_facts';
      type: 'episodic' | 'semantic';
    }> = [
      { name: 'episodic_events', type: 'episodic' },
      { name: 'semantic_facts', type: 'semantic' },
    ];

    let scanned = 0;
    let updated = 0;
    const candidates: DecayMaintenanceCandidate[] = [];

    for (const { name, type } of collections) {
      let docs: any[];
      try {
        docs = await db.collection(name)
          .find({})
          .sort({ timestamp: -1, created_at: -1 } as any)
          .limit(limit)
          .toArray();
      } catch (err) {
        console.warn(
          `⚠️ decay maintenance scan failed for ${name}:`,
          err instanceof Error ? err.message : err
        );
        continue;
      }

      for (const doc of docs) {
        scanned++;

        const createdAt = to_date_or_null(doc.created_at)
          || to_date_or_null(doc.timestamp)
          || now;
        const lastAccessedAt = to_date_or_null(doc.last_accessed_at)
          || to_date_or_null(doc.last_accessed)
          || to_date_or_null(doc.metadata?.last_accessed_at)
          || to_date_or_null(doc.metadata?.last_accessed)
          || null;
        const accessCount = doc.access_count ?? doc.metadata?.access_count ?? 0;

        const strength = this.computeRetrievalStrength(type, createdAt, lastAccessedAt, accessCount);
        const rounded4 = parseFloat(strength.toFixed(4));

        const lastAccess = lastAccessedAt || createdAt;
        const ageDays = parseFloat(
          Math.max(1, (now.getTime() - lastAccess.getTime()) / DAY_MS).toFixed(2)
        );

        candidates.push({
          collection: name,
          id: doc.id ?? String(doc._id),
          memoryType: type,
          strength: rounded4,
          accessCount,
          ageDays,
        });

        if (dryRun) continue;

        const stored = doc.retrieval_strength;
        const needsUpdate = typeof stored !== 'number'
          || Number.isNaN(stored)
          || Math.abs(stored - rounded4) > 0.001;

        if (needsUpdate) {
          try {
            await db.collection(name).updateOne(
              { _id: doc._id },
              {
                $set: {
                  retrieval_strength: rounded4,
                  last_decay_maintenance_at: now,
                },
              }
            );
            updated++;
          } catch (err) {
            console.warn(
              `⚠️ decay maintenance update failed for ${name}:${doc.id ?? doc._id}:`,
              err instanceof Error ? err.message : err
            );
          }
        }
      }
    }

    const weakest = [...candidates]
      .sort((a, b) => a.strength - b.strength)
      .slice(0, weakestLimit);

    return {
      ran: true,
      scanned,
      updated,
      weakest,
      generated_at: now.toISOString(),
    };
  }

  /**
   * One lease-guarded maintenance cycle, safe to call from a scheduled loop on
   * every process.
   */
  async runScheduledMaintenance(): Promise<DecayMaintenanceReport | null> {
    if (this.maintenanceRunning) return null;
    this.maintenanceRunning = true;

    let leaseToken: string | null = null;

    try {
      const lease = await tryAcquireLease(
        DECAY_MAINTENANCE_LEASE_KEY,
        DECAY_MAINTENANCE_LEASE_TTL_SECONDS
      );

      if (!lease.acquired) {
        if (lease.reason === 'held') {
          console.log('⏭️ decay maintenance skipped — lease held by another instance');
          return null;
        }
        console.warn('⚠️ decay maintenance lease unavailable — proceeding without lease');
      } else {
        leaseToken = lease.token;
      }

      const report = await this.runMaintenance();
      console.log(
        `🧹 decay maintenance: scanned=${report.scanned} updated=${report.updated} weakest=${report.weakest.length}`
      );
      return report;
    } catch (err) {
      console.error(
        '❌ decay maintenance failed:',
        err instanceof Error ? err.message : err
      );
      return null;
    } finally {
      if (leaseToken) {
        try {
          await releaseLease(DECAY_MAINTENANCE_LEASE_KEY, leaseToken);
        } catch {
          // Best-effort release; the lease TTL will expire it.
        }
      }
      this.maintenanceRunning = false;
    }
  }

  /**
   * Start the scheduled decay maintenance cycle. Disabled via
   * KATRA_DISABLE_DECAY_MAINTENANCE=1|true or a non-positive interval.
   */
  startDecayMaintenance(intervalMs?: number): void {
    const disabledFlag = process.env.KATRA_DISABLE_DECAY_MAINTENANCE;
    if (disabledFlag === '1' || disabledFlag === 'true') {
      console.log('⏸️ decay maintenance disabled');
      return;
    }

    if (this.decayMaintenanceInterval) return;

    let interval = intervalMs;
    if (interval === undefined) {
      const envInterval = Number(process.env.KATRA_DECAY_MAINTENANCE_INTERVAL_MS);
      interval = Number.isFinite(envInterval) && envInterval > 0
        ? envInterval
        : DEFAULT_DECAY_MAINTENANCE_INTERVAL_MS;
    }

    if (!Number.isFinite(interval) || interval <= 0) {
      console.log('⏸️ decay maintenance disabled');
      return;
    }

    console.log(`🧹 Starting decay maintenance (interval: ${interval}ms)`);
    void this.runScheduledMaintenance();
    this.decayMaintenanceInterval = setInterval(() => {
      void this.runScheduledMaintenance();
    }, interval);
  }

  /**
   * Stop the scheduled decay maintenance cycle.
   */
  stopDecayMaintenance(): void {
    if (this.decayMaintenanceInterval) {
      clearInterval(this.decayMaintenanceInterval);
      this.decayMaintenanceInterval = null;
    }
  }
}
