/**
 * F2.11: health-routes service — handler logic extracted out of
 * `routes/health-routes.ts`.
 *
 * `routes/health-routes.ts` is now a thin Hono adapter: it calls one of the
 * functions below and returns the `{ status, body }` envelope unchanged.
 *
 * Endpoint → service function mapping:
 *
 *   GET /health                    → getHealthReport()
 *   GET /ingestion-timeout (LLM)   → getLlmServiceStatus()
 */
import { llmService } from '../infrastructure/llm-service.js';
import { embeddingService } from '../infrastructure/embedding-service.js';
import { MemoryIntegrityService } from '../infrastructure/memory-integrity.js';
import { getConnectorHealthSummary } from '../integration/connector-registry.js';
import {
  is_database_connected,
  is_redis_healthy,
} from '../../kernel/observability/health-service.js';
import {
  getLeaderLeaseStatus,
  getLoopStatus,
} from '../../kernel/scheduler/registry.js';

/** Result envelope returned by the service function (status + response body). */
export interface HealthRouteResult<T = any> {
  status: number;
  body: T;
}

/**
 * Health check — no auth required
 * GET /health
 */
export async function getHealthReport(): Promise<HealthRouteResult> {
  const mongoOk = is_database_connected();
  const redisOk = await is_redis_healthy();
  const llmStatus = llmService.getServiceStatus();
  const integrityService = MemoryIntegrityService.get_instance();
  const integrityReport = await integrityService.getIntegrityReport();
  return {
    status: 200,
    body: {
      status: mongoOk && redisOk ? 'ok' : 'degraded',
      services: {
        mongodb: mongoOk ? 'connected' : 'disconnected',
        redis: redisOk ? 'connected' : 'disconnected',
        llm: llmStatus.available ? llmStatus.provider : 'unavailable',
        embeddings: embeddingService.isReady ? 'available' : 'unavailable',
      },
      version: '1.0.0',
      memory_integrity: integrityReport,
      connectors: await getConnectorHealthSummary(),
      scheduler: {
        loops: getLoopStatus(),
        leader: getLeaderLeaseStatus(),
      },
    },
  };
}

/**
 * Thin wrapper over the LLM service status for the LLM probe inside
 * GET /ingestion-timeout.
 */
export function getLlmServiceStatus() {
  return llmService.getServiceStatus();
}
