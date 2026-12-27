import { z } from 'zod';

/**
 * Zod v4 JSON Schema shim.
 *
 * `zod-to-json-schema` (3.25.2) is typed against zod/v3 and returns an empty
 * schema at runtime under zod v4. Use zod v4's built-in converter instead,
 * keeping the old call shape (one schema argument) used across the tool
 * definitions.
 */
export function zodToJsonSchema(schema: z.ZodType, _options?: unknown): Record<string, unknown> {
  return z.toJSONSchema(schema, {
    target: 'draft-7',
    io: 'input',
    unrepresentable: 'any',
  }) as Record<string, unknown>;
}
