/**
 * Asset Memory Service — compatibility facade.
 *
 * The implementation lives in the kernel storage area
 * (`src/kernel/storage/asset-memory-service.ts`) so REST routes can call it
 * without a forbidden `routes -> memory` boundary violation. Re-exported here
 * as the memory-domain entry point.
 */

export * from '../../kernel/storage/asset-memory-service.js';
