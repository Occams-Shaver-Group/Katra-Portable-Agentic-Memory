/**
 * Index-provider registry (F1.2).
 *
 * Features that own indexes outside `MEMORY_SYSTEM_INDEXES` (e.g. lazily
 * created, flag-gated collections) register an index provider here so the boot
 * migration runner (`runDatabaseMigrations`) can invoke it without the kernel
 * importing service modules.
 *
 * Failures are reported, not thrown: index setup is best-effort at boot, and
 * one provider failing must never stop the others or the migration itself.
 */
import type { Db } from 'mongodb';

export type IndexProvider = (db: Db) => Promise<void>;

/**
 * Insertion-ordered registry. Re-registering an existing name REPLACES the
 * provider in place (Map.set keeps the original insertion position), so a
 * module reload or test override is idempotent by name and the run order stays
 * deterministic.
 */
const providers = new Map<string, IndexProvider>();

export function registerIndexProvider(name: string, provider: IndexProvider): void {
  providers.set(name, provider);
}

export function listRegisteredIndexProviders(): string[] {
  return [...providers.keys()];
}

export async function runRegisteredIndexProviders(
  db: Db,
): Promise<{ ran: string[]; failed: Array<{ name: string; error: string }> }> {
  const ran: string[] = [];
  const failed: Array<{ name: string; error: string }> = [];

  for (const [name, provider] of providers) {
    try {
      await provider(db);
      ran.push(name);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      failed.push({ name, error: message });
      try {
        console.error(`⚠️ Index provider "${name}" failed: ${message}`);
      } catch {
        /* logging must never break the bootstrap */
      }
    }
  }

  return { ran, failed };
}

/** Test helper: empty the registry. */
export function clearRegisteredIndexProviders(): void {
  providers.clear();
}
