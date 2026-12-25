/**
 * Consolidation Output Bus — typed pub/sub for MemoryConsolidator results.
 *
 * After each consolidation cycle, this bus receives the typed
 * ConsolidationProfile and fans it out to every registered subscriber. The
 * side effects (MotivationalEngine drive update, semantic-fact summary write,
 * EmotionalContextService updates) live in the subscribers, registered at
 * boot by the composition root.
 *
 * Design: Singleton, following the pattern of EmbeddingService / ReflectionStore.
 */

import type { UserMemoryProfile } from '../memory/memory-consolidator.js';

export interface SleepConsolidationMeta {
  period: 'daily' | 'weekly' | 'monthly';
  narrative: string;
  emotionalArcs?: unknown;
}

export type ConsolidationProfile = UserMemoryProfile & {
  __sleep_consolidation?: SleepConsolidationMeta;
};

export type ConsolidationCallback = (profile: ConsolidationProfile) => void | Promise<void>;

export class ConsolidationOutputBus {
  private static instance: ConsolidationOutputBus;
  private subscribers: ConsolidationCallback[] = [];
  private lastProfile: ConsolidationProfile | null = null;
  private lastRun: Date | null = null;

  private constructor() {}

  static get_instance(): ConsolidationOutputBus {
    if (!ConsolidationOutputBus.instance) {
      ConsolidationOutputBus.instance = new ConsolidationOutputBus();
    }
    return ConsolidationOutputBus.instance;
  }

  /** Register a callback to be invoked after each consolidation cycle. */
  onConsolidationComplete(callback: ConsolidationCallback): void {
    this.subscribers.push(callback);
  }

  /** Number of registered subscribers (diagnostics / tests). */
  subscriberCount(): number {
    return this.subscribers.length;
  }

  /**
   * Publish a consolidation result. This is the primary entry point,
   * called by MemoryConsolidator after buildUserMemoryProfile completes and
   * by SleepConsolidationService after a reflection is stored.
   */
  async publish(profile: ConsolidationProfile): Promise<void> {
    this.lastProfile = profile;
    this.lastRun = new Date();

    // Notify subscribers in registration order. A failing subscriber must
    // never reject publish or stop the remaining subscribers.
    for (const subscriber of this.subscribers) {
      try {
        await subscriber(profile);
      } catch (err) {
        console.error('[ConsolidationOutputBus] subscriber error:', err);
      }
    }
  }

  /** Get the most recent consolidation profile (or null if never run). */
  getLastProfile(): ConsolidationProfile | null {
    return this.lastProfile;
  }

  /** Get the timestamp of the last consolidation run. */
  getLastRun(): Date | null {
    return this.lastRun;
  }
}

export const consolidationOutputBus = ConsolidationOutputBus.get_instance();
