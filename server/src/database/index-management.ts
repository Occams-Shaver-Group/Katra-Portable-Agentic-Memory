/**
 * MongoDB index management — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/bootstrap/index-management.ts`. Re-exported here so existing
 * imports keep working and share a single module instance.
 */

export * from '../kernel/bootstrap/index-management.js';
