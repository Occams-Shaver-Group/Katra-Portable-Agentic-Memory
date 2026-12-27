import { Hono } from 'hono';
import {
  getHealthReport,
  getLlmServiceStatus,
} from '../services/orchestration/health-routes-service.js';
import {
  ping_database,
  get_latest_event_probe,
} from '../kernel/observability/health-service.js';
import { getCaller } from '../kernel/auth/caller-identity.js';
import { create_rate_limiter } from '../middleware/rate-limit.js';

const TRUSTED_DIAGNOSTIC_ERROR =
  'Forbidden: diagnostics require a trusted caller (admin or loopback)';

export const create_diagnostic_routes = (): Hono => {
  const router = new Hono();

  const ingestionTimeoutLimiter = create_rate_limiter({
    keyPrefix: 'diag_ingestion_timeout',
    max: 5,
    windowMs: 60_000,
    identifyBy: 'apiKey',
  });
  const testIngestionLimiter = create_rate_limiter({
    keyPrefix: 'diag_test_ingestion',
    max: 5,
    windowMs: 60_000,
    identifyBy: 'apiKey',
  });

  /**
   * Health check — no auth required
   */
  router.get('/health', async (c) => {
    const result = await getHealthReport();
    return c.json(result.body, result.status as any);
  });

  /**
   * Quick diagnostic endpoint to check what's causing ingestion timeouts
   * Trusted callers only; rate-limited because each call probes the DB and
   * makes outbound connectivity requests.
   */
  router.use('/ingestion-timeout', ingestionTimeoutLimiter);
  router.get('/ingestion-timeout', async (c) => {
    if (!getCaller().trusted) {
      return c.json({ success: false, error: TRUSTED_DIAGNOSTIC_ERROR }, 403);
    }
    const startTime = Date.now();

    try {
      const diagnostics = {
        timestamp: new Date().toISOString(),
        tests: {} as Record<string, any>
      };

      // Test 1: Database connectivity
      console.log('🔍 Testing database connectivity...');
      const dbStart = Date.now();
      try {
        const pingOk = await ping_database();
        if (pingOk) {
          diagnostics.tests.database = {
            status: 'ok',
            time: Date.now() - dbStart
          };
        } else {
          diagnostics.tests.database = {
            status: 'error',
            time: Date.now() - dbStart
          };
        }
      } catch {
        diagnostics.tests.database = {
          status: 'error',
          time: Date.now() - dbStart
        };
      }

      // Test 2: LLM Service availability (status-only, no API call)
      console.log('🔍 Checking LLM service status...');
      const llmStart = Date.now();
      const llmStatus = getLlmServiceStatus();

      diagnostics.tests.llm_service = {
        status: llmStatus.available ? 'ok' : 'unavailable',
        time: Date.now() - llmStart,
        available: llmStatus.available,
        provider: llmStatus.available ? llmStatus.provider : 'none',
      };

      // Test 3: Memory operations
      console.log('🔍 Testing memory operations...');
      const memoryStart = Date.now();
      try {
        // Quick read test
        const testQuery = await get_latest_event_probe();

        diagnostics.tests.memory_operations = {
          status: 'ok',
          time: Date.now() - memoryStart,
          sample_record_found: !!testQuery
        };
      } catch {
        diagnostics.tests.memory_operations = {
          status: 'error',
          time: Date.now() - memoryStart
        };
      }

      // Test 4: Network/DNS resolution
      console.log('🔍 Testing external connectivity...');
      const networkStart = Date.now();
      try {
        // Test if we can resolve external APIs
        const testUrls = [
          'https://api.moonshot.cn',
          'https://api.anthropic.com'
        ];

        const results = await Promise.allSettled(
          testUrls.map(url =>
            fetch(url, {
              method: 'HEAD',
              signal: AbortSignal.timeout(5000)
            }).then(res => ({ url, status: res.status }))
          )
        );

        const reachable = results.filter(
          r => r.status === 'fulfilled' && r.value.status < 500
        ).length;

        diagnostics.tests.external_connectivity = {
          status: 'ok',
          time: Date.now() - networkStart,
          checks_completed: results.length,
          reachable_checks: reachable
        };
      } catch {
        diagnostics.tests.external_connectivity = {
          status: 'error',
          time: Date.now() - networkStart
        };
      }

      const totalTime = Date.now() - startTime;

      return c.json({
        success: true,
        total_diagnostic_time: totalTime,
        diagnostics,
        recommendations: generateRecommendations(diagnostics.tests)
      });

    } catch {
      return c.json({
        success: false,
        error: 'Diagnostic failed',
        processing_time: Date.now() - startTime
      }, 500);
    }
  });

  /**
   * Test ingestion with different configurations
   * Trusted callers only; rate-limited because it can trigger LLM extraction.
   */
  router.post('/test-ingestion', testIngestionLimiter, async (c) => {
    if (!getCaller().trusted) {
      return c.json({ success: false, error: TRUSTED_DIAGNOSTIC_ERROR }, 403);
    }
    try {
      const body = await c.req.json();
      const testText = body.text || 'This is a test message for ingestion diagnostics.';

      const results = {
        timestamp: new Date().toISOString(),
        test_configurations: [] as any[]
      };

      // Test 1: Rule-based extraction only (fastest)
      const ruleBasedStart = Date.now();
      try {
        console.log('🧪 Testing rule-based extraction...');

        const response = await fetch('/api/ingestion/ingest/fast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            input_text: testText,
            session_id: 'diagnostic-test',
            user_id: 'diagnostic-user'
          }),
          signal: AbortSignal.timeout(15000)
        });

        results.test_configurations.push({
          name: 'rule_based_fast',
          status: response.ok ? 'success' : 'failed',
          time: Date.now() - ruleBasedStart
        });
      } catch {
        results.test_configurations.push({
          name: 'rule_based_fast',
          status: 'error',
          time: Date.now() - ruleBasedStart
        });
      }

      // Test 2: LLM extraction (slower)
      const llmStart = Date.now();
      try {
        console.log('🧪 Testing LLM extraction...');

        const response = await fetch('/api/ingestion/ingest', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            input_text: testText,
            session_id: 'diagnostic-test-llm',
            user_id: 'diagnostic-user',
            extraction_focus: 'llm' // Force LLM usage
          }),
          signal: AbortSignal.timeout(30000)
        });

        results.test_configurations.push({
          name: 'llm_extraction',
          status: response.ok ? 'success' : 'failed',
          time: Date.now() - llmStart
        });
      } catch {
        results.test_configurations.push({
          name: 'llm_extraction',
          status: 'error',
          time: Date.now() - llmStart
        });
      }

      const fastest = results.test_configurations.reduce((fastest, current) =>
        current.time < fastest.time ? current : fastest
      );

      return c.json({
        success: true,
        results,
        summary: {
          fastest_method: {
            name: fastest.name,
            status: fastest.status,
            time: fastest.time
          },
          recommendations: results.test_configurations.map(config => ({
            method: config.name,
            recommended: config.status === 'success' && config.time < 15000,
            reason: config.status !== 'success' ? 'Failed' :
                   config.time > 15000 ? 'Too slow' : 'Good performance'
          }))
        }
      });

    } catch {
      return c.json({
        success: false,
        error: 'Test ingestion failed'
      }, 500);
    }
  });

  return router;
};

function generateRecommendations(tests: Record<string, any>): string[] {
  const recommendations: string[] = [];

  if (tests.database?.status !== 'ok') {
    recommendations.push('Database connectivity issues detected. Check MongoDB connection.');
  }

  if (tests.llm_service?.status === 'unavailable') {
    recommendations.push('LLM service unavailable. Check the configured LLM provider settings.');
  } else if (tests.llm_service?.status === 'error') {
    recommendations.push('LLM service errors detected. Check provider configuration and availability.');
  } else if (tests.llm_service?.time > 10000) {
    recommendations.push('LLM service is slow. Consider using fast ingestion.');
  }

  if (tests.memory_operations?.status !== 'ok') {
    recommendations.push('Memory operations failing. Check database health.');
  }

  if (tests.external_connectivity?.status !== 'ok') {
    recommendations.push('External connectivity issues detected.');
  }

  if (recommendations.length === 0) {
    recommendations.push('All systems appear healthy. Timeout may be due to large input text or high load.');
  }

  return recommendations;
}
