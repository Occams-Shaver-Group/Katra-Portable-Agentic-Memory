/**
 * F2.9: thin Hono adapter for the recall API.
 *
 * All handler logic, validation schemas, helpers and service access live in
 * `services/orchestration/recall-routes-service.ts`; this module keeps the
 * route registrations with their literal paths, parses params/query/body and
 * returns the service's `{ status, body }`.
 */
import { Hono, type Context } from 'hono';
import {
  entityRecall,
  getRecallHealth,
  getRecallTemplates,
  recallMemory,
  rememberRecall,
  searchRecall,
  sessionRecall,
  timelineRecall,
  type RecallRouteResult,
} from '../services/orchestration/recall-routes-service.js';

export { resolveRecallUserId } from '../services/orchestration/recall-routes-service.js';

const send = (c: Context, result: RecallRouteResult) => c.json(result.body, result.status as any);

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

export const create_recall_routes = (): Hono => {
  const app = new Hono();

  /**
   * Enhanced recall endpoint specifically for "remember" queries
   * POST /api/memory/recall/remember
   */
  app.post('/remember', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Enhanced memory recall failed:', parsed.error);
      return c.json({
        success: false,
        error: 'Failed to process memory recall request',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await rememberRecall(parsed.body));
  });

  /**
   * Main recall endpoint - orchestrates multi-modal memory retrieval
   * POST /api/memory/recall
   */
  app.post('/', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Recall orchestration failed:', parsed.error);
      return c.json({
        success: false,
        error: 'Failed to process recall request',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await recallMemory(parsed.body));
  });

  /**
   * Session-specific recall - retrieves context for a specific session
   * GET /api/memory/recall/session/:sessionId
   */
  app.get('/session/:sessionId', async (c) => {
    return send(c, await sessionRecall(c.req.param('sessionId'), c.req.query()));
  });

  /**
   * Entity-focused recall - retrieves relationships and context for a specific entity
   * GET /api/memory/recall/entity/:nodeId
   */
  app.get('/entity/:nodeId', async (c) => {
    return send(c, await entityRecall(c.req.param('nodeId'), c.req.query()));
  });

  /**
   * Semantic search across all memory systems
   * POST /api/memory/recall/search
   */
  app.post('/search', async (c) => {
    const parsed = await readJsonBody(c);
    if (!parsed.ok) {
      console.error('Search recall failed:', parsed.error);
      return c.json({
        success: false,
        error: 'Failed to execute search',
        details: errorMessage(parsed.error)
      }, 500);
    }
    return send(c, await searchRecall(parsed.body));
  });

  /**
   * Timeline recall - retrieves chronological event history
   * GET /api/memory/recall/timeline
   */
  app.get('/timeline', async (c) => {
    return send(c, await timelineRecall(c.req.query()));
  });

  /**
   * Available templates endpoint
   * GET /api/memory/recall/templates
   */
  app.get('/templates', async (c) => {
    return send(c, await getRecallTemplates());
  });

  /**
   * Health check for recall system
   * GET /api/memory/recall/health
   */
  app.get('/health', async (c) => {
    return send(c, await getRecallHealth());
  });

  return app;
};
