/**
 * Shared per-route Katra auth middleware (F2.22).
 *
 * One factory used by the memory, reflection, asset and tenant routes, with
 * options preserving each route's exact auth semantics and 401 response:
 *  - default: accepts a valid Katra key from `X-MCP-Auth` or `Authorization`
 *    (Bearer or raw), then falls back to a caller resolved by the app-level
 *    caller-auth middleware (loopback / client_keys / legacy env).
 *  - `acceptResolvedCaller: false`: key only (asset + tenant admin routes).
 *  - `requireBearer: true`: only `Authorization: Bearer <key>` (tenant routes).
 *
 * API keys are accepted in headers ONLY. Query-string keys (`?token=`) leak
 * into access logs, proxies, browser history and Referer headers and are
 * never read by this middleware.
 */

import type { Context, MiddlewareHandler } from 'hono';
import { validateKatraKey } from '../kernel/auth/api-key-manager.js';
import { runWithCaller } from '../kernel/auth/caller-identity.js';
import { resolveCallerFromHono } from './caller-auth.js';

export interface KatraAuthOptions {
  /** Accept a caller resolved by the app-level resolver (loopback / client_keys / legacy env) and run the request inside runWithCaller. Default true. */
  acceptResolvedCaller?: boolean;
  /** Only accept an `Authorization: Bearer <key>` header (case-insensitive Bearer). Default false. */
  requireBearer?: boolean;
  /** 401 body `message`. Default 'API key required'. */
  unauthorizedMessage?: string;
  /** Called just before the 401 response is written (e.g. a warning log). */
  onReject?: (c: Context) => void;
}

export function createKatraAuthMiddleware(options: KatraAuthOptions = {}): MiddlewareHandler {
  const {
    acceptResolvedCaller = true,
    requireBearer = false,
    unauthorizedMessage = 'API key required',
    onReject,
  } = options;

  return async (c, next) => {
    const authHeader = c.req.header('Authorization') ?? '';
    let tokenToValidate: string;
    if (requireBearer) {
      tokenToValidate = /^Bearer\s+(.+)$/i.exec(authHeader)?.[1]?.trim() ?? '';
    } else {
      const xMcpAuth = (c.req.header('x-mcp-auth') ?? '').trim();
      const authToken = authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : authHeader.trim();
      tokenToValidate = xMcpAuth || authToken;
    }
    if (validateKatraKey(tokenToValidate)) {
      return next();
    }
    if (acceptResolvedCaller) {
      const caller = await resolveCallerFromHono(c);
      if (caller) {
        return runWithCaller(caller, () => next());
      }
    }
    onReject?.(c);
    return c.json({ error: 'Unauthorized', message: unauthorizedMessage }, 401);
  };
}
