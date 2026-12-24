/**
 * F2.10: thin Hono adapter for the ingestion API.
 *
 * All handler logic, pipeline and service access live in
 * `services/orchestration/ingestion-routes-service.ts`; this module keeps the
 * route registrations with their literal paths and rate-limit/timeout
 * middleware, parses the request body and returns the service's
 * `{ status, body }` envelope unchanged.
 */
import { Hono, type Context } from 'hono';
import { create_rate_limiter } from '../middleware/rate-limit.js';
import {
  getIngestionHealth,
  getIngestionStats,
  getSessionIngestionStatus,
  ingest,
  ingestBatch,
  ingestSessions,
  resetSessionIngestion,
  validateIngestion,
  type IngestionRouteResult,
} from '../services/orchestration/ingestion-routes-service.js';

const send = (c: Context, result: IngestionRouteResult) => c.json(result.body, result.status as any);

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

export const create_ingestion_routes = (): Hono => {
  const router = new Hono();

  // Broad DoS backstop for all ingestion endpoints (120/min per IP).
  // Per-endpoint limits below are the binding constraints for expensive ops.
  router.use('*', create_rate_limiter({ keyPrefix: 'ingest_general', max: 120, windowMs: 60_000 }));

  // Add timeout middleware specifically for ingestion routes
  router.use('*', async (c, next) => {
    const timeout = setTimeout(() => {
      if (!c.finalized) {
        console.warn(`Ingestion timeout: ${c.req.method} ${c.req.path}`);
        return c.json({ 
          success: false,
          error: 'Ingestion timeout', 
          message: 'Ingestion took longer than 45 seconds to complete',
          timeout: 45000 
        }, 504);
      }
    }, 45000); // 45 seconds for ingestion operations

    try {
      await next();
    } finally {
      clearTimeout(timeout);
    }
  });

  // Main ingestion endpoint - the core of Phase 3
  router.post('/ingest', create_rate_limiter({ keyPrefix: 'ingest', max: 10, windowMs: 60_000 }), async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Ingestion pipeline error:', parsed.error);
      return c.json({
        success: false,
        error: 'Internal server error during ingestion',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await ingest(parsed.body));
  });

  // Batch ingestion endpoint
  router.post('/ingest/batch', create_rate_limiter({ keyPrefix: 'ingest_batch', max: 5, windowMs: 60_000 }), async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Batch ingestion error:', parsed.error);
      return c.json({
        success: false,
        error: 'Internal server error during batch ingestion',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await ingestBatch(parsed.body));
  });

  // Ingestion validation endpoint
  router.post('/validate', create_rate_limiter({ keyPrefix: 'ingest_validate', max: 20, windowMs: 60_000 }), async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Ingestion validation error:', parsed.error);
      return c.json({
        success: false,
        error: 'Internal server error during validation',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await validateIngestion(parsed.body));
  });

  // Get ingestion statistics
  router.get('/stats', async (c) => {
    return send(c, await getIngestionStats());
  });

  // Health check for ingestion pipeline
  router.get('/health', async (c) => {
    return send(c, await getIngestionHealth());
  });

  // ── Session Session Ingestion ────────────────────────────────

  // Trigger Session session log ingestion
  router.post('/sessions/ingest', create_rate_limiter({ keyPrefix: 'ingest_sessions', max: 20, windowMs: 60_000 }), async (c) => {
    const body = await c.req.json().catch(() => ({}));
    return send(c, await ingestSessions(body));
  });

  // Get Session ingestion status
  router.get('/sessions/status', async (c) => {
    return send(c, await getSessionIngestionStatus());
  });

  // Reset ingestion state (for re-ingestion)
  router.post('/sessions/reset', create_rate_limiter({ keyPrefix: 'ingest_sessions_reset', max: 20, windowMs: 60_000 }), async (c) => {
    return send(c, await resetSessionIngestion());
  });

  return router;
};
