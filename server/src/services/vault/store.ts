/**
 * Katra Vault store layer — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/vault/store.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 *
 * Collection defaults live with the implementation in the kernel module:
 *   approvalsCollection?: string; // default 'vault_approvals' (F6)
 *   const APPROVALS_COLLECTION = 'vault_approvals';
 */

import { get_database } from '../../database/connection.js';
import { set_database_provider } from '../../kernel/auth/db-provider.js';

// Wire the legacy database connection path into the kernel stores so callers
// that mock `database/connection.js` keep intercepting database reads/writes.
set_database_provider(get_database);

export * from '../../kernel/vault/store.js';
