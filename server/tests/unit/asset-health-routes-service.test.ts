/**
 * F2.11: asset-routes + health-routes service tests.
 *
 * Covers:
 *  - source assertions: asset-routes no longer imports services/memory (or
 *    services/infrastructure) and delegates POST /upload-url to the orchestration
 *    service; health-routes no longer imports services/infrastructure and
 *    delegates GET /health to the orchestration service; both keep the kernel
 *    import strings asserted by thin-routes-small.test.ts; both services never
 *    import routes/mcp-server/composition;
 *  - createAssetUploadUrl: 400 when filename or content_type is missing,
 *    200 { success: true, data } with DEFAULT_USER_ID passed to the mocked
 *    s3_asset_service.get_upload_url, 500 on service failure;
 *  - getHealthReport: exact response shape for available/available and
 *    unavailable/degraded variants; getLlmServiceStatus wrapper.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const state = vi.hoisted(() => ({
  uploadCalls: [] as Array<{
    filename: string;
    content_type: string;
    options: Record<string, unknown>;
  }>,
  uploadResult: {
    upload_url: 'https://minio.local/assets/upload?sig=abc',
    asset_id: 'asset-1',
    expires_in: 3600,
  } as Record<string, unknown>,
  uploadError: null as Error | null,
  dbConnected: true,
  redisHealthy: true,
  llmStatus: {
    available: true,
    provider: 'moonshot',
    model: 'kimi-k2',
    providers: ['moonshot'],
  } as Record<string, unknown>,
  embeddingsReady: true,
  integrityReport: { total_memories: 42, orphaned: 0 } as Record<string, unknown>,
  loopStatus: {
    'background-processor': true,
    'sleep-consolidation': true,
    'autonomous-executive': false,
  } as Record<string, boolean>,
  leaderLeaseStatus: {
    configured: true,
    key: 'katra:scheduler:leader',
    held: true,
    reason: 'acquired',
  } as Record<string, unknown>,
}));

vi.mock('../../src/kernel/storage/s3-asset-service.js', () => ({
  s3_asset_service: {
    get_upload_url: async (
      filename: string,
      content_type: string,
      options: Record<string, unknown>,
    ) => {
      state.uploadCalls.push({ filename, content_type, options });
      const err = state.uploadError;
      if (err) throw err;
      return state.uploadResult;
    },
  },
}));

vi.mock('../../src/services/infrastructure/llm-service.js', () => ({
  llmService: {
    getServiceStatus: () => state.llmStatus,
  },
}));

vi.mock('../../src/services/infrastructure/embedding-service.js', () => ({
  embeddingService: {
    get isReady() {
      return state.embeddingsReady;
    },
  },
}));

vi.mock('../../src/services/infrastructure/memory-integrity.js', () => ({
  MemoryIntegrityService: {
    get_instance: () => ({
      getIntegrityReport: async () => state.integrityReport,
    }),
  },
}));

vi.mock('../../src/kernel/observability/health-service.js', () => ({
  is_database_connected: () => state.dbConnected,
  is_redis_healthy: async () => state.redisHealthy,
}));

vi.mock('../../src/services/integration/connector-registry.js', () => ({
  getConnectorHealthSummary: async () => ({ total: 2, healthy: 1, disabled: 1, unhealthy: 0 }),
}));

vi.mock('../../src/kernel/scheduler/registry.js', () => ({
  getLoopStatus: () => state.loopStatus,
  getLeaderLeaseStatus: () => state.leaderLeaseStatus,
}));

import { createAssetUploadUrl } from '../../src/services/orchestration/asset-routes-service.js';
import {
  getHealthReport,
  getLlmServiceStatus,
} from '../../src/services/orchestration/health-routes-service.js';
import { DEFAULT_USER_ID } from '../../src/kernel/config/defaults.js';

const here = dirname(fileURLToPath(import.meta.url));
const readSource = (rel: string): string =>
  readFileSync(join(here, '../..', rel), 'utf8');

const assetRoutesSource = readSource('src/routes/asset-routes.ts');
const healthRoutesSource = readSource('src/routes/health-routes.ts');
const assetServiceSource = readSource('src/services/orchestration/asset-routes-service.ts');
const healthServiceSource = readSource('src/services/orchestration/health-routes-service.ts');

beforeEach(() => {
  state.uploadCalls = [];
  state.uploadError = null;
  state.dbConnected = true;
  state.redisHealthy = true;
  state.llmStatus = {
    available: true,
    provider: 'moonshot',
    model: 'kimi-k2',
    providers: ['moonshot'],
  };
  state.embeddingsReady = true;
  state.integrityReport = { total_memories: 42, orphaned: 0 };
  state.loopStatus = {
    'background-processor': true,
    'sleep-consolidation': true,
    'autonomous-executive': false,
  };
  state.leaderLeaseStatus = {
    configured: true,
    key: 'katra:scheduler:leader',
    held: true,
    reason: 'acquired',
  };
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('source assertions — route-layer boundary edges resolved', () => {
  it('asset-routes imports no services/memory and no services/infrastructure', () => {
    expect(assetRoutesSource).not.toMatch(/from\s+['"][^'"]*services\/memory/);
    expect(assetRoutesSource).not.toMatch(/from\s+['"][^'"]*services\/infrastructure/);
  });

  it('asset-routes delegates upload-url to the orchestration service and keeps kernel imports', () => {
    expect(assetRoutesSource).toContain(
      "from '../services/orchestration/asset-routes-service.js'",
    );
    expect(assetRoutesSource).toContain('createAssetUploadUrl');
    expect(assetRoutesSource).toContain('../kernel/storage/s3-asset-service.js');
    expect(assetRoutesSource).toContain('../kernel/storage/asset-memory-service.js');
  });

  it('health-routes imports no services/infrastructure and imports the orchestration service', () => {
    expect(healthRoutesSource).not.toMatch(/from\s+['"][^'"]*services\/infrastructure/);
    expect(healthRoutesSource).toContain(
      "from '../services/orchestration/health-routes-service.js'",
    );
    expect(healthRoutesSource).toContain('getHealthReport');
    expect(healthRoutesSource).toContain('getLlmServiceStatus');
  });

  it('health-routes keeps the kernel health-service import required by thin-routes-small', () => {
    expect(healthRoutesSource).toContain('../kernel/observability/health-service.js');
    expect(healthRoutesSource).toContain('ping_database');
    expect(healthRoutesSource).toContain('get_latest_event_probe');
    expect(healthRoutesSource).not.toMatch(/database\/(connection|redis-connection)\.js/);
  });

  it('the orchestration services import their dependencies statically and never routes/mcp/composition', () => {
    expect(assetServiceSource).toContain(
      "import { DEFAULT_USER_ID } from '../memory/memory-scope-service.js'",
    );
    expect(assetServiceSource).toContain(
      "import { s3_asset_service } from '../../kernel/storage/s3-asset-service.js'",
    );
    expect(assetServiceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);

    expect(healthServiceSource).toContain(
      "import { llmService } from '../infrastructure/llm-service.js'",
    );
    expect(healthServiceSource).toContain(
      "import { embeddingService } from '../infrastructure/embedding-service.js'",
    );
    expect(healthServiceSource).toContain(
      "import { MemoryIntegrityService } from '../infrastructure/memory-integrity.js'",
    );
    expect(healthServiceSource).toContain(
      "from '../../kernel/observability/health-service.js'",
    );
    expect(healthServiceSource).not.toMatch(/from\s+['"][^'"]*(routes\/|mcp-server|composition\/)/);
  });
});

describe('createAssetUploadUrl', () => {
  it('returns 400 when filename is missing', async () => {
    const result = await createAssetUploadUrl({ content_type: 'image/png' });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      success: false,
      error: 'filename and content_type are required',
    });
    expect(state.uploadCalls).toHaveLength(0);
  });

  it('returns 400 when content_type is missing', async () => {
    const result = await createAssetUploadUrl({ filename: 'photo.png' });

    expect(result.status).toBe(400);
    expect(result.body).toEqual({
      success: false,
      error: 'filename and content_type are required',
    });
    expect(state.uploadCalls).toHaveLength(0);
  });

  it('returns 200 with { success: true, data } and pins user_id to DEFAULT_USER_ID', async () => {
    const result = await createAssetUploadUrl({
      filename: 'report.pdf',
      content_type: 'application/pdf',
      session_id: 'sess-1',
      tags: ['qlth'],
      lifecycle_days: 7,
    });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({ success: true, data: state.uploadResult });
    expect(state.uploadCalls).toEqual([
      {
        filename: 'report.pdf',
        content_type: 'application/pdf',
        options: {
          user_id: DEFAULT_USER_ID,
          session_id: 'sess-1',
          tags: ['qlth'],
          lifecycle_days: 7,
        },
      },
    ]);
  });

  it('returns 500 with the error message when get_upload_url throws', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    state.uploadError = new Error('minio unreachable');

    const result = await createAssetUploadUrl({
      filename: 'report.pdf',
      content_type: 'application/pdf',
    });

    expect(result.status).toBe(500);
    expect(result.body).toEqual({
      success: false,
      error: 'minio unreachable',
    });
    expect(errorSpy).toHaveBeenCalledWith('❌ Failed to generate upload URL:', state.uploadError);
  });
});

describe('getHealthReport / getLlmServiceStatus', () => {
  it('reports ok with available services', async () => {
    const result = await getHealthReport();

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'ok',
      services: {
        mongodb: 'connected',
        redis: 'connected',
        llm: 'moonshot',
        embeddings: 'available',
      },
      version: '1.0.0',
      memory_integrity: { total_memories: 42, orphaned: 0 },
      connectors: { total: 2, healthy: 1, disabled: 1, unhealthy: 0 },
      scheduler: {
        loops: {
          'background-processor': true,
          'sleep-consolidation': true,
          'autonomous-executive': false,
        },
        leader: {
          configured: true,
          key: 'katra:scheduler:leader',
          held: true,
          reason: 'acquired',
        },
      },
    });
  });

  it('reports degraded with unavailable services', async () => {
    state.dbConnected = false;
    state.redisHealthy = false;
    state.llmStatus = { available: false, provider: 'moonshot', model: 'kimi-k2', providers: [] };
    state.embeddingsReady = false;
    state.integrityReport = { total_memories: 0, orphaned: 0 };

    const result = await getHealthReport();

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      status: 'degraded',
      services: {
        mongodb: 'disconnected',
        redis: 'disconnected',
        llm: 'unavailable',
        embeddings: 'unavailable',
      },
      version: '1.0.0',
      memory_integrity: { total_memories: 0, orphaned: 0 },
      connectors: { total: 2, healthy: 1, disabled: 1, unhealthy: 0 },
      scheduler: {
        loops: {
          'background-processor': true,
          'sleep-consolidation': true,
          'autonomous-executive': false,
        },
        leader: {
          configured: true,
          key: 'katra:scheduler:leader',
          held: true,
          reason: 'acquired',
        },
      },
    });
  });

  it('getLlmServiceStatus returns the LLM service status verbatim', () => {
    expect(getLlmServiceStatus()).toEqual(state.llmStatus);
  });
});
