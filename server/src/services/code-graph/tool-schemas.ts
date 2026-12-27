/**
 * Zod input schemas for the native code-graph MCP tools (F4).
 *
 * Kept separate from mcp-server.ts so the tool contracts can be unit-tested
 * without importing the whole server module graph.
 *
 * Roots are restricted to the configured workspace/code-graph root(s)
 * (KATRA_CODE_GRAPH_ALLOWED_ROOTS / KATRA_CODE_GRAPH_ROOT / KATRA_WORKSPACE_ROOT,
 * default `/repos`). Validation rejects traversal lexically and the async
 * resolver also enforces realpath containment so symlink escapes are denied.
 *
 * @see CONTRACT.md §F4
 */

import { realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

const DEFAULT_CODE_GRAPH_ROOT = '/repos';

/** Configured roots code-graph tools may scan. Read per call so env changes apply. */
export function getAllowedCodeGraphRoots(): string[] {
  const raw =
    process.env.KATRA_CODE_GRAPH_ALLOWED_ROOTS ||
    process.env.KATRA_CODE_GRAPH_ROOT ||
    process.env.KATRA_WORKSPACE_ROOT ||
    process.env.KATRA_ALLOWED_WORKSPACE_ROOTS ||
    process.env.CODE_GRAPH_ALLOWED_ROOTS ||
    process.env.CODE_GRAPH_ROOT;
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parts = raw
      .split(delimiter)
      .flatMap((part) => part.split(','))
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  return [DEFAULT_CODE_GRAPH_ROOT];
}

function isPathInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Lexical validation for a code-graph root. Throws when the path is empty,
 * contains traversal segments or lies outside the configured allowed root(s).
 */
export function validateCodeGraphRoot(root: string): string {
  const trimmed = typeof root === 'string' ? root.trim() : '';
  if (trimmed.length === 0) {
    throw new Error('root must be a non-empty path');
  }
  if (trimmed.includes('\0')) {
    throw new Error('root contains an invalid character');
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.some((segment) => segment === '..')) {
    throw new Error('root must not contain path traversal segments');
  }

  const allowedRoots = getAllowedCodeGraphRoots().map((base) => resolve(base));
  if (isAbsolute(trimmed)) {
    const candidate = resolve(trimmed);
    if (!allowedRoots.some((base) => isPathInside(base, candidate))) {
      throw new Error(`root is outside the allowed code-graph root(s): ${allowedRoots.join(', ')}`);
    }
    return candidate;
  }

  // Relative roots are resolved under an allowed root; traversal was rejected above.
  if (!allowedRoots.some((base) => isPathInside(base, resolve(base, trimmed)))) {
    throw new Error(`root is outside the allowed code-graph root(s): ${allowedRoots.join(', ')}`);
  }
  return trimmed;
}

/**
 * Resolve a code-graph root and enforce realpath containment under an allowed
 * root. Rejects symlink escapes (a root/symlink resolving outside the root).
 */
export async function resolveAllowedCodeGraphRoot(root: string): Promise<string> {
  const validated = validateCodeGraphRoot(root);
  const allowedRoots = getAllowedCodeGraphRoots().map((base) => resolve(base));

  const realAllowedRoots: string[] = [];
  for (const base of allowedRoots) {
    try {
      realAllowedRoots.push(await realpath(base));
    } catch {
      // An allowed root that does not exist cannot authorize a scan.
    }
  }
  if (realAllowedRoots.length === 0) {
    throw new Error('No configured code-graph root exists');
  }

  const candidates = isAbsolute(validated)
    ? [validated]
    : allowedRoots.map((base) => resolve(base, validated));

  for (const candidate of candidates) {
    let candidateReal: string;
    try {
      candidateReal = await realpath(candidate);
    } catch {
      continue;
    }
    if (realAllowedRoots.some((baseReal) => isPathInside(baseReal, candidateReal))) {
      // Return the resolved lexical path (preserves caller-visible paths and
      // manifest keys) after confirming the realpath stays inside the root.
      return resolve(candidate);
    }
  }

  throw new Error('Code-graph root does not exist or resolves outside the allowed root');
}

const CodeGraphRoot = z
  .string()
  .min(1)
  .superRefine((root, ctx) => {
    try {
      validateCodeGraphRoot(root);
    } catch (error) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: error instanceof Error ? error.message : 'Invalid code-graph root',
      });
    }
  });

export const ScanCodebaseInput = z.object({
  root: CodeGraphRoot,
  followSymlinks: z.boolean().optional(),
});

export const SyncCodeGraphInput = z.object({
  root: CodeGraphRoot,
});

export const CodeGraphStatusInput = z.object({
  root: CodeGraphRoot,
});
