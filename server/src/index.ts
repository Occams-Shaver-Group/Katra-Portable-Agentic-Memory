/**
 * Katra — Cognitive Memory as a Service for AI Agents
 *
 * Entry point: starts REST API server + MCP server.
 */

import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import dotenv from 'dotenv';
import path from 'path';
import fs from 'fs';

// Composition root: kernel boot, scheduler lifecycle and shutdown.
import { startRuntime } from './composition/runtime.js';

// Routes
import { create_memory_routes } from './routes/memory-routes.js';
import { create_recall_routes } from './routes/recall-routes.js';
import { create_knowledge_graph_routes } from './routes/graph-routes.js';
import { create_ingestion_routes } from './routes/ingestion-routes.js';
import { create_assets_routes } from './routes/asset-routes.js';
import { create_diagnostic_routes } from './routes/health-routes.js';
import { create_admin_routes } from './routes/admin-routes.js';
import { create_tenant_routes } from './routes/tenant-routes.js';
import { create_reflection_routes } from './routes/reflection-routes.js';
import { create_vault_routes } from './routes/vault-routes.js';
import { create_auth_routes } from './routes/vault-routes.js';
import { createCognitionDashboardRoutes } from './routes/cognition-dashboard-routes.js';
import { createImaginationDashboardRoutes } from './routes/imagination-dashboard-routes.js';

// MCP server
import { startMcpServer } from './mcp-server.js';
import { isMultiTenant } from './database/tenant-context.js';
import { initTenantSystem } from './kernel/tenant/tenant-service.js';
import { createCallerAuthMiddleware } from './middleware/caller-auth.js';

// Loop registration and the registry start/stop exports now live in the
// composition root; re-exported here for compatibility with callers that
// imported them from the entrypoint.
export { registerDefaultLoops, startRegisteredLoops, stopRegisteredLoops } from './composition/runtime.js';

dotenv.config();

const PORT = parseInt(process.env.PORT || '9002');
const MCP_PORT = parseInt(process.env.MCP_PORT || '3100');
// Safe loopback default: containers and remote deployments must opt in
// explicitly with HOST=0.0.0.0 (docker-compose/helm set it through .env).
const HOST = process.env.HOST || '127.0.0.1';

// Local browser dashboards are served from the API origin itself; an explicit
// allowlist (KATRA_CORS_ORIGINS, comma-separated) replaces the defaults when
// set. Never wildcard an authenticated API.
const LOCAL_CORS_ORIGIN_PATTERNS = [
  /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i,
];

function resolveCorsOrigin(origin: string): string | null {
  if (!origin) return null;
  const configured = (process.env.KATRA_CORS_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (configured.length > 0) {
    return configured.includes(origin) ? origin : null;
  }
  return LOCAL_CORS_ORIGIN_PATTERNS.some((pattern) => pattern.test(origin))
    ? origin
    : null;
}

async function main() {
  // Shared boot: MongoDB (+ migrations / index providers), keys, identity,
  // Redis, LLM config, embeddings, and the default scheduler loops started
  // through the kernel registry.
  const runtime = await startRuntime({ mongoRetries: 5 });
  const { bootstrap, loopStatus } = runtime;

  console.log(`  MongoDB: ${bootstrap.mongoConnected ? '✅ connected' : '⚠️ offline mode'}`);

  // The banner asks the memory who it is — printed after the connection
  // so the stored identity name is available.
  console.log('═══════════════════════════════════════════');
  console.log(`  ${bootstrap.identityName} — Cognitive Memory as a Service`);
  console.log('═══════════════════════════════════════════');

  if (!loopStatus['background-processor'] && process.env.KATRA_DISABLE_BACKGROUND_PROCESSOR === 'true') {
    console.log('⏸️ Background processor disabled via KATRA_DISABLE_BACKGROUND_PROCESSOR=true');
  }

  // ── REST API Server (Hono) ──
  const app = new Hono();

  // Middleware — baseline browser security headers (API + dashboard share this
  // origin). CSP keeps the dashboard's inline scripts/styles working while
  // forbidding framing, plugins, object embeds and cross-origin base/form
  // targets; X-Powered-By is no longer advertised.
  app.use('*', async (c, next) => {
    c.header('X-Version', '1.0.0');
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('X-Frame-Options', 'DENY');
    c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
    c.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; object-src 'none'",
    );
    c.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    c.header('Cross-Origin-Resource-Policy', 'same-origin');
    await next();
  });

  app.use('*', cors({
    origin: (origin) => resolveCorsOrigin(origin),
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-MCP-Auth'],
  }));

  // F1: resolve the REST caller from loopback / the presented API key
  // (admin key = trusted katra; client_keys-mapped keys = untrusted caller;
  // valid-but-unmapped keys are rejected with 401). The resolved identity is
  // propagated to every route handler via AsyncLocalStorage.
  app.use('/api/*', createCallerAuthMiddleware());

  // Mount routes
  app.route('/api/v1/memory', create_memory_routes());
  app.route('/api/v1', create_diagnostic_routes());
  app.route('/api/v1/ingestion', create_ingestion_routes());
  app.route('/api/v1/memory/recall', create_recall_routes());
  app.route('/api/v1/memory/enhance', create_knowledge_graph_routes());
  app.route('/api/v1/assets', create_assets_routes());
  app.route('/api/v1/admin', create_admin_routes());
  app.route('/api/v1/reflection', create_reflection_routes());
  app.route('/api/v1/vault', create_vault_routes());
  app.route('/api/v1/cognition', createCognitionDashboardRoutes()); // Phase 7: read-only dashboard surface
  app.route('/api/v1/imagination', createImaginationDashboardRoutes()); // ITER-9: read-only imagination views + the one gated experiment write
  app.route('/api/v1/auth', create_auth_routes());

  // Tenant management (multi-tenant mode only)
  if (isMultiTenant()) {
    await initTenantSystem();
    app.route('/api/v1/tenants', create_tenant_routes());
    console.log('  🏢 Multi-tenant mode: ENABLED');
  }

  // Root
  app.get('/', (c) => c.json({
    name: 'Katra',
    version: '1.0.0',
    description: 'Cognitive Memory as a Service for AI Agents',
    docs: '/api/v1/health',
    mcp: `http://${HOST}:${MCP_PORT}/mcp`,
    dashboard: '/dashboard',
  }));

  // Serve dashboard (static HTML)
  const dashboardPath = path.resolve(process.cwd(), 'dashboard');
  if (fs.existsSync(dashboardPath)) {
    app.use('/dashboard/*', serveStatic({ root: dashboardPath, rewriteRequestPath: (p) => p.replace(/^\/dashboard/, '') || '/' }));
    app.get('/dashboard', (c) => c.redirect('/dashboard/'));
    console.log('  📊 Dashboard: http://' + HOST + ':' + PORT + '/dashboard');
  }

  // Start REST API server
  serve({ fetch: app.fetch, port: PORT, hostname: HOST }, (info) => {
    console.log(`\n  🌐 REST API: http://${HOST}:${PORT}`);
    console.log(`  📡 MCP:      http://${HOST}:${MCP_PORT}/mcp`);
    console.log(`  📚 Docs:     http://${HOST}:${PORT}/api/v1/health`);
    console.log('\n  Ready for agent connections.\n');
  });

  // Start MCP server (in-process, separate HTTP server) — awaited so a
  // startup failure surfaces.
  await startMcpServer(MCP_PORT, HOST);

  // Graceful shutdown
  const shutdown = async (signal: string) => {
    console.log(`\n${signal} received, shutting down...`);
    await runtime.shutdown();
    process.exit(0);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((err) => {
  console.error('❌ Fatal error during startup:', err);
  process.exit(1);
});
