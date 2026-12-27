/**
 * Memory System API Routes - Phase 1 Implementation
 *
 * F2.8: thin Hono adapter for the memory API. All handler logic, DB/Redis
 * access and query/format helpers live in
 * `services/orchestration/memory-routes-service.ts`; this module keeps the
 * route registrations with their literal paths, the route-level auth
 * middleware and the debug-endpoint gate, parses params/query/body, resolves
 * the caller per request and returns the service's `{ status, body }`.
 */

import { Hono, type Context } from 'hono';
import { getCaller, resolveUserId } from '../utils/caller-identity.js';
import { createKatraAuthMiddleware } from '../middleware/katra-auth.js';
import {
    addWorkingMemory,
    clearWorkingMemory,
    consolidateMemories,
    createTestSessionData,
    detectTemporalPatterns,
    getDatabaseStats,
    getDebugCounts,
    getDebugNodes,
    getDebugRelationships,
    getHealth,
    getKnowledgeGraph,
    getLearningAnalytics,
    getMemoryStats,
    getSemanticFacts,
    getSystemStatus,
    getTimeBlockSummaries,
    getWorkingMemory,
    processInteractionFeedback,
    queryEpisodicEvents,
    repairUserIds,
    runCompleteDemo,
    searchEpisodicEvents,
    storeEpisodicEvent,
    summarizeTimeBlocks,
    synthesizeMemoryContext,
    type MemoryRouteResult,
} from '../services/orchestration/memory-routes-service.js';

const DEBUG_ENDPOINTS_ENABLED = process.env.KATRA_ENABLE_DEBUG_ENDPOINTS === 'true';

function debugDisabledResponse() {
    return {
        success: false,
        error: 'Debug endpoints are disabled. Set KATRA_ENABLE_DEBUG_ENDPOINTS=true to enable.'
    };
}

const send = (c: Context, result: MemoryRouteResult) => c.json(result.body, result.status as any);

const errorMessage = (error: unknown): string =>
    error instanceof Error ? error.message : 'Unknown error';

type ParsedBody = { ok: true; body: any } | { ok: false; error: unknown };

async function readJsonBody(c: Context): Promise<ParsedBody> {
    try {
        return { ok: true, body: await c.req.json() };
    } catch (error) {
        return { ok: false, error };
    }
}

export const create_memory_routes = (): Hono => {
    const router = new Hono();

    router.use('*', createKatraAuthMiddleware());

    // Health check endpoint
    router.get('/health', async (c) => {
        return send(c, await getHealth());
    });

    // ====== WORKING MEMORY ENDPOINTS ======

    /**
     * Add item to working memory
     * POST /api/memory/working
     */
    router.post('/working', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Working memory addition failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to add item to working memory'
            }, 500);
        }
        return send(c, await addWorkingMemory(parsed.body, resolveUserId(undefined)));
    });

    /**
     * Get working memory for session
     * GET /api/memory/working/:session_id
     */
    router.get('/working/:session_id', async (c) => {
        const session_id = c.req.param('session_id');
        return send(c, await getWorkingMemory(session_id, c.req.query(), resolveUserId(undefined)));
    });

    /**
     * Clear working memory for session
     * DELETE /api/memory/working/:session_id
     */
    router.delete('/working/:session_id', async (c) => {
        const session_id = c.req.param('session_id');
        return send(c, await clearWorkingMemory(session_id, resolveUserId(undefined)));
    });

    // ====== LEARNING FEEDBACK ENDPOINTS ======

    /**
     * Process interaction feedback for learning
     * POST /api/memory/feedback/interaction
     */
    router.post('/feedback/interaction', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Interaction feedback processing failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to process interaction feedback'
            }, 500);
        }
        return send(c, await processInteractionFeedback({
            ...parsed.body,
            context_data: {
                ...(parsed.body?.context_data ?? {}),
                user_id: resolveUserId(parsed.body?.context_data?.user_id ?? parsed.body?.user_id),
            },
        }));
    });

    /**
     * Generate learning analytics for user
     * GET /api/memory/analytics/:user_id
     */
    router.get('/analytics/:user_id', async (c) => {
        return send(c, await getLearningAnalytics(resolveUserId(c.req.param('user_id')), c.req.query()));
    });

    /**
     * Trigger memory consolidation
     * POST /api/memory/consolidate
     */
    router.post('/consolidate', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Memory consolidation failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to consolidate memories'
            }, 500);
        }
        return send(c, await consolidateMemories({
            ...parsed.body,
            user_id: resolveUserId(parsed.body?.user_id),
        }));
    });

    // ====== DATABASE OPTIMIZATION ENDPOINTS ======

    /**
     * Get database performance stats
     * GET /api/memory/stats/database
     */
    router.get('/stats/database', async (c) => {
        return send(c, await getDatabaseStats());
    });

    // ====== ADVANCED MEMORY SYSTEM ENDPOINTS ======

    /**
     * Store episodic event
     * POST /api/memory/episodic/events
     */
    router.post('/episodic/events', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Episodic event storage failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to store episodic event'
            }, 500);
        }
        return send(c, await storeEpisodicEvent(getCaller(), parsed.body));
    });

    /**
     * Search episodic events
     * POST /api/memory/episodic/search
     */
    router.post('/episodic/search', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Episodic event search failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to search episodic events'
            }, 500);
        }
        return send(c, await searchEpisodicEvents({
            ...parsed.body,
            user_id: resolveUserId(parsed.body?.user_id),
        }));
    });

    /**
     * Get episodic events within a time range
     * Phase 1: Temporal Recall — date-range query endpoint
     * GET /api/memory/episodic/events?user_id=...&from=2026-05-01&to=2026-05-15&limit=50&event_type=user_message
     */
    router.get('/episodic/events', async (c) => {
        return send(c, await queryEpisodicEvents(getCaller(), c.req.query()));
    });

    /**
     * Synthesize cognitive context
     * POST /api/memory/synthesize
     */
    router.post('/synthesize', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Memory synthesis failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to synthesize memory context'
            }, 500);
        }
        return send(c, await synthesizeMemoryContext({
            ...parsed.body,
            user_id: resolveUserId(parsed.body?.user_id),
        }));
    });

    // ====== TIME-BLOCK MEMORY SUMMARIZATION (Phase 4) ======

    /**
     * Trigger time-block summarization for a user
     * POST /api/memory/summarize-time-blocks
     *
     * Body: { user_id, block_type?, lookback_days?, max_blocks?, dry_run? }
     */
    router.post('/summarize-time-blocks', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Time-block summarization failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to summarize time blocks'
            }, 500);
        }
        return send(c, await summarizeTimeBlocks({
            ...parsed.body,
            user_id: resolveUserId(parsed.body?.user_id),
        }));
    });

    /**
     * Query existing time-block summaries
     * GET /api/memory/time-block-summaries?user_id=...&from=2026-05-01&to=2026-06-01&block_type=week&limit=20
     */
    router.get('/time-block-summaries', async (c) => {
        return send(c, await getTimeBlockSummaries(c.req.query(), resolveUserId(c.req.query('user_id'))));
    });

    // ====== TEMPORAL PATTERN DETECTION (Phase 5) ======

    /**
     * Detect temporal patterns in user activity
     * POST /api/memory/detect-patterns
     *
     * Body: { user_id, lookback_weeks?, min_confidence?, dormant_threshold_days? }
     */
    router.post('/detect-patterns', async (c) => {
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Pattern detection failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Failed to detect temporal patterns'
            }, 500);
        }
        return send(c, await detectTemporalPatterns({
            ...parsed.body,
            user_id: resolveUserId(parsed.body?.user_id),
        }));
    });

    /**
     * Comprehensive memory system demonstration
     * POST /api/memory/demo/complete
     */
    router.post('/demo/complete', async (c) => {
        if (!DEBUG_ENDPOINTS_ENABLED) {
            return c.json(debugDisabledResponse(), 403);
        }
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Memory system demo failed:', parsed.error);
            return c.json({
                success: false,
                error: 'Memory system demonstration failed',
                details: errorMessage(parsed.error)
            }, 500);
        }
        return send(c, await runCompleteDemo(parsed.body, c.req.url));
    });

    // ====== MEMORY STATS ENDPOINT (REQUIRED BY FRONTEND DASHBOARD) ======

    /**
     * Get memory statistics for dashboard
     * GET /api/memory/stats
     */
    router.get('/stats', async (c) => {
        return send(c, await getMemoryStats(getCaller()));
    });

    // ====== DATA REPAIR ENDPOINT ======

    /**
     * Repair user_id inconsistencies across collections
     * POST /api/memory/repair/user-ids
     * Privileged data-repair operation: admin/trusted callers only.
     */
    router.post('/repair/user-ids', async (c) => {
        if (!getCaller().trusted) {
            return c.json(
                { success: false, error: 'Forbidden: admin or trusted caller required' },
                403,
            );
        }
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ User ID repair failed:', parsed.error);
            return c.json({
                success: false,
                error: 'User ID repair failed',
                details: 'Invalid request body'
            }, 500);
        }
        return send(c, await repairUserIds(parsed.body));
    });

    // ====== COLLECTION COUNTS DEBUG ENDPOINT ======

    /**
     * Debug collection counts discrepancy
     * GET /api/memory/debug/counts
     */
    router.get('/debug/counts', async (c) => {
        if (!DEBUG_ENDPOINTS_ENABLED) {
            return c.json(debugDisabledResponse(), 403);
        }
        return send(c, await getDebugCounts());
    });

    // ====== SYSTEM STATUS ENDPOINT ======

    /**
     * Get comprehensive memory system status
     * GET /api/memory/status
     */
    router.get('/status', async (c) => {
        return send(c, await getSystemStatus());
    });

    // ====== KNOWLEDGE GRAPH ENDPOINTS ======

    /**
     * Get knowledge graph data for visualization with session-based relationships
     * GET /api/memory/knowledge-graph
     */
    router.get('/knowledge-graph', async (c) => {
        return send(c, await getKnowledgeGraph(getCaller(), c.req.query()));
    });

    // ====== DEBUG TEST ENDPOINT ======

    /**
     * Test endpoint to verify direct MongoDB access
     * GET /api/memory/debug-nodes
     */
    router.get('/debug-nodes', async (c) => {
        if (!DEBUG_ENDPOINTS_ENABLED) {
            return c.json(debugDisabledResponse(), 403);
        }
        return send(c, await getDebugNodes());
    });

    /**
     * Debug endpoint to check relationship structure
     * GET /api/memory/debug-relationships
     */
    router.get('/debug-relationships', async (c) => {
        if (!DEBUG_ENDPOINTS_ENABLED) {
            return c.json(debugDisabledResponse(), 403);
        }
        return send(c, await getDebugRelationships());
    });

    /**
     * Create test session data for demonstration
     * POST /api/memory/create-test-session-data
     */
    router.post('/create-test-session-data', async (c) => {
        if (!DEBUG_ENDPOINTS_ENABLED) {
            return c.json(debugDisabledResponse(), 403);
        }
        const parsed = await readJsonBody(c);
        if (!parsed.ok) {
            console.error('❌ Failed to create test session data:', parsed.error);
            return c.json({
                success: false,
                error: errorMessage(parsed.error)
            }, 500);
        }
        return send(c, await createTestSessionData(parsed.body));
    });

    /**
     * GET /api/memory/semantic/facts?user_id=...&limit=50
     * List semantic facts (distilled knowledge) for a user
     */
    router.get('/semantic/facts', async (c) => {
        return send(c, await getSemanticFacts(getCaller(), c.req.query()));
    });

    return router;
};
