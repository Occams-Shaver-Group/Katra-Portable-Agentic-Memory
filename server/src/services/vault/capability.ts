/**
 * Katra Vault capability layer — compatibility shim.
 *
 * The implementation lives in the Integrations-owned vault capability layer at
 * `src/services/integration/vault/capability.ts` (F5.4 — the capability layer
 * moved out of the kernel; the dependency-free vault primitives stay in
 * `src/kernel/vault/`). Re-exported here so existing imports keep working and
 * share a single module instance.
 */

import { get_database } from '../../database/connection.js';
import { set_database_provider } from '../../kernel/auth/db-provider.js';

// Wire the legacy database connection path into the kernel stores so callers
// that mock `database/connection.js` keep intercepting database reads/writes.
set_database_provider(get_database);

export * from '../integration/vault/capability.js';
