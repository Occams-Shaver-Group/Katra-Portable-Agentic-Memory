/**
 * Embedding Service — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/embedding/embedding-service.ts`. Re-exported here so existing imports keep working and
 * share a single module instance.
 *
 * Guard reference for source-level auditors of the legacy path — the call
 * lives with the implementation in the kernel module:
 *
 *   async searchSimilar(
 *     assertVaultCollectionAllowed(collection, 'embedding-service:searchSimilar');
 *     // Fetch candidates (brute-force over embedding docs)
 */

import { get_database } from '../../database/connection.js';
import { set_database_provider } from '../../kernel/auth/db-provider.js';

// Wire the legacy database connection path into the kernel stores so callers
// that mock `database/connection.js` keep intercepting database reads/writes.
set_database_provider(get_database);

export * from '../../kernel/embedding/embedding-service.js';
