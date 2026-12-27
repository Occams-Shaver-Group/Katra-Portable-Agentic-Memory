/**
 * F2.7: thin Hono adapter for the admin API.
 *
 * All handler logic, query helpers, memory-search helpers and direct DB/Redis
 * access live in `services/orchestration/admin-service.ts`; this module keeps
 * the route registrations with their literal paths, the admin auth middleware
 * (with its `readOnlyPaths` allowlist), `PERSONALITY_PATHS`, `hasAdminKey` and
 * the rate limiters. Each handler parses params/query/body, calls the matching
 * service function and returns its `{ status, body }`.
 */
import { Hono, type Context } from 'hono';
import { create_rate_limiter } from '../middleware/rate-limit.js';
import { getCaller } from '../utils/caller-identity.js';
import { validateKatraKey } from '../utils/api-key-manager.js';
import {
  analyzeDuplicates,
  cleanupDuplicates,
  cleanupUnhelpfulResponses,
  clearAll,
  deleteCacheStats,
  disableBackgroundProcessor,
  enableBackgroundProcessor,
  forceProcessBackground,
  getBackgroundProcessorStatus,
  getBackgroundStatus,
  getCacheStats,
  getDashboardStats,
  getDatabaseStats,
  getDebugCollections,
  getDuplicationStats,
  getEpisodicStats,
  getEventStats,
  getIdentity,
  getIndexStats,
  getLlmConfig,
  getMemoryScopeConfig,
  getMemorySearch,
  getMutedPubsub,
  getPersonality,
  getPersonalityProfiles,
  getPubsubPresence,
  getPubsubTopics,
  getSystemIdentity,
  mutePubsub,
  processUnprocessedEvents,
  putIdentity,
  putLlmConfig,
  putMemoryScope,
  putPersonality,
  rebuildIndexes,
  resolveEntities,
  testConversation,
  testExtraction,
  testLlm,
  testLlmConfig,
  testSemanticFact,
  triggerReflection,
  updateTaskStatus,
  type AdminResult,
} from '../services/orchestration/admin-service.js';

/**
 * Personality endpoints that are caller-pinned instead of admin-gated: a
 * resolved caller reads and writes its OWN record, so GET/PUT without
 * `?user_id=` needs no admin key here (the global caller-auth middleware still
 * requires a resolved caller). Naming another identity (`?user_id=<id>`) is an
 * admin operation and falls through to the admin-key check.
 */
const PERSONALITY_PATHS: string[] = ['/admin/personality', '/api/v1/admin/personality'];

/** Does the request carry a valid admin key? (loopback callers may not need one) */
const hasAdminKey = (c: { req: { header: (name: string) => string | undefined } }): boolean => {
  const header = c.req.header('Authorization') ?? '';
  const presented = /^Bearer\s+(.+)$/i.exec(header)?.[1];
  return Boolean(presented && validateKatraKey(presented));
};

const send = (c: Context, result: AdminResult) => c.json(result.body, result.status as any);

type ParsedBody = { ok: true; body: any } | { ok: false; error: unknown };

async function readJsonBody(c: Context): Promise<ParsedBody> {
  try {
    return { ok: true, body: await c.req.json() };
  } catch (error) {
    return { ok: false, error };
  }
}

export const create_admin_routes = (): Hono => {
  const router = new Hono();

  // Admin-only auth gate. Always requires KATRA_API_KEY regardless of global
  // middleware state (no open-access fallback even in dev mode). Rejects tenant
  // keys in multi-tenant deployments because only the master admin key matches.
  router.use('*', async (c, next) => {
    // Dashboard stats, pub-sub bus, and the static personality registry — no
    // auth required (read-only, dashboard-facing). Memory search is NOT here:
    // it reads memory content and requires an authenticated, caller-scoped
    // request (see the memory-search branch below).
    const readOnlyPaths = [
      '/admin/dashboard-stats', '/api/v1/admin/dashboard-stats',
      '/admin/pubsub/presence', '/api/v1/admin/pubsub/presence',
      '/admin/pubsub/topics', '/api/v1/admin/pubsub/topics',
      '/admin/pubsub/muted', '/api/v1/admin/pubsub/muted',
      '/admin/personality/profiles', '/api/v1/admin/personality/profiles',
      '/admin/identity', '/api/v1/admin/identity',
    ];
    // Read methods only: a mutating request on an allowlisted path (e.g.
    // PUT /admin/identity) must still present the admin key. Without the
    // method check the path-only exemption would be a write hole.
    const isReadMethod = c.req.method === 'GET' || c.req.method === 'HEAD';
    if (isReadMethod && readOnlyPaths.includes(c.req.path)) {
      return next();
    }

    // Memory search requires authentication, but not necessarily the admin
    // key: a normal resolved caller key may search its own/scope-scoped
    // memories (enforced in getMemorySearch). The admin key may search
    // cross-user. An unresolved caller is rejected fail-closed.
    if (
      (c.req.path === '/admin/memory-search' || c.req.path === '/api/v1/admin/memory-search')
      && c.req.method === 'GET'
    ) {
      if (hasAdminKey(c) || getCaller().resolved === true) {
        return next();
      }
      console.warn(`Admin auth rejected: ${c.req.method} ${c.req.path}`);
      return c.json({ error: 'Unauthorized', message: 'API key required' }, 401);
    }

    // ITER-2: the personality endpoints left this allowlist. A resolved caller
    // may read/write its own record; naming ANOTHER identity with `?user_id=`
    // needs the admin key, so those requests fall through to the check below.
    // ITER-3: naming the caller's OWN identity is not "another identity". The
    // endpoint is caller-pinned and the bridge always sends `?user_id=<its
    // identity>`, so that request must behave exactly like omitting the
    // parameter (200, resolved for the caller). The comparison is against the
    // resolved caller, so any other id — and an unresolved caller naming
    // anything — is still admin-gated.
    const requestedUserId = (c.req.query('user_id') ?? '').trim();
    const namesAnotherIdentity = Boolean(requestedUserId && requestedUserId !== getCaller().user_id);
    if (
      PERSONALITY_PATHS.includes(c.req.path)
      && (c.req.method === 'GET' || c.req.method === 'PUT')
      && !namesAnotherIdentity
    ) {
      return next();
    }

    if (!hasAdminKey(c)) {
      console.warn(`Admin auth rejected: ${c.req.method} ${c.req.path}`);
      return c.json({ error: 'Unauthorized', message: 'Admin API key required' }, 401);
    }
    return next();
  });

  // General admin rate limit (30/min per API key). Keyed on the Authorization
  // header hash so a leaked key used from multiple IPs is still throttled.
  router.use('*', create_rate_limiter({
    keyPrefix: 'admin_general',
    max: 30,
    windowMs: 60_000,
    identifyBy: 'apiKey',
  }));

  /**
   * Clear all data from MongoDB and Redis
   * WARNING: This will permanently delete ALL data
   */
  router.post('/clear-all', create_rate_limiter({
    keyPrefix: 'admin_destructive',
    max: 5,
    windowMs: 60_000,
    identifyBy: 'apiKey',
    failOpen: false,
  }), async (c) => {
    return send(c, await clearAll());
  });

  /**
   * GET /api/v1/admin/dashboard-stats
   * Returns all data needed by the dashboard: collection counts,
   * recent autonomous activity, and pending approvals.
   */
  router.get('/dashboard-stats', async (c) => {
    return send(c, await getDashboardStats());
  });

  /**
   * GET /api/v1/admin/memory-search
   * Authenticated, caller-scoped search across memory collections.
   * Params: ?query=... &collection=episodic|semantic|knowledge|reflections|all &user_id=... &limit=20
   * Admin/trusted callers may search cross-user; normal caller keys are
   * pinned to their own identity/scope.
   */
  router.get('/memory-search', async (c) => {
    const caller = getCaller();
    const isAdmin = hasAdminKey(c) || caller.trusted;
    return send(c, await getMemorySearch(c.req.query(), { caller, isAdmin }));
  });

  /**
   * Get database statistics (useful for confirming clear operation)
   */
  router.get('/database-stats', async (c) => {
    return send(c, await getDatabaseStats());
  });

  /**
   * Test LLM service connection and configuration
   */
  router.post('/test-llm', async (c) => {
    return send(c, await testLlm());
  });

  /**
   * Test semantic fact storage - for debugging the storage issue
   */
  router.post('/test-semantic-fact', async (c) => {
    return send(c, await testSemanticFact());
  });

  /**
   * Debug database collections - check what exists
   */
  router.get('/debug-collections', async (c) => {
    return send(c, await getDebugCollections());
  });

  /**
   * Force background processing for debugging
   */
  router.post('/background/force-process', async (c) => {
    return send(c, await forceProcessBackground());
  });

  /**
   * POST /api/v1/admin/update-task-status
   * Body: { id: "task-id", status: "approved" | "rejected" }
   * Used by the dashboard to approve/reject pending autonomous tasks.
   */
  router.post('/update-task-status', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Error updating task status:', (parsed.error as any).message);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await updateTaskStatus(parsed.body));
  });

  /**
   * Get background processor status
   */
  router.get('/background/status', async (c) => {
    return send(c, await getBackgroundStatus());
  });

  /**
   * Test extraction pipeline on a simple message
   */
  router.post('/test-extraction', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('❌ Extraction test failed:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await testExtraction(parsed.body));
  });

  // Episodic Events Duplication Management Endpoints

  /**
   * Get episodic events duplication statistics
   * GET /api/admin/episodic-events/duplication-stats
   */
  router.get('/episodic-events/duplication-stats', async (c) => {
    return send(c, await getDuplicationStats());
  });

  /**
   * Analyze episodic events duplicates (dry run)
   * GET /api/admin/episodic-events/analyze-duplicates
   */
  router.get('/episodic-events/analyze-duplicates', async (c) => {
    return send(c, await analyzeDuplicates());
  });

  /**
   * Execute episodic events duplicate cleanup
   * POST /api/admin/episodic-events/cleanup-duplicates
   */
  router.post('/episodic-events/cleanup-duplicates', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Error executing cleanup:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await cleanupDuplicates(parsed.body));
  });

  /**
   * Get episodic event manager statistics
   * GET /api/admin/episodic-events/stats
   */
  router.get('/episodic-events/stats', async (c) => {
    return send(c, await getEpisodicStats());
  });

  // Background processor control endpoints
  router.post('/enable-background-processor', async (c) => {
    return send(c, await enableBackgroundProcessor());
  });

  router.post('/disable-background-processor', async (c) => {
    return send(c, await disableBackgroundProcessor());
  });

  router.post('/process-unprocessed-events', async (c) => {
    return send(c, await processUnprocessedEvents());
  });

  router.get('/background-processor-status', async (c) => {
    return send(c, await getBackgroundProcessorStatus());
  });

  /**
   * Trigger batch entity resolution for a user.
   * POST /api/admin/resolve-entities
   */
  router.post('/resolve-entities', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('❌ Batch entity resolution failed:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await resolveEntities());
  });

  router.get('/event-stats', async (c) => {
    return send(c, await getEventStats());
  });

  router.post('/rebuild-indexes', async (c) => {
    return send(c, await rebuildIndexes());
  });

  router.get('/index-stats', async (c) => {
    return send(c, await getIndexStats());
  });

  router.post('/cleanup-unhelpful-responses', async (c) => {
    return send(c, await cleanupUnhelpfulResponses());
  });

  router.post('/test-conversation', async (c) => {
    return send(c, await testConversation());
  });

  /**
   * POST /api/v1/admin/trigger-reflection
   * Manually trigger a sleep consolidation run.
   */
  router.post('/trigger-reflection', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('❌ Reflection trigger failed:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await triggerReflection(parsed.body));
  });

  // ── System Identity ────────────────────────────────

  /**
   * GET /api/v1/admin/system-identity — Get system identity (user_id, hostname)
   */
  router.get('/system-identity', async (c) => {
    return send(c, await getSystemIdentity());
  });

  // ── Memory Scope Configuration ────────────────────────────

  /**
   * GET /api/admin/memory-scope — Get current memory scope settings
   */
  router.get('/memory-scope', async (c) => {
    return send(c, await getMemoryScopeConfig());
  });

  /**
   * PUT /api/admin/memory-scope — Update memory scope settings
   */
  router.put('/memory-scope', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('❌ Memory scope update failed:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await putMemoryScope(parsed.body));
  });

  // ── LLM Configuration ──────────────────────────────────────

  /**
   * GET /api/v1/admin/llm-config — Get current LLM configuration
   * Returns config with API key masked.
   */
  router.get('/llm-config', async (c) => {
    return send(c, await getLlmConfig());
  });

  /**
   * PUT /api/v1/admin/llm-config — Update LLM configuration
   * Saves to MongoDB system_settings and reconfigures the LLM service live.
   */
  router.put('/llm-config', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('❌ LLM config update failed:', parsed.error);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await putLlmConfig(parsed.body));
  });

  /**
   * POST /api/v1/admin/llm-config/test — Test LLM connection
   */
  router.post('/llm-config/test', async (c) => {
    return send(c, await testLlmConfig());
  });

  /**
   * LLM cache performance monitoring.
   * Tracks prompt cache hit/miss rates and token savings across extraction calls.
   * GET /cache-stats  — current stats since last reset
   * DELETE /cache-stats — reset counters
   */
  router.get('/cache-stats', async (c) => {
    return send(c, await getCacheStats());
  });

  router.delete('/cache-stats', async (c) => {
    return send(c, await deleteCacheStats());
  });

  // ── Agent Pub-Sub Bus ────────────────────────────────

  /**
   * GET /api/v1/admin/pubsub/presence
   * Returns the presence board — all agents registered on the pub-sub bus,
   * their interests, capabilities, and last seen timestamps.
   * Read-only, no auth required.
   */
  router.get('/pubsub/presence', async (c) => {
    return send(c, await getPubsubPresence());
  });

  /**
   * GET /api/v1/admin/pubsub/topics
   * Returns active topic channels with subscriber counts and
   * recent message counts where available.
   * Read-only, no auth required.
   */
  router.get('/pubsub/topics', async (c) => {
    return send(c, await getPubsubTopics());
  });

  /**
   * POST /api/v1/admin/pubsub/mute
   * Mute/unmute an agent on the bus by removing/restoring their presence entry.
   * Requires admin auth. Body: { agent_id: string, muted: boolean }
   */
  router.post('/pubsub/mute', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Pub-sub mute error:', (parsed.error as any).message);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await mutePubsub(parsed.body));
  });

  /**
   * GET /api/v1/admin/pubsub/muted
   * Returns list of currently muted agents.
   */
  router.get('/pubsub/muted', async (c) => {
    return send(c, await getMutedPubsub());
  });

  // ── Personality (memory-weighted retrieval disposition) ────────────

  /**
   * GET /api/v1/admin/personality/profiles
   * Returns the built-in personality profile registry (read-only reference)
   * so the dashboard can populate the selector and pre-fill the weight grid.
   * Static catalogue — it stays on the no-auth read-only list (naming no
   * identity, and reading no data): only the two /personality endpoints that
   * resolve a caller's record are caller-pinned.
   */
  router.get('/personality/profiles', async (c) => {
    return send(c, await getPersonalityProfiles());
  });

  /**
   * GET /api/v1/admin/personality
   * The caller's resolved memory personality (persisted selection + overrides),
   * or the default 'balanced' when nothing has been saved.
   */
  router.get('/personality', async (c) => {
    return send(c, await getPersonality(getCaller(), c.req.query('user_id')));
  });

  /**
   * PUT /api/v1/admin/personality
   * Persist the personality selection + optional overrides for the CALLER's
   * identity (`?user_id=<another id>` is admin-gated by the router;
   * `?user_id=<the caller's own id>` is equivalent to omitting it).
   */
  router.put('/personality', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Personality put error:', (parsed.error as any).message);
      return c.json({ success: false, error: 'Internal server error' }, 500);
    }
    return send(c, await putPersonality(getCaller(), c.req.query('user_id'), parsed.body));
  });

  /**
   * GET /api/v1/admin/identity
   * The name the memory holds for its own inhabitant. Read-only, no auth
   * required — the dashboard reads it on load to title the page.
   */
  router.get('/identity', async (c) => {
    return send(c, await getIdentity(getCaller(), c.req.query('user_id'), hasAdminKey(c)));
  });

  /**
   * PUT /api/v1/admin/identity
   * Set the agent identity name. Requires admin auth.
   * Body: { name: string, chosen_by?: string, confirmed_by?: string,
   *         rationale?: string, established?: string }
   * F3: pass ?user_id=<id> (or body.user_id) to write that user's per-user
   * record (agent_identity:<user_id>) instead of the legacy katra record.
   */
  router.put('/identity', async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return send(c, await putIdentity(body, {
      requestedUserId: c.req.query('user_id'),
      isAdmin: hasAdminKey(c),
      method: c.req.method,
      path: c.req.path,
    }));
  });

  return router;
};
