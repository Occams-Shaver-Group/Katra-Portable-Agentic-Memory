/**
 * Kernel defaults — process-wide identity defaults.
 *
 * Single source of truth for the fallback user id and shared scope. Both read
 * from KATRA_USER_ID where applicable so deployments can configure them in one
 * place. Dependency-free by construction: this module imports nothing.
 */

export const DEFAULT_USER_ID = process.env.KATRA_USER_ID || 'katra';
export const DEFAULT_SHARED_ID = 'my-team';
