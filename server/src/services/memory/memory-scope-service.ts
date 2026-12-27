/**
 * Memory Scope Helpers — Katra edition
 *
 * Manages identity modes for the memory system:
 * - personal: isolated to user_id (default, backward-compatible)
 * - shared: communal memory via shared_id
 * - hybrid: personal first, then shared, then other visible user_ids
 */

import { get_database } from '../../database/connection.js';
import { getTenantContext } from '../../database/tenant-context.js';
import { DEFAULT_USER_ID } from '../../kernel/config/defaults.js';

/**
 * System-wide default user id. Used as the fallback for both store and search
 * when no user_id is supplied, so the two sides stay aligned. Reads from
 * KATRA_USER_ID (set in .env) so deployments can configure it in one place.
 */
// F3 (identity separation): the legacy pre-separation default user id was
// migrated to 'katra' — deployments override via KATRA_USER_ID
// (docker-compose sets katra). Deployment notes live in the git-ignored private/ folder.
// Owned by the kernel so the identity layer can share it without depending on services.
export { DEFAULT_USER_ID } from '../../kernel/config/defaults.js';

export interface MemoryScopeConfig {
  mode: 'personal' | 'shared' | 'hybrid';
  shared_id: string | null;
  hybrid_visible_user_ids: string[];
}

/** Thrown when strict scope is on and a scope filter cannot be built without an identity. */
export class ScopeViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScopeViolationError';
  }
}

/**
 * Strict scope gate (F7.1): enabled by default. A deployment can opt out with
 * KATRA_STRICT_SCOPE set to one of '0' | 'false' | 'off' | 'no'
 * (case-insensitive, trimmed). Any other value stays strict (fail closed).
 */
export function strictScopeEnabled(): boolean {
  const raw = process.env.KATRA_STRICT_SCOPE;
  if (raw === undefined) return true;
  const value = raw.trim().toLowerCase();
  return !['0', 'false', 'off', 'no'].includes(value);
}

/** Cache for memory scope config keyed by tenant_id (short-lived to avoid hitting MongoDB on every search) */
const scopeCache = new Map<string, { config: MemoryScopeConfig; expires: number }>();
const SCOPE_CACHE_TTL_MS = 5000; // 5 second in-memory cache

/** Returns a stable cache key for the current execution context. */
function getScopeCacheKey(): string {
  return getTenantContext()?.tenant_id ?? '__default__';
}

/**
 * Get the current memory scope configuration from system_settings.
 * Uses a short-lived per-tenant cache to avoid hitting MongoDB on every search.
 */
export async function getMemoryScope(): Promise<MemoryScopeConfig> {
  const cacheKey = getScopeCacheKey();
  const cached = scopeCache.get(cacheKey);
  if (cached) {
    if (Date.now() < cached.expires) {
      return cached.config;
    }
    // Expired — evict immediately to prevent unbounded map growth
    scopeCache.delete(cacheKey);
  }

  try {
    const db = get_database();
    const doc = await db.collection('system_settings').findOne({ key: 'memory_scope' });
    const config: MemoryScopeConfig = {
      mode: doc?.mode || 'personal',
      shared_id: doc?.shared_id || null,
      hybrid_visible_user_ids: doc?.hybrid_visible_user_ids || [],
    };
    scopeCache.set(cacheKey, { config, expires: Date.now() + SCOPE_CACHE_TTL_MS });
    return config;
  } catch {
    // Default to personal if DB unavailable
    return { mode: 'personal', shared_id: null, hybrid_visible_user_ids: [] };
  }
}

/**
 * Build a MongoDB query filter based on the current memory scope mode.
 *
 * - personal: filter by user_id only (current behavior)
 * - shared: filter by shared_id only (all machines with same shared_id)
 * - hybrid: search user_id first, then shared_id, then other visible user_ids
 *
 * Returns a MongoDB filter object to be spread into queries.
 */
export async function buildScopeFilter(user_id?: string): Promise<Record<string, unknown>> {
  const scope = await getMemoryScope();
  const uid = typeof user_id === 'string' && user_id.trim().length > 0 ? user_id.trim() : undefined;
  const strict = strictScopeEnabled();

  switch (scope.mode) {
    case 'personal':
      // Strict scope fails closed when no identity is supplied; legacy
      // deployments with strict scope disabled still fall back to the
      // system default user id rather than returning {} (which would leak
      // every user's memories).
      if (strict && !uid) {
        throw new ScopeViolationError('strict scope: a caller user_id is required for personal scope');
      }
      return { user_id: uid || DEFAULT_USER_ID };

    case 'shared':
      // Communal: filter by shared_id only (no user id required, strict or not).
      // Without a configured shared_id, strict scope fails closed; legacy
      // deployments fall back to the default user scope.
      if (scope.shared_id) return { shared_id: scope.shared_id };
      if (strict) {
        throw new ScopeViolationError('strict scope: shared scope has no configured shared_id');
      }
      return { user_id: uid || DEFAULT_USER_ID };

    case 'hybrid': {
      // Personal first, then shared, then other visible users
      const orConditions: Record<string, unknown>[] = [];
      if (uid) orConditions.push({ user_id: uid });
      if (scope.shared_id) orConditions.push({ shared_id: scope.shared_id });
      if (scope.hybrid_visible_user_ids.length > 0) {
        orConditions.push({ user_id: { $in: scope.hybrid_visible_user_ids } });
      }
      if (orConditions.length > 0) return { $or: orConditions };
      // No conditions: strict fails closed, legacy falls back to the default
      // user scope (never return all records).
      if (strict) {
        throw new ScopeViolationError('strict scope: hybrid scope requires a caller user_id or a configured shared_id');
      }
      return { user_id: uid || DEFAULT_USER_ID };
    }

    default:
      if (strict && !uid) {
        throw new ScopeViolationError('strict scope: a caller user_id is required for personal scope');
      }
      return { user_id: uid || DEFAULT_USER_ID };
  }
}

/**
 * Determine the shared_id to use when storing a memory.
 * In shared mode, always use the configured shared_id.
 * In hybrid mode, use the provided shared_id if given, otherwise the configured one.
 * In personal mode, shared_id is not set.
 */
export async function resolveSharedId(provided_shared_id?: string): Promise<string | null> {
  const scope = await getMemoryScope();

  switch (scope.mode) {
    case 'shared':
      // Shared mode is a configured communal scope: a caller-supplied
      // shared_id must never redirect writes to another shared bucket.
      return scope.shared_id;
    case 'hybrid':
      return provided_shared_id || scope.shared_id;
    case 'personal':
    default:
      return null;
  }
}

/**
 * Invalidate the scope cache (called after admin updates scope settings).
 * Clears only the current tenant's entry, or the entire cache if no tenant context is active.
 */
export function invalidateScopeCache(): void {
  const tenantId = getTenantContext()?.tenant_id;
  if (tenantId) {
    scopeCache.delete(tenantId);
  } else {
    scopeCache.clear();
  }
}
