/**
 * Tenant context — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/tenant/tenant-context.ts`. Re-exported here so existing imports
 * keep working and share a single module instance.
 */

export * from '../kernel/tenant/tenant-context.js';
