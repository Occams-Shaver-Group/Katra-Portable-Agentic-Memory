/**
 * Performance Monitoring Middleware — compatibility module
 *
 * The PerformanceMonitor core and its `performance_monitor` singleton live in
 * the dependency-free kernel at
 * `src/kernel/observability/performance-monitoring.ts`. This module keeps the
 * Hono request middleware helpers and re-exports the kernel core so existing
 * imports keep working against the same single instance.
 */

import type { Context, Next } from 'hono';
import {
    performance_monitor,
    type RequestMetrics,
} from '../kernel/observability/performance-monitoring.js';

export {
    performance_monitor,
    record_cache_event,
    get_performance_dashboard,
    reset_performance_metrics,
} from '../kernel/observability/performance-monitoring.js';

/**
 * Hono middleware for performance tracking
 */
export const performance_middleware = async (c: Context, next: Next) => {
    const request_metrics = performance_monitor.start_request(c.req.path, c.req.method);
    
    // Add performance context to request
    c.set('performance_metrics', request_metrics);
    c.set('performance_monitor', performance_monitor);

    let error: string | undefined;
    
    try {
        await next();
    } catch (e) {
        error = e instanceof Error ? e.message : 'Unknown error';
        throw e;
    } finally {
        performance_monitor.end_request(request_metrics, c.res.status, error);
    }
};

/**
 * Helper to mark request as using Redis
 */
export const mark_redis_usage = (c: Context) => {
    const metrics = c.get('performance_metrics') as RequestMetrics;
    if (metrics) {
        metrics.used_redis = true;
    }
};

/**
 * Helper to mark request as using MongoDB
 */
export const mark_mongodb_usage = (c: Context) => {
    const metrics = c.get('performance_metrics') as RequestMetrics;
    if (metrics) {
        metrics.used_mongodb = true;
    }
};

/**
 * Helper to mark cache hit/miss
 */
export const mark_cache_result = (c: Context, is_hit: boolean) => {
    const metrics = c.get('performance_metrics') as RequestMetrics;
    if (metrics) {
        metrics.cache_hit = is_hit;
    }
};
