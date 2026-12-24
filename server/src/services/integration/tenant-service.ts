/**
 * Tenant Service — compatibility shim.
 *
 * The implementation lives in the dependency-free kernel at
 * `src/kernel/tenant/tenant-service.ts`. Re-exported here so existing imports
 * keep working and share a single module instance.
 */

export * from '../../kernel/tenant/tenant-service.js';
