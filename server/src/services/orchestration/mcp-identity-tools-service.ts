/**
 * Orchestration — MCP identity / mind-wander handlers (F2.21).
 *
 * The `get_my_identity` and `get_mind_wander` inline MCP handlers live here
 * so mcp-server.ts stays a transport/dispatch layer. Handler bodies, caller
 * pinning and output text formats are unchanged.
 *
 * Dependencies are limited to kernel, infrastructure and processing services —
 * never mcp-server.ts, routes/*, index.ts or the composition root.
 */

import { z } from 'zod';
import { resolveUserId } from '../../kernel/auth/caller-identity.js';
import { getAgentIdentity } from '../infrastructure/agent-identity.js';
import { SelfModelService } from '../processing/self-model-service.js';

/** Structural text-content shape — no dependency on the MCP SDK. */
type TextContent = { type: 'text'; text: string };

/**
 * Self-service identity for wake rituals — pinned to the caller.
 */
export async function handleGetMyIdentity(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);
  const identity = await getAgentIdentity(userId);
  const lines: string[] = [
    '## Identity',
    '',
    `**name:** ${identity.name}`,
    `**user_id:** ${userId}`,
    `**established:** ${identity.established ?? '—'}`,
    `**chosen_by:** ${identity.chosen_by ?? '—'}`,
  ];
  if (identity.rationale) lines.push(`**rationale:** ${identity.rationale}`);
  return [{ type: 'text', text: lines.join('\n') }];
}

export async function handleGetMindWander(args: unknown): Promise<TextContent[]> {
  const input = z.object({
    user_id: z.string().optional(),
  }).parse(args);
  const userId = resolveUserId(input.user_id);

  const service = SelfModelService.get_instance();
  const wander = await service.generateMindWander(userId);

  const lines: string[] = [
    '## Mind Wander',
    '',
    `**Narrative:** ${wander.narrative}`,
  ];

  if (wander.path.length > 0) {
    lines.push('', '**Path:** ' + wander.path.join(' → '));
  }

  if (wander.stored_event_id) {
    lines.push('', `**Stored as episodic event:** \`${wander.stored_event_id}\``);
  }

  return [{ type: 'text', text: lines.join('\n') }];
}
