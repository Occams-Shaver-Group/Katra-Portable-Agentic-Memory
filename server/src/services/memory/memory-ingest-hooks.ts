/**
 * Memory Access ingest-hooks port (F3.5).
 *
 * Inverts the episodic ingest path's reach into sibling service layers
 * (processing + integration). The memory block calls these hooks; the
 * composition adapter registry (`composition/adapters/memory-ports.ts`) wires
 * them to the real AffectEngine, AGMT pin client and BackgroundProcessor.
 *
 * Default is a silent no-op: `observeAffect` returns null (engine off),
 * `shouldPin` says no, `pinAffect` reports `disabled`, and the background
 * processor is not triggered.
 */

export interface AffectPinResult {
  ok: boolean;
  code?: string;
  detail?: string;
}

export interface MemoryIngestHooks {
  /** Observe content and/or read the current affect state for a user; null when the engine is off. */
  observeAffect(userId: string, content: string): Promise<any | null>;
  /** AFFECT-6: a pin records a state, not a write — skip when nothing moved. */
  shouldPin(snapshot: any): { pin: boolean };
  signatureFor(snapshot: any): unknown;
  markPinned(snapshot: any): void;
  pinAffect(externalId: string, signature: unknown, opts: { user_id?: string; shared_id?: string }): Promise<AffectPinResult>;
  /** Ask the background processor to process newly ingested events (fire-and-forget). */
  triggerBackgroundProcessing(): void;
}

const noopHooks: MemoryIngestHooks = {
  async observeAffect() { return null; },
  shouldPin() { return { pin: false }; },
  signatureFor() { return null; },
  markPinned() {},
  async pinAffect() { return { ok: false, code: 'disabled' }; },
  triggerBackgroundProcessing() {},
};

let hooks: MemoryIngestHooks = noopHooks;

export function setMemoryIngestHooks(next: MemoryIngestHooks): void {
  hooks = next;
}

export function getMemoryIngestHooks(): MemoryIngestHooks {
  return hooks;
}

export function resetMemoryIngestHooks(): void {
  hooks = noopHooks;
}
